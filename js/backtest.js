// Backtester — SMA crossover strategy on live CoinGecko daily closes.
// Strategy: buy when the fast SMA crosses above the slow SMA, sell on a
// cross down, or when stop-loss / take-profit is hit on the daily close.
// All prices come from the CoinGecko API (live). No mock data anywhere:
// every number shown (return, win rate, drawdown) is computed from the
// fetched price series. Assumptions are stated in the UI.
import { cg, fmt, el, esc, getSlippagePct, slipPrice } from './api.js';

const START_CAPITAL = 10000; // USD
const FEE = 0.001;           // 0.1% per trade (buy and sell)
const DAYS_OPTIONS = [30, 90, 180];

// ---- pure helpers (testable without the DOM) ----

// Collapse the market_chart `prices` series ([ts, price], hourly for
// days <= 90, daily for longer ranges) into one close per UTC day.
export function toDailyCloses(prices) {
  const byDay = new Map(); // 'YYYY-MM-DD' -> { ts, price } (last of the day)
  for (const [ts, price] of prices || []) {
    if (!Number.isFinite(price) || price <= 0) continue;
    const day = new Date(ts).toISOString().slice(0, 10);
    byDay.set(day, { ts, price });
  }
  return [...byDay.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, v]) => v);
}

function sma(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

// Run the strategy over daily closes.
// Returns { trades, equity, finalEquity, totalReturnPct, winRatePct, maxDrawdownPct, slippagePct }.
// Slippage (default 0 = off; the UI passes the shared Settings value):
// entries fill at close*(1+s), exits at close*(1-s) — worst case, adverse
// to the trader — ON TOP of the 0.1% fee per trade. Stop-loss / take-profit
// are measured from the executed (slipped) entry price, the actual position.
export function runStrategy(closes, { fast, slow, stopLossPct, takeProfitPct, slippagePct = 0 }) {
  const prices = closes.map(c => c.price);
  const fastSma = sma(prices, fast);
  const slowSma = sma(prices, slow);
  const sl = stopLossPct / 100;
  const tp = takeProfitPct / 100;
  const slip = Number.isFinite(slippagePct) ? slippagePct : 0;

  let cash = START_CAPITAL;
  let shares = 0;
  let buyPrice = 0;
  let buyDate = null;
  let buyCost = 0;
  const trades = [];
  const equity = [];

  for (let i = 0; i < closes.length; i++) {
    const price = closes[i].price;
    const f = fastSma[i];
    const s = slowSma[i];
    const prevF = i > 0 ? fastSma[i - 1] : null;
    const prevS = i > 0 ? slowSma[i - 1] : null;

    if (shares > 0) {
      // Holding: stop-loss / take-profit first, then crossover sell.
      let exit = null;
      let reason = '';
      if (price <= buyPrice * (1 - sl)) { exit = price; reason = 'Stop-loss'; }
      else if (price >= buyPrice * (1 + tp)) { exit = price; reason = 'Take-profit'; }
      else if (prevF !== null && prevS !== null && f !== null && s !== null
        && prevF > prevS && f <= s) { exit = price; reason = 'Cross down'; }

      if (exit !== null) {
        const execExit = slipPrice(exit, slip, -1);
        const proceeds = shares * execExit * (1 - FEE);
        trades.push({
          buyDate, buyPrice, sellDate: closes[i].ts, sellPrice: execExit,
          returnPct: (proceeds / buyCost - 1) * 100, reason,
        });
        cash = proceeds;
        shares = 0;
      }
    } else if (f !== null && s !== null
      && ((prevF !== null && prevS !== null && prevF <= prevS && f > s)
        // First bar where both SMAs exist: no previous state to cross
        // from, so an already-positive spread counts as the entry signal.
        || (prevS === null && f > s))) {
      // Flat: buy on a cross up, full position. The entry fills with
      // simulated slippage, so fewer shares for the same cash.
      const execBuy = slipPrice(price, slip, +1);
      buyCost = cash;
      shares = (cash * (1 - FEE)) / execBuy;
      buyPrice = execBuy;
      buyDate = closes[i].ts;
      cash = 0;
    }

    equity.push({ ts: closes[i].ts, value: shares > 0 ? shares * price : cash });
  }

  // Close any open position at the final daily close so the equity curve
  // and the trade list stay consistent with each other.
  if (shares > 0) {
    const last = closes[closes.length - 1];
    const execExit = slipPrice(last.price, slip, -1);
    const proceeds = shares * execExit * (1 - FEE);
    trades.push({
      buyDate, buyPrice, sellDate: last.ts, sellPrice: execExit,
      returnPct: (proceeds / buyCost - 1) * 100, reason: 'End of period',
    });
    cash = proceeds;
    shares = 0;
    equity[equity.length - 1].value = cash;
  }

  const finalEquity = equity.length ? equity[equity.length - 1].value : START_CAPITAL;
  const wins = trades.filter(t => t.returnPct > 0).length;
  let peak = -Infinity;
  let maxDd = 0;
  for (const p of equity) {
    if (p.value > peak) peak = p.value;
    if (peak > 0) maxDd = Math.max(maxDd, (peak - p.value) / peak * 100);
  }

  return {
    trades,
    equity,
    finalEquity,
    totalReturnPct: (finalEquity / START_CAPITAL - 1) * 100,
    winRatePct: trades.length ? (wins / trades.length) * 100 : null,
    maxDrawdownPct: maxDd,
    slippagePct: slip,
  };
}

// ---- equity-curve chart (hand-drawn, no library) ----
function drawChart(canvas, equity) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return; // canvas 2d unavailable (e.g. non-browser test env)
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const padL = 64, padR = 12, padT = 12, padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  if (!equity.length) {
    ctx.fillStyle = '#8b93a7';
    ctx.font = '13px sans-serif';
    ctx.fillText('No equity data to chart.', padL, padT + 20);
    return;
  }

  let min = Infinity, max = -Infinity;
  for (const p of equity) { min = Math.min(min, p.value); max = Math.max(max, p.value); }
  min = Math.min(min, START_CAPITAL);
  max = Math.max(max, START_CAPITAL);
  if (max - min < 1) { max = min + 1; }
  const pad = (max - min) * 0.08;
  min -= pad; max += pad;

  const x = i => padL + (equity.length === 1 ? 0 : (i / (equity.length - 1)) * plotW);
  const y = v => padT + (1 - (v - min) / (max - min)) * plotH;

  // Gridlines + value labels.
  ctx.strokeStyle = '#232a3a';
  ctx.fillStyle = '#8b93a7';
  ctx.font = '11px sans-serif';
  ctx.lineWidth = 1;
  for (let g = 0; g <= 4; g++) {
    const v = min + (max - min) * g / 4;
    const gy = y(v);
    ctx.beginPath(); ctx.moveTo(padL, gy); ctx.lineTo(w - padR, gy); ctx.stroke();
    ctx.fillText(fmt.usd(v, 0), 6, gy + 4);
  }

  // Start-capital reference line.
  ctx.strokeStyle = '#8b93a7';
  ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(padL, y(START_CAPITAL)); ctx.lineTo(w - padR, y(START_CAPITAL)); ctx.stroke();
  ctx.setLineDash([]);

  // Equity area + line.
  ctx.beginPath();
  equity.forEach((p, i) => { i === 0 ? ctx.moveTo(x(i), y(p.value)) : ctx.lineTo(x(i), y(p.value)); });
  ctx.strokeStyle = '#22c55e';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.lineTo(x(equity.length - 1), padT + plotH);
  ctx.lineTo(x(0), padT + plotH);
  ctx.closePath();
  ctx.fillStyle = 'rgba(34,197,94,0.08)';
  ctx.fill();

  // Date labels.
  const first = new Date(equity[0].ts);
  const last = new Date(equity[equity.length - 1].ts);
  ctx.fillStyle = '#8b93a7';
  ctx.fillText(fmt.date(first.getTime()), padL, h - 8);
  const lastLabel = fmt.date(last.getTime());
  ctx.fillText(lastLabel, w - padR - ctx.measureText(lastLabel).width, h - 8);
}

export function renderBacktest(panel) {
  const selected = window.TT?.selected;
  const defaultId = selected && selected.kind === 'coin' ? selected.id : 'solana';

  panel.appendChild(el(`
    <div>
      <h1>Backtester</h1>
      <p class="lead">Test a simple moving-average crossover strategy on real historical
      prices from CoinGecko. One full position per signal, no leverage.</p>
      <div class="notice">Simulated — no real trades. This replays historical prices only. No real funds move, no on-chain execution, nothing is signed. Results are a simulation, not a guarantee of future performance.</div>

      <div class="card">
        <div class="form-row">
          <div>
            <label for="bt-coin">CoinGecko coin id</label>
            <input id="bt-coin" type="text" value="${esc(defaultId)}" placeholder="e.g. solana">
          </div>
          <div>
            <label for="bt-days">Range</label>
            <select id="bt-days">
              ${DAYS_OPTIONS.map(d => `<option value="${d}"${d === 90 ? ' selected' : ''}>${d} days</option>`).join('')}
            </select>
          </div>
          <div>
            <label for="bt-fast">Fast SMA (days)</label>
            <input id="bt-fast" type="number" min="2" max="100" step="1" value="10">
          </div>
          <div>
            <label for="bt-slow">Slow SMA (days)</label>
            <input id="bt-slow" type="number" min="3" max="200" step="1" value="30">
          </div>
          <div>
            <label for="bt-sl">Stop-loss (%)</label>
            <input id="bt-sl" type="number" min="0.1" max="90" step="0.5" value="5">
          </div>
          <div>
            <label for="bt-tp">Take-profit (%)</label>
            <input id="bt-tp" type="number" min="0.1" max="200" step="0.5" value="10">
          </div>
        </div>
        <div style="margin-top:14px">
          <button id="bt-run" class="btn btn-primary">Run backtest</button>
        </div>
      </div>

      <div id="bt-status"></div>
      <div id="bt-results" hidden>
        <div class="grid cols-3" id="bt-metrics"></div>
        <h2>Equity curve</h2>
        <canvas id="bt-chart" class="chart"></canvas>
        <h2>Trades</h2>
        <div class="card" style="padding:0;overflow-x:auto">
          <table>
            <thead><tr>
              <th>Buy date</th><th class="num">Buy price</th>
              <th>Sell date</th><th class="num">Sell price</th>
              <th class="num">Return</th><th>Exit reason</th>
            </tr></thead>
            <tbody id="bt-trades"></tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h3 style="margin-top:0">Strategy &amp; assumptions</h3>
        <p class="small muted" id="bt-assump" style="margin-bottom:0">
          Strategy: moving-average crossover — buy when the fast SMA crosses above the
          slow SMA; sell when the fast SMA crosses below the slow SMA, or when the daily
          close hits stop-loss / take-profit measured from the buy price.
          Starting capital $10,000. One full position per signal, no leverage.
          Fee 0.1% per trade (charged on both buy and sell) plus simulated slippage
          from Settings (default 0.1%): entries fill above the close, exits below it.
          Trades execute at the daily close price. Prices are daily closes derived
          from CoinGecko market-chart data. Past performance does not predict future
          results — this is a research tool, not investment advice.
        </p>
      </div>
      <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a></p>
    </div>
  `));

  const coinEl = panel.querySelector('#bt-coin');
  const daysEl = panel.querySelector('#bt-days');
  const fastEl = panel.querySelector('#bt-fast');
  const slowEl = panel.querySelector('#bt-slow');
  const slEl = panel.querySelector('#bt-sl');
  const tpEl = panel.querySelector('#bt-tp');
  const runBtn = panel.querySelector('#bt-run');
  const statusEl = panel.querySelector('#bt-status');
  const resultsEl = panel.querySelector('#bt-results');
  const metricsEl = panel.querySelector('#bt-metrics');
  const tradesEl = panel.querySelector('#bt-trades');
  const chartEl = panel.querySelector('#bt-chart');

  let hasRun = false;
  let lastEquity = null;
  let lastResult = null;

  function setStatus(html, kind = '') {
    statusEl.innerHTML = html ? `<div class="${kind}">${html}</div>` : '';
  }

  async function run() {
    const coinId = coinEl.value.trim().toLowerCase();
    const days = Number(daysEl.value);
    const fast = Number(fastEl.value);
    const slow = Number(slowEl.value);
    const sl = Number(slEl.value);
    const tp = Number(tpEl.value);

    if (!coinId) { setStatus('Enter a CoinGecko coin id (e.g. <b>solana</b>).', 'error'); return; }
    if (!Number.isFinite(fast) || fast < 2 || !Number.isFinite(slow) || slow <= fast) {
      setStatus('Fast SMA must be at least 2 and smaller than the slow SMA.', 'error');
      return;
    }
    if (!Number.isFinite(sl) || sl <= 0 || !Number.isFinite(tp) || tp <= 0) {
      setStatus('Stop-loss and take-profit must be greater than 0%.', 'error');
      return;
    }

    runBtn.disabled = true;
    resultsEl.hidden = true;
    setStatus(`Loading ${days} days of price history for <b>${esc(coinId)}</b> from CoinGecko…`, 'notice');

    try {
      const data = await cg(`/coins/${encodeURIComponent(coinId)}/market_chart`,
        { vs_currency: 'usd', days }, { ttl: 300000 });
      const closes = toDailyCloses(data?.prices);
      if (closes.length < slow + 1) {
        setStatus(`CoinGecko returned only ${closes.length} daily closes for <b>${esc(coinId)}</b> — ` +
          `not enough to compute a ${slow}-day SMA. Try a shorter range or another coin.`, 'error');
        return;
      }
      const result = runStrategy(closes, { fast, slow, stopLossPct: sl, takeProfitPct: tp, slippagePct: getSlippagePct() });
      lastResult = result;
      lastEquity = result.equity;
      hasRun = true;

      const retCls = result.totalReturnPct >= 0 ? 'up' : 'down';
      metricsEl.innerHTML = `
        <div class="card"><div class="muted small">Total return</div>
          <div class="${retCls}" style="font-size:22px;font-weight:700">${fmt.pct(result.totalReturnPct)}</div>
          <div class="muted small">Final equity ${fmt.usd(result.finalEquity)} (from ${fmt.usd(START_CAPITAL)})</div></div>
        <div class="card"><div class="muted small">Trades</div>
          <div style="font-size:22px;font-weight:700">${result.trades.length}</div>
          <div class="muted small">Win rate ${result.winRatePct === null ? '—' : fmt.pct(result.winRatePct, 0).replace('+', '')}</div></div>
        <div class="card"><div class="muted small">Max drawdown</div>
          <div class="down" style="font-size:22px;font-weight:700">−${result.maxDrawdownPct.toFixed(1)}%</div>
          <div class="muted small">Peak-to-trough on the equity curve</div></div>`;

      tradesEl.innerHTML = result.trades.length
        ? result.trades.map(t => `
          <tr>
            <td>${esc(fmt.date(t.buyDate))}</td>
            <td class="num">${fmt.price(t.buyPrice)}</td>
            <td>${esc(fmt.date(t.sellDate))}</td>
            <td class="num">${fmt.price(t.sellPrice)}</td>
            <td class="num ${t.returnPct >= 0 ? 'up' : 'down'}">${fmt.pct(t.returnPct)}</td>
            <td>${esc(t.reason)}</td>
          </tr>`).join('')
        : `<tr><td colspan="6" class="muted">No trades were triggered in this period — ` +
          `the fast SMA never crossed above the slow SMA. Try a longer range or different periods.</td></tr>`;

      resultsEl.hidden = false;
      setStatus(`Backtest on <b>${esc(coinId)}</b>: ${closes.length} daily closes, ` +
        `${fmt.date(closes[0].ts)} – ${fmt.date(closes[closes.length - 1].ts)}. ` +
        `Strategy: SMA ${fast}/${slow}, stop-loss ${sl}%, take-profit ${tp}%. ` +
        `Costs: incl. ${result.slippagePct}% simulated slippage + 0.1% fee per trade.`, '');
      drawChart(chartEl, result.equity);
    } catch (e) {
      const hint = days === 180
        ? ' The keyless Demo API can limit how much history is returned — try 30 or 90 days, or add a Demo/Pro API key in Settings.'
        : '';
      setStatus(`Could not load price history for <b>${esc(coinId)}</b>: ${esc(e.message)}.${hint}`, 'error');
    } finally {
      runBtn.disabled = false;
    }
  }

  runBtn.addEventListener('click', run);
  window.addEventListener('resize', () => { if (lastEquity) drawChart(chartEl, lastEquity); });

  // Follow the token selected anywhere else in the app (coin kind only).
  document.addEventListener('tt:select', (e) => {
    const t = e.detail;
    if (t && t.kind === 'coin' && t.id) {
      coinEl.value = t.id;
      if (hasRun) run();
    }
  });

  run();
}
