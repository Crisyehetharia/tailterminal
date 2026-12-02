// TailTerminal — Trading Bot (PAPER ONLY) module.
// A simulated trading bot: grid, DCA, or momentum (trend-following).
// It trades ONLY with virtual USD on live CoinGecko prices — no real funds,
// no on-chain execution, no wallet signing. All state lives in localStorage.
//
// Consistency with the rest of the app:
// - Prices come from CoinGecko via cg() (same queue/cache as every module).
// - Fee is 0.1% per trade, the same as the backtester.
// - Momentum uses the same SMA-crossover idea as the backtester
//   (fast SMA above slow SMA = bullish, below = bearish) over daily closes
//   from /coins/{id}/market_chart, collapsed with toDailyCloses().
// - DCA buys a fixed USD amount on a fixed schedule; grid buys fixed-size
//   lots at price levels below the start price and sells each lot one grid
//   step above its buy level.

import { cg, fmt, el, esc, ATTRIB_HTML } from './api.js';
import { toDailyCloses } from './backtest.js';

export const FEE = 0.001; // 0.1% per trade, same as the backtester
export const TICK_MS = 30000; // price check every 30s (2 req/min, inside keyless limits)
const BOT_KEY = 'tt_bot_v1';
const MAX_LOG = 100;
const MAX_TRADES = 500;

// ---------- pure helpers (exported for testing) ----------

// Grid levels around a center price. k = 1..levels.
// Buy level k = center * (1 - k*spacing/100); sell level k = center * (1 + k*spacing/100).
export function calcGridLevels({ centerPrice, levels, spacingPct }) {
  const buyLevels = [];
  const sellLevels = [];
  for (let k = 1; k <= levels; k++) {
    buyLevels.push(centerPrice * (1 - (k * spacingPct) / 100));
    sellLevels.push(centerPrice * (1 + (k * spacingPct) / 100));
  }
  return { buyLevels, sellLevels };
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

// Momentum regime from daily closes: 'buy' when the fast SMA is above the
// slow SMA on the latest close, 'sell' when below, 'hold' when undecided.
export function momentumSignal({ closes, fast, slow }) {
  const prices = (closes || []).map((c) => c.price);
  if (prices.length < slow) return 'hold';
  const f = sma(prices, fast);
  const s = sma(prices, slow);
  const lastF = f[f.length - 1];
  const lastS = s[s.length - 1];
  if (lastF == null || lastS == null) return 'hold';
  if (lastF > lastS) return 'buy';
  if (lastF < lastS) return 'sell';
  return 'hold';
}

export function calcBotEquity({ cash, qty, price }) {
  return cash + qty * (price || 0);
}

// ---------- state ----------

function defaultState() {
  const sel = window.TT && window.TT.selected;
  return {
    strategy: 'grid',
    coinId: sel && sel.kind === 'coin' && sel.id ? sel.id : 'solana',
    symbol: sel && sel.symbol ? sel.symbol : 'SOL',
    capital: 1000,
    status: 'stopped',
    cash: 1000,
    qty: 0,
    avgPrice: null,
    entryPrice: null, // momentum entry (for SL/TP)
    trades: [],
    log: [],
    startedAt: null,
    lastPrice: null,
    lastTickAt: null,
    tickCount: 0,
    grid: { levels: 5, spacingPct: 2, orderUsd: 100, centerPrice: null, lots: [] },
    dca: { amountUsd: 50, intervalMin: 60, nextBuyAt: null },
    momentum: { fast: 10, slow: 30, slPct: 5, tpPct: 10, closes: [], closesAt: null },
  };
}

export function loadBot() {
  try {
    const s = JSON.parse(localStorage.getItem(BOT_KEY) || 'null');
    if (s && typeof s === 'object' && s.strategy) return { ...defaultState(), ...s };
  } catch { /* fall through */ }
  return defaultState();
}
export function saveBot(s) { localStorage.setItem(BOT_KEY, JSON.stringify(s)); }

// ---------- shared trade/log helpers (pure on a state object) ----------

function pushLog(state, msg) {
  state.log.unshift({ ts: Date.now(), msg });
  if (state.log.length > MAX_LOG) state.log.length = MAX_LOG;
}

function recordTrade(state, { side, qty, price, reason }) {
  const usd = qty * price;
  state.trades.unshift({ ts: Date.now(), side, qty, price, usd, reason });
  if (state.trades.length > MAX_TRADES) state.trades.length = MAX_TRADES;
}

function doBuy(state, { usd, price, reason }) {
  const cost = Math.min(usd, state.cash);
  if (cost <= 0 || price <= 0) return null;
  const qty = (cost * (1 - FEE)) / price;
  state.cash -= cost;
  const prevQty = state.qty;
  state.qty += qty;
  state.avgPrice = prevQty + qty > 0
    ? ((state.avgPrice || 0) * prevQty + cost) / (prevQty + qty)
    : price;
  recordTrade(state, { side: 'BUY', qty, price, reason });
  pushLog(state, `Bought ${fmt.num(qty, 4)} ${state.symbol} for ${fmt.usd(cost)} at ${fmt.price(price)} (${reason}).`);
  return qty;
}

function doSell(state, { qty, price, reason }) {
  const sellQty = Math.min(qty, state.qty);
  if (sellQty <= 0 || price <= 0) return null;
  const proceeds = sellQty * price * (1 - FEE);
  state.cash += proceeds;
  state.qty -= sellQty;
  if (state.qty <= 1e-12) { state.qty = 0; state.avgPrice = null; state.entryPrice = null; }
  recordTrade(state, { side: 'SELL', qty: sellQty, price, reason });
  pushLog(state, `Sold ${fmt.num(sellQty, 4)} ${state.symbol} for ${fmt.usd(proceeds)} at ${fmt.price(price)} (${reason}).`);
  return proceeds;
}

// ---------- strategy ticks (pure on a state object; no DOM) ----------

// Grid: buy a fixed-size lot when the price crosses a buy level down,
// sell a lot when the price reaches that lot's sell target (one grid step
// above its buy level). One lot per buy level at a time.
export function applyGridTick(state, price, now) {
  const actions = [];
  const g = state.grid;
  if (g.centerPrice == null || g.centerPrice <= 0) return actions;
  const { buyLevels } = calcGridLevels({ centerPrice: g.centerPrice, levels: g.levels, spacingPct: g.spacingPct });
  for (const level of buyLevels) {
    const alreadyOpen = g.lots.some((lot) => Math.abs(lot.buyLevel - level) < 1e-9);
    if (price <= level && !alreadyOpen && state.cash >= g.orderUsd) {
      const qty = doBuy(state, { usd: g.orderUsd, price, reason: `Grid buy @ ${fmt.price(level)}` });
      if (qty) {
        g.lots.push({ buyLevel: level, buyPrice: price, qty, sellPrice: level * (1 + g.spacingPct / 100), openedAt: now });
        actions.push('buy@' + level.toFixed(4));
      }
    }
  }
  const remaining = [];
  for (const lot of g.lots) {
    if (price >= lot.sellPrice && state.qty >= lot.qty - 1e-9) {
      doSell(state, { qty: lot.qty, price, reason: `Grid sell @ ${fmt.price(lot.sellPrice)}` });
      actions.push('sell@' + lot.sellPrice.toFixed(4));
    } else {
      remaining.push(lot);
    }
  }
  g.lots = remaining;
  return actions;
}

// DCA: buy a fixed USD amount every intervalMin minutes.
export function applyDcaTick(state, price, now) {
  const actions = [];
  const d = state.dca;
  if (d.nextBuyAt == null) d.nextBuyAt = now;
  if (now >= d.nextBuyAt && state.cash >= d.amountUsd) {
    const qty = doBuy(state, { usd: d.amountUsd, price, reason: `DCA buy (every ${d.intervalMin} min)` });
    if (qty) actions.push('dca-buy');
    d.nextBuyAt = now + d.intervalMin * 60000;
  } else if (now >= d.nextBuyAt && state.cash < d.amountUsd) {
    pushLog(state, `DCA skipped — not enough cash (${fmt.usd(state.cash)} left, need ${fmt.usd(d.amountUsd)}).`);
    d.nextBuyAt = now + d.intervalMin * 60000;
    actions.push('dca-skipped');
  }
  return actions;
}

// Momentum: full-position buys/sells on the SMA regime, with SL/TP.
// `closes` are daily closes (from toDailyCloses); pass [] when unavailable.
export function applyMomentumTick(state, price, closes, now) {
  const actions = [];
  const m = state.momentum;
  if (state.qty > 0 && state.entryPrice) {
    if (price <= state.entryPrice * (1 - m.slPct / 100)) {
      doSell(state, { qty: state.qty, price, reason: `Stop-loss (${m.slPct}%)` });
      return ['stop-loss'];
    }
    if (price >= state.entryPrice * (1 + m.tpPct / 100)) {
      doSell(state, { qty: state.qty, price, reason: `Take-profit (${m.tpPct}%)` });
      return ['take-profit'];
    }
  }
  const signal = momentumSignal({ closes, fast: m.fast, slow: m.slow });
  if (signal === 'buy' && state.qty === 0 && state.cash > 0) {
    const qty = doBuy(state, { usd: state.cash, price, reason: `Momentum buy (SMA ${m.fast}/${m.slow} bullish)` });
    if (qty) { state.entryPrice = price; actions.push('momentum-buy'); }
  } else if (signal === 'sell' && state.qty > 0) {
    doSell(state, { qty: state.qty, price, reason: `Momentum sell (SMA ${m.fast}/${m.slow} bearish)` });
    actions.push('momentum-sell');
  }
  return actions;
}

// ---------- UI ----------

let timer = null;

export function renderBot(panel) {
  panel.innerHTML = '';
  const root = el(`<div>
    <h1>Trading Bot (Paper)</h1>
    <p class="lead">An automated paper-trading bot: pick a strategy, set the parameters, and it trades virtual USD on live CoinGecko prices. The trading-bots example in the hackathon listing, as a simulation.</p>
    <div class="notice"><b>Paper trading only — simulated.</b> No real funds move, no on-chain execution, no wallet signing. The bot only reads live prices and writes simulated trades to this browser (localStorage). Fee 0.1% per trade, the same as the backtester.</div>
    <div class="card"><h3 style="margin-top:0">Status</h3>
      <div class="bot-status"></div>
    </div>
    <div class="card"><h3 style="margin-top:0">Strategy &amp; parameters</h3>
      <div class="form-row">
        <div><label for="tt-bot-strategy">Strategy</label><select id="tt-bot-strategy">
          <option value="grid">Grid — buy dips, sell rips</option>
          <option value="dca">DCA — fixed buys on a schedule</option>
          <option value="momentum">Momentum — SMA trend-following</option>
        </select></div>
        <div><label for="tt-bot-coin">CoinGecko coin id</label><input id="tt-bot-coin" type="text" value="solana" autocomplete="off" spellcheck="false"></div>
        <div><label for="tt-bot-capital">Simulated capital (USD)</label><input id="tt-bot-capital" type="number" min="1" step="any" value="1000"></div>
      </div>
      <div class="bot-params-grid bot-params">
        <div class="form-row">
          <div><label for="tt-bot-levels">Grid levels (each side)</label><input id="tt-bot-levels" type="number" min="1" max="10" step="1" value="5"></div>
          <div><label for="tt-bot-spacing">Grid spacing (%)</label><input id="tt-bot-spacing" type="number" min="0.5" max="10" step="0.5" value="2"></div>
          <div><label for="tt-bot-order">Order size (USD)</label><input id="tt-bot-order" type="number" min="1" step="any" value="100"></div>
        </div>
        <p class="hint">Grid is fixed at the live price when the bot starts: it buys one order-size lot at each level below the center, and sells each lot one spacing step above its buy level.</p>
      </div>
      <div class="bot-params-dca bot-params" hidden>
        <div class="form-row">
          <div><label for="tt-bot-dca-amount">Amount per buy (USD)</label><input id="tt-bot-dca-amount" type="number" min="1" step="any" value="50"></div>
          <div><label for="tt-bot-dca-interval">Buy every (minutes)</label><input id="tt-bot-dca-interval" type="number" min="1" step="1" value="60"></div>
        </div>
        <p class="hint">Buys the fixed amount on schedule while cash remains; skips (and logs it) when cash runs out.</p>
      </div>
      <div class="bot-params-momentum bot-params" hidden>
        <div class="form-row">
          <div><label for="tt-bot-fast">Fast SMA (days)</label><input id="tt-bot-fast" type="number" min="2" max="100" step="1" value="10"></div>
          <div><label for="tt-bot-slow">Slow SMA (days)</label><input id="tt-bot-slow" type="number" min="3" max="200" step="1" value="30"></div>
          <div><label for="tt-bot-sl">Stop-loss (%)</label><input id="tt-bot-sl" type="number" min="0.1" max="90" step="0.5" value="5"></div>
          <div><label for="tt-bot-tp">Take-profit (%)</label><input id="tt-bot-tp" type="number" min="0.1" max="200" step="0.5" value="10"></div>
        </div>
        <p class="hint">Same rules as the backtester: buy the full position when the fast SMA crosses above the slow SMA, sell on cross down, stop-loss or take-profit. Daily closes from CoinGecko.</p>
      </div>
      <div class="form-row" style="margin-top:12px">
        <div style="flex:0 0 auto"><button class="btn btn-primary" id="tt-bot-start">Start bot</button></div>
        <div style="flex:0 0 auto"><button class="btn btn-ghost" id="tt-bot-stop">Stop bot</button></div>
        <div style="flex:0 0 auto"><button class="btn btn-ghost" id="tt-bot-reset">Reset bot</button></div>
      </div>
      <p class="hint" id="tt-bot-msg" role="status"></p>
    </div>
    <div class="bot-open"></div>
    <div class="bot-trades"></div>
    <div class="bot-log"></div>
    <p class="attrib">${ATTRIB_HTML}</p>
  </div>`);
  panel.appendChild(root);

  let state = loadBot();
  const $ = (id) => root.querySelector('#' + id);
  const statusEl = root.querySelector('.bot-status');
  const openEl = root.querySelector('.bot-open');
  const tradesEl = root.querySelector('.bot-trades');
  const logEl = root.querySelector('.bot-log');
  const msgEl = $('tt-bot-msg');
  const startBtn = $('tt-bot-start');
  const stopBtn = $('tt-bot-stop');

  const inputs = {
    strategy: $('tt-bot-strategy'), coin: $('tt-bot-coin'), capital: $('tt-bot-capital'),
    levels: $('tt-bot-levels'), spacing: $('tt-bot-spacing'), order: $('tt-bot-order'),
    dcaAmount: $('tt-bot-dca-amount'), dcaInterval: $('tt-bot-dca-interval'),
    fast: $('tt-bot-fast'), slow: $('tt-bot-slow'), sl: $('tt-bot-sl'), tp: $('tt-bot-tp'),
  };
  const paramBlocks = {
    grid: root.querySelector('.bot-params-grid'),
    dca: root.querySelector('.bot-params-dca'),
    momentum: root.querySelector('.bot-params-momentum'),
  };

  function fillForm() {
    inputs.strategy.value = state.strategy;
    inputs.coin.value = state.coinId;
    inputs.capital.value = state.capital;
    inputs.levels.value = state.grid.levels;
    inputs.spacing.value = state.grid.spacingPct;
    inputs.order.value = state.grid.orderUsd;
    inputs.dcaAmount.value = state.dca.amountUsd;
    inputs.dcaInterval.value = state.dca.intervalMin;
    inputs.fast.value = state.momentum.fast;
    inputs.slow.value = state.momentum.slow;
    inputs.sl.value = state.momentum.slPct;
    inputs.tp.value = state.momentum.tpPct;
    showParams(state.strategy);
    setRunningUI(state.status === 'running');
  }

  function showParams(strategy) {
    Object.entries(paramBlocks).forEach(([k, b]) => { b.hidden = k !== strategy; });
  }

  function setRunningUI(running) {
    Object.values(inputs).forEach((i) => { i.disabled = running; });
    startBtn.disabled = running;
    stopBtn.disabled = !running;
  }

  function renderStatus() {
    const price = state.lastPrice;
    const equity = price != null ? calcBotEquity({ cash: state.cash, qty: state.qty, price }) : state.cash;
    const pnl = equity - state.capital;
    const pnlPct = (pnl / state.capital) * 100;
    const uptime = state.startedAt ? fmt.timeAgo(state.startedAt) : '—';
    statusEl.innerHTML = `<table><tbody>
      <tr><td>Status</td><td><b>${state.status === 'running' ? '● Running' : '○ Stopped'}</b> (${esc(state.strategy)} on ${esc(state.symbol)})</td></tr>
      <tr><td>Live price</td><td>${price != null ? esc(fmt.price(price)) + ' USD' : '—'}</td></tr>
      <tr><td>Cash</td><td>${esc(fmt.usd(state.cash))}</td></tr>
      <tr><td>Holdings</td><td>${state.qty > 0 ? esc(fmt.num(state.qty, 4)) + ' ' + esc(state.symbol) + ' (avg ' + esc(fmt.price(state.avgPrice)) + ', value ' + esc(fmt.usd(state.qty * (price || 0))) + ')' : '—'}</td></tr>
      <tr><td>Total equity</td><td><b>${esc(fmt.usd(equity))}</b></td></tr>
      <tr><td>Running P&amp;L</td><td class="${pnl >= 0 ? 'up' : 'down'}">${esc(fmt.usd(pnl))} (${esc(fmt.pct(pnlPct))})</td></tr>
      <tr><td>Trades</td><td>${state.trades.length} (${state.trades.filter((t) => t.side === 'BUY').length} buys, ${state.trades.filter((t) => t.side === 'SELL').length} sells)</td></tr>
      <tr><td>Running since</td><td>${state.startedAt ? esc(new Date(state.startedAt).toLocaleString('en-US')) + ' (' + esc(uptime) + ')' : '—'}</td></tr>
      <tr><td>Price checks</td><td>${state.tickCount} (every ${TICK_MS / 1000}s)</td></tr>
    </tbody></table>`;
  }

  function renderOpen() {
    if (state.strategy === 'grid') {
      const lots = state.grid.lots;
      const rows = lots.map((lot) => `<tr>
        <td>${esc(fmt.price(lot.buyLevel))}</td><td>${esc(fmt.price(lot.buyPrice))}</td>
        <td>${esc(fmt.num(lot.qty, 4))}</td><td>${esc(fmt.price(lot.sellPrice))}</td>
        <td>${esc(new Date(lot.openedAt).toLocaleString('en-US'))}</td>
      </tr>`).join('');
      openEl.innerHTML = `<div class="card"><h3 style="margin-top:0">Open grid lots (${lots.length})</h3>
        <p class="hint">Grid center: ${state.grid.centerPrice != null ? esc(fmt.price(state.grid.centerPrice)) : '—'} · ${state.grid.levels} levels × ${state.grid.spacingPct}% spacing · order ${esc(fmt.usd(state.grid.orderUsd))}.</p>
        ${lots.length ? `<table><thead><tr><th>Buy level</th><th>Filled at</th><th>Qty</th><th>Sell target</th><th>Opened</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="hint">No open lots — the bot buys a lot each time the price crosses a level below the center.</p>'}</div>`;
    } else {
      openEl.innerHTML = `<div class="card"><h3 style="margin-top:0">Open position</h3>
        <p class="hint">${state.qty > 0
          ? `${esc(fmt.num(state.qty, 4))} ${esc(state.symbol)} at avg ${esc(fmt.price(state.avgPrice))}` + (state.entryPrice ? ` · entry ${esc(fmt.price(state.entryPrice))} · SL ${state.momentum.slPct}% / TP ${state.momentum.tpPct}%` : '')
          : 'Flat — no holdings right now.'}</p>
        ${state.strategy === 'dca' ? `<p class="hint">Next DCA buy: ${state.dca.nextBuyAt ? esc(new Date(state.dca.nextBuyAt).toLocaleString('en-US')) : '—'} (${esc(fmt.usd(state.dca.amountUsd))} every ${state.dca.intervalMin} min).</p>` : ''}</div>`;
    }
  }

  function renderTrades() {
    if (!state.trades.length) {
      tradesEl.innerHTML = '<div class="card"><h3 style="margin-top:0">Trade history</h3><p class="hint">No trades yet — start the bot.</p></div>';
      return;
    }
    const rows = state.trades.map((t) => `<tr>
      <td class="${t.side === 'BUY' ? 'up' : 'down'}"><b>${t.side}</b></td>
      <td>${esc(fmt.num(t.qty, 4))} ${esc(state.symbol)}</td>
      <td>${esc(fmt.price(t.price))}</td><td>${esc(fmt.usd(t.usd))}</td>
      <td>${esc(t.reason)}</td><td>${esc(new Date(t.ts).toLocaleString('en-US'))}</td>
    </tr>`).join('');
    tradesEl.innerHTML = `<div class="card"><h3 style="margin-top:0">Trade history (${state.trades.length})</h3>
      <table><thead><tr><th>Side</th><th>Qty</th><th>Price</th><th>Value</th><th>Reason</th><th>Time</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function renderLog() {
    if (!state.log.length) {
      logEl.innerHTML = '<div class="card"><h3 style="margin-top:0">Activity log</h3><p class="hint">Nothing yet.</p></div>';
      return;
    }
    const rows = state.log.map((e) => `<tr><td style="white-space:nowrap">${esc(new Date(e.ts).toLocaleString('en-US'))}</td><td>${esc(e.msg)}</td></tr>`).join('');
    logEl.innerHTML = `<div class="card"><h3 style="margin-top:0">Activity log</h3>
      <table><tbody>${rows}</tbody></table></div>`;
  }

  function renderAll() { renderStatus(); renderOpen(); renderTrades(); renderLog(); }

  async function fetchPrice(coinId) {
    const data = await cg(`/simple/price?ids=${encodeURIComponent(coinId)}&vs_currencies=usd`);
    const p = data && data[coinId] && data[coinId].usd;
    return (p != null && Number(p) > 0) ? Number(p) : null;
  }

  async function fetchCloses(coinId) {
    const data = await cg(`/coins/${encodeURIComponent(coinId)}/market_chart`, { vs_currency: 'usd', days: 30 });
    return toDailyCloses(data && data.prices ? data.prices : []);
  }

  async function tick() {
    if (state.status !== 'running') return;
    state.tickCount += 1;
    try {
      const price = await fetchPrice(state.coinId);
      if (price == null) {
        pushLog(state, 'Price check failed — live price unavailable, retrying next tick.');
      } else {
        state.lastPrice = price;
        state.lastTickAt = Date.now();
        const now = Date.now();
        if (state.strategy === 'grid') applyGridTick(state, price, now);
        else if (state.strategy === 'dca') applyDcaTick(state, price, now);
        else if (state.strategy === 'momentum') {
          if (!state.momentum.closes.length || state.tickCount % 10 === 1) {
            try {
              state.momentum.closes = await fetchCloses(state.coinId);
              state.momentum.closesAt = Date.now();
            } catch (e) { pushLog(state, 'Momentum closes unavailable (' + e.message + ') — holding.'); }
          }
          applyMomentumTick(state, price, state.momentum.closes, now);
        }
      }
    } catch (e) {
      pushLog(state, 'Tick error: ' + e.message);
    }
    saveBot(state);
    renderAll();
  }

  function startTimer() {
    if (timer) clearInterval(timer);
    timer = setInterval(tick, TICK_MS);
  }
  function stopTimer() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function readConfig() {
    const strategy = inputs.strategy.value;
    const coinId = inputs.coin.value.trim().toLowerCase();
    const capital = Number(inputs.capital.value);
    const cfg = { strategy, coinId, capital };
    if (strategy === 'grid') {
      cfg.grid = {
        levels: Math.max(1, Math.min(10, Math.round(Number(inputs.levels.value) || 0))),
        spacingPct: Number(inputs.spacing.value),
        orderUsd: Number(inputs.order.value),
      };
    } else if (strategy === 'dca') {
      cfg.dca = { amountUsd: Number(inputs.dcaAmount.value), intervalMin: Math.max(1, Math.round(Number(inputs.dcaInterval.value) || 0)) };
    } else {
      cfg.momentum = {
        fast: Math.max(2, Math.round(Number(inputs.fast.value) || 0)),
        slow: Math.max(3, Math.round(Number(inputs.slow.value) || 0)),
        slPct: Number(inputs.sl.value), tpPct: Number(inputs.tp.value),
      };
    }
    return cfg;
  }

  function validate(cfg) {
    if (!cfg.coinId) return 'Enter a CoinGecko coin id.';
    if (!(cfg.capital > 0)) return 'Simulated capital must be greater than 0.';
    if (cfg.strategy === 'grid') {
      if (!(cfg.grid.levels >= 1 && cfg.grid.levels <= 10)) return 'Grid levels must be 1–10.';
      if (!(cfg.grid.spacingPct >= 0.5 && cfg.grid.spacingPct <= 10)) return 'Grid spacing must be 0.5–10%.';
      if (!(cfg.grid.orderUsd > 0)) return 'Order size must be greater than 0.';
      if (cfg.grid.orderUsd > cfg.capital) return 'Order size cannot exceed the simulated capital.';
    } else if (cfg.strategy === 'dca') {
      if (!(cfg.dca.amountUsd > 0)) return 'Amount per buy must be greater than 0.';
      if (cfg.dca.amountUsd > cfg.capital) return 'Amount per buy cannot exceed the simulated capital.';
      if (!(cfg.dca.intervalMin >= 1)) return 'Buy interval must be at least 1 minute.';
    } else {
      if (!(cfg.momentum.fast >= 2)) return 'Fast SMA must be at least 2.';
      if (!(cfg.momentum.slow > cfg.momentum.fast)) return 'Slow SMA must be greater than fast SMA.';
      if (!(cfg.momentum.slPct > 0) || !(cfg.momentum.tpPct > 0)) return 'Stop-loss and take-profit must be greater than 0.';
    }
    return null;
  }

  startBtn.addEventListener('click', async () => {
    const cfg = readConfig();
    const err = validate(cfg);
    if (err) { msgEl.textContent = err; return; }
    msgEl.textContent = 'Fetching live price to start…';
    let price;
    try { price = await fetchPrice(cfg.coinId); } catch (e) { msgEl.textContent = 'Failed to load price: ' + e.message; return; }
    if (price == null) { msgEl.textContent = `No live price for "${cfg.coinId}".`; return; }
    state = defaultState();
    state.strategy = cfg.strategy;
    state.coinId = cfg.coinId;
    state.symbol = cfg.coinId.toUpperCase();
    state.capital = cfg.capital;
    state.cash = cfg.capital;
    if (cfg.strategy === 'grid') {
      state.grid = { ...cfg.grid, centerPrice: price, lots: [] };
    } else if (cfg.strategy === 'dca') {
      state.dca = { ...cfg.dca, nextBuyAt: Date.now() };
    } else {
      state.momentum = { ...cfg.momentum, closes: [], closesAt: null };
    }
    state.status = 'running';
    state.startedAt = Date.now();
    state.lastPrice = price;
    pushLog(state, `Bot started: ${cfg.strategy} on ${cfg.coinId.toUpperCase()} at ${fmt.price(price)} with ${fmt.usd(cfg.capital)} virtual capital.`);
    saveBot(state);
    fillForm();
    renderAll();
    msgEl.textContent = `Bot running — ${cfg.strategy} on ${cfg.coinId.toUpperCase()}. Price checks every ${TICK_MS / 1000}s.`;
    startTimer();
    tick();
  });

  stopBtn.addEventListener('click', () => {
    if (state.status !== 'running') return;
    stopTimer();
    state.status = 'stopped';
    pushLog(state, 'Bot stopped by user. Positions and history are kept — start again to resume with a fresh run, or Reset to clear.');
    saveBot(state);
    fillForm();
    renderAll();
    msgEl.textContent = 'Bot stopped. Trades and log are kept.';
  });

  $('tt-bot-reset').addEventListener('click', () => {
    if (!confirm('Reset the paper trading bot? This clears the config, trades and log.')) return;
    stopTimer();
    state = defaultState();
    saveBot(state);
    fillForm();
    renderAll();
    msgEl.textContent = 'Bot reset.';
  });

  inputs.strategy.addEventListener('change', () => showParams(inputs.strategy.value));

  fillForm();
  renderAll();
  if (state.status === 'running') {
    pushLog(state, 'Bot resumed after reload — continuing with the saved state.');
    saveBot(state);
    startTimer();
  }
}
