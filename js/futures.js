// TailTerminal — Futures (paper perpetuals) module.
// SIMULATION ONLY. No on-chain perps execution (no Drift / Jupiter Perps SDK,
// no real margin, no real funds). Positions live in localStorage only.
//
// Math (isolated margin, maintenance margin rate MMR = 0.5%):
//   notional  = margin * leverage
//   qty       = notional / entryPrice
//   Long liq  = entry * (1 - 1/leverage) / (1 - MMR)
//   Short liq = entry * (1 + 1/leverage) / (1 + MMR)
//   uPnL long  = qty * (mark - entry) ; short = qty * (entry - mark)
//   ROE = PnL / margin
// At liquidation the position is closed at the liquidation price; the
// remaining equity (MMR * qty * liqPrice) is returned, the rest is lost.
// Funding: CoinGecko has no funding-rate feed, so paper positions are NOT
// charged funding — this is stated in the UI, not hidden.
// Slippage: MARKET fills execute with simulated slippage (the shared
// Settings value, default 0.1%, worst case = full tolerance, adverse to the
// trader): long opens / short closes pay mark*(1+s), short opens / long
// closes receive mark*(1-s). The exec price is stored as the entry/exit
// price and the slippage is stated in the confirmation — never hidden.
// LIMIT orders fill exactly at the limit price: no slippage, ever.
// Liquidations close at the liquidation price by the protocol, not as a
// market fill: no slippage there either.

import { cg, fmt, el, esc, getSlippagePct, slipPrice } from './api.js';
import { walletState, subscribeWallet, describeWallet, depositAddressHtml, wireDepositAddressCopy, withdrawDestHtml, wireWithdrawDestInput, withdrawDestError, truncAddr } from './wallet.js'; // global header wallet (status display only)
import { toCandlesOhlc, ohlcLegend, summarizeCandles, drawCandles, drawChart } from './token.js';

export const MMR = 0.005; // maintenance margin rate, 0.5%
export const MAX_LEVERAGE = 20;
export const START_BALANCE = 10000;

const OPEN_KEY = 'tt_futures_v1'; // open positions
const CLOSED_KEY = 'tt_futures_closed_v1'; // journal of closed / liquidated positions
const WALLET_KEY = 'tt_futures_wallet_v1'; // { balance } — free (unlocked) paper USD

// ---------- pure math (exported for testing) ----------

export function calcLiqPrice({ side, entryPrice, leverage, mmr = MMR }) {
  if (!entryPrice || entryPrice <= 0 || !leverage || leverage < 1) return null;
  if (side === 'long') return (entryPrice * (1 - 1 / leverage)) / (1 - mmr);
  return (entryPrice * (1 + 1 / leverage)) / (1 + mmr);
}

export function calcUnrealizedPnl({ side, entryPrice, markPrice, qty }) {
  if (markPrice == null || qty == null) return null;
  return side === 'long' ? qty * (markPrice - entryPrice) : qty * (entryPrice - markPrice);
}

export function calcPosition({ side, entryPrice, leverage, margin, mmr = MMR }) {
  const notional = margin * leverage;
  const qty = notional / entryPrice;
  const liqPrice = calcLiqPrice({ side, entryPrice, leverage, mmr });
  return { notional, qty, liqPrice, maxLoss: margin };
}

// Realized PnL when a position is closed at `exitPrice` (manual close or
// liquidation). Returns { pnl, returned } where `returned` is the cash
// credited back to the wallet (margin + pnl, floored at the liquidation
// equity when exit == liqPrice).
export function calcClose({ side, entryPrice, exitPrice, qty, margin, leverage, mmr = MMR }) {
  const pnl = calcUnrealizedPnl({ side, entryPrice, markPrice: exitPrice, qty });
  let returned = margin + pnl;
  const liq = calcLiqPrice({ side, entryPrice, leverage, mmr });
  const isLiq = (side === 'long' && exitPrice <= liq) || (side === 'short' && exitPrice >= liq);
  if (isLiq) returned = Math.max(0, mmr * qty * liq); // only maintenance equity survives
  return { pnl, returned, isLiq, liqPrice: liq };
}

// ---------- storage ----------

export function loadOpen() {
  try { return JSON.parse(localStorage.getItem(OPEN_KEY) || '[]'); } catch { return []; }
}
export function saveOpen(list) { localStorage.setItem(OPEN_KEY, JSON.stringify(list)); }
export function loadClosed() {
  try { return JSON.parse(localStorage.getItem(CLOSED_KEY) || '[]'); } catch { return []; }
}
export function saveClosed(list) { localStorage.setItem(CLOSED_KEY, JSON.stringify(list)); }
export function loadWallet() {
  try {
    const w = JSON.parse(localStorage.getItem(WALLET_KEY) || 'null');
    if (w && typeof w.balance === 'number') return w;
  } catch { /* fall through */ }
  return { balance: START_BALANCE };
}
export function saveWallet(w) { localStorage.setItem(WALLET_KEY, JSON.stringify(w)); }

// Pure: simulated Deposit / Withdraw on a paper-wallet snapshot.
// Virtual USD only — no real money moves, no on-chain call, no Phantom
// interaction. Returns { wallet } on success or { error } on bad input.
export function applyPaperDeposit(wallet, amount) {
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Enter an amount greater than 0.' };
  return { wallet: { ...wallet, balance: wallet.balance + amount } };
}
export function applyPaperWithdraw(wallet, amount) {
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Enter an amount greater than 0.' };
  if (amount > wallet.balance) return { error: 'Insufficient paper balance — withdraw cannot exceed the available balance.' };
  return { wallet: { ...wallet, balance: wallet.balance - amount } };
}

// ---------- limit orders (resting, paper) ----------

const LIMIT_KEY = 'tt_futures_orders_v1'; // resting limit orders

export function loadLimitOrders() {
  try {
    const arr = JSON.parse(localStorage.getItem(LIMIT_KEY) || '[]');
    if (!Array.isArray(arr)) return [];
    return arr.filter(o => o && typeof o.id === 'string' && (o.side === 'long' || o.side === 'short')
      && typeof o.coinId === 'string' && Number.isFinite(o.limitPrice) && Number.isFinite(o.margin));
  } catch { return []; }
}
export function saveLimitOrders(list) { localStorage.setItem(LIMIT_KEY, JSON.stringify(list)); }

// Pure: does the mark price fill a resting limit order?
// Long fills when the mark falls to (or below) the limit; short fills when
// the mark rises to (or above) the limit. Equality fills, like an exchange.
export function shouldFillLimit(side, limitPrice, mark) {
  if (mark == null || limitPrice == null || !Number.isFinite(mark) || !Number.isFinite(limitPrice)) return false;
  return side === 'long' ? mark <= limitPrice : mark >= limitPrice;
}

// ---------- UI ----------
// Layout mirrors a spot trade page (structure only, own orange identity):
// candlestick chart on top (pair strip + timeframe + OHLC legend),
// order form (Long/Short, Market/Limit, price, margin, leverage) left,
// market panel (mark price, 24h stats, resting limit orders) right,
// open positions + closed journal below. Paper only.

export function renderFutures(panel) {
  panel.innerHTML = '';
  const root = el(`<div>
    <h1>Futures (Paper)</h1>
    <p class="lead">Simulated perpetual positions — long / short with leverage on live CoinGecko prices. No real funds, no on-chain perps execution. Positions, limit orders and journal are stored only in this browser.</p>
    <div class="card"><h3 style="margin-top:0">How liquidation works</h3>
      <p class="hint">Maintenance margin rate is <b>0.5%</b>. Long liquidation = entry &times; (1 &minus; 1/leverage) &divide; (1 &minus; 0.5%). Short liquidation = entry &times; (1 + 1/leverage) &divide; (1 + 0.5%). At liquidation the position closes at the liquidation price and only the maintenance equity is returned. <b>Funding rate is not available from CoinGecko, so paper positions are not charged funding.</b></p>
    </div>
    <div class="fut-wallet card"></div>
    <div class="fut-grid">
      <div class="card fut-chart-card">
        <div class="pair-strip">
          <span class="pair-name" id="tt-fut-pair">SOL / USD</span>
          <span class="pair-price" id="tt-fut-mark">—</span>
          <span class="pair-change" id="tt-fut-chg"></span>
        </div>
        <div class="chart-head"><h3 style="margin:0">Price chart (USD)</h3>
          <span class="tf-btns">
            <button class="btn btn-ghost tf" data-range="1D">1D</button>
            <button class="btn btn-ghost tf" data-range="7D">7D</button>
            <button class="btn btn-ghost tf" data-range="30D">30D</button>
          </span>
        </div>
        <p class="ohlc-legend" id="tt-fut-legend"></p>
        <p class="hint chart-sub" id="tt-fut-sub"></p>
        <canvas class="chart" id="tt-fut-canvas"></canvas>
        <p class="hint chart-note hidden" id="tt-fut-note"></p>
        <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a></p>
      </div>

      <div class="card fut-form-card">
        <h3 style="margin-top:0">Order — <span id="tt-fut-form-sym">SOL</span></h3>
        <div class="seg">
          <button class="btn seg-btn" id="tt-fut-long" type="button">Long</button>
          <button class="btn seg-btn" id="tt-fut-short" type="button">Short</button>
        </div>
        <div class="seg" style="margin-top:8px">
          <button class="btn seg-btn" id="tt-fut-market" type="button">Market</button>
          <button class="btn seg-btn" id="tt-fut-limit" type="button">Limit</button>
        </div>
        <label for="tt-fut-coin">CoinGecko coin id</label>
        <input id="tt-fut-coin" type="text" value="solana" autocomplete="off" spellcheck="false">
        <label for="tt-fut-limit-price">Limit price (USD)</label>
        <div class="form-row">
          <div><input id="tt-fut-limit-price" type="number" min="0" step="any" inputmode="decimal" placeholder="e.g. 70.00" disabled></div>
          <div style="flex:0 0 auto"><button class="btn" id="tt-fut-use-mark" type="button">Mark</button></div>
        </div>
        <label for="tt-fut-margin">Margin (USD)</label>
        <input id="tt-fut-margin" type="number" min="1" step="1" value="100">
        <div class="pct-row">
          <button class="btn" data-pct="0.25" type="button">25%</button>
          <button class="btn" data-pct="0.5" type="button">50%</button>
          <button class="btn" data-pct="0.75" type="button">75%</button>
          <button class="btn" data-pct="1" type="button">MAX</button>
        </div>
        <label>Leverage</label>
        <div class="seg" id="tt-fut-lev-row">
          ${[1, 2, 3, 5, 10, 20].map((l) => `<button class="btn seg-btn" data-lev="${l}" type="button">${l}x</button>`).join('')}
        </div>
        <div class="fut-preview" id="tt-fut-preview"></div>
        <button class="btn btn-primary" id="tt-fut-open" type="button" style="width:100%;margin-top:12px">Open Long 10x</button>
        <p class="hint" id="tt-fut-msg" role="status"></p>
        <p class="small muted">Paper trading only — no real funds move. Limit orders rest locally and fill when the mark price crosses your limit (checked whenever marks refresh).</p>
      </div>

      <aside class="card fut-market-card">
        <h3 style="margin-top:0">Market</h3>
        <div id="tt-fut-market-body"><p class="muted">Loading market data…</p></div>
        <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a>. No central order book: paper perps are simulated against the CoinGecko mark price — no book is fabricated. Funding is not charged (CoinGecko has no funding-rate feed).</p>
        <h3>Open limit orders</h3>
        <div id="tt-fut-limits"><p class="muted">No open limit orders.</p></div>
      </aside>

      <div class="fut-open"></div>
      <div class="fut-closed"></div>
    </div>
    <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a></p>
  </div>`);
  panel.appendChild(root);

  const walletEl = root.querySelector('.fut-wallet');
  const coinInput = root.querySelector('#tt-fut-coin');
  const limitPriceInput = root.querySelector('#tt-fut-limit-price');
  const marginInput = root.querySelector('#tt-fut-margin');
  const previewEl = root.querySelector('#tt-fut-preview');
  const msgEl = root.querySelector('#tt-fut-msg');
  const openEl = root.querySelector('.fut-open');
  const closedEl = root.querySelector('.fut-closed');
  const pairEl = root.querySelector('#tt-fut-pair');
  const markEl = root.querySelector('#tt-fut-mark');
  const chgEl = root.querySelector('#tt-fut-chg');
  const canvas = root.querySelector('#tt-fut-canvas');
  const legendEl = root.querySelector('#tt-fut-legend');
  const subEl = root.querySelector('#tt-fut-sub');
  const noteEl = root.querySelector('#tt-fut-note');
  const marketBody = root.querySelector('#tt-fut-market-body');
  const limitsEl = root.querySelector('#tt-fut-limits');
  const openBtn = root.querySelector('#tt-fut-open');

  const sel = window.TT && window.TT.selected;
  if (sel && sel.kind === 'coin' && sel.id) coinInput.value = sel.id;

  let side = 'long';
  let orderType = 'market'; // 'market' | 'limit'
  let lev = 10;
  let livePrice = null;
  let priceCoin = '';
  let marks = {}; // coinId -> latest mark price
  let meta = null; // /coins market_data for the form coin
  let coinSymbol = (sel && sel.kind === 'coin' && sel.symbol)
    ? sel.symbol.toUpperCase() : formCoin().toUpperCase();
  let chartRange = '7D';
  let chartCandles = null;
  let chartPoints = null;
  let chartErr = '';
  let chartReq = 0;

  const RANGE_DAYS = { '1D': '1', '7D': '7', '30D': '30' };
  const COIN_GRAN = { '1D': '30-minute', '7D': '4-hour', '30D': '4-hour' };

  function wallet() { return loadWallet(); }
  function lockedMargin() { return loadOpen().reduce((s, p) => s + p.margin, 0); }
  function formCoin() { return coinInput.value.trim().toLowerCase(); }
  function formSymbol() { return coinSymbol; }

  function renderWallet() {
    const w = wallet();
    walletEl.innerHTML = `<h3 style="margin-top:0">Paper futures wallet</h3>
      <p>Available balance: <b>${esc(fmt.bal(w.balance))}</b> &nbsp;·&nbsp; Margin locked in open positions: <b>${esc(fmt.bal(lockedMargin()))}</b> &nbsp;·&nbsp; Total equity: <b>${esc(fmt.bal(w.balance + lockedMargin()))}</b></p>
      <p class="hint">Virtual USD only — starts at ${esc(fmt.usd(START_BALANCE))}. <button class="btn btn-ghost" id="tt-fut-reset">Reset wallet</button></p>
      <div class="dep-wd">
        <p class="hint" style="margin-top:10px"><b>Deposit / Withdraw</b> — Simulated — virtual funds only, no real money moves.</p>
        <div id="tt-fut-depaddr">${depositAddressHtml()}</div>
        <div class="form-row">
          <div><input id="tt-fut-dep-amt" type="number" min="0" step="any" inputmode="decimal" placeholder="Amount (USD)" value="100"></div>
          <div style="flex:0 0 auto"><button class="btn" id="tt-fut-deposit" type="button">Deposit</button></div>
          <div style="flex:0 0 auto"><button class="btn" id="tt-fut-withdraw" type="button">Withdraw</button></div>
        </div>
        ${withdrawDestHtml('tt-fut-dest')}
        <p class="hint" id="tt-fut-dep-msg" role="status"></p>
      </div>
      <div id="tt-fut-wallet-status"></div>`;
    wireDepositAddressCopy(walletEl);
    wireWithdrawDestInput(walletEl, 'tt-fut-dest');
    walletEl.querySelector('#tt-fut-reset').addEventListener('click', () => {
      if (!confirm('Reset the paper futures wallet to ' + fmt.usd(START_BALANCE) + ' and clear all open positions, limit orders and journal?')) return;
      saveWallet({ balance: START_BALANCE });
      saveOpen([]);
      saveClosed([]);
      saveLimitOrders([]);
      renderWallet(); renderOpen(); renderClosed(); renderLimits();
    });
    // Simulated deposit / withdraw: virtual USD in/out of the paper wallet.
    // Never touches the real SOL balance and never calls Phantom.
    function depWithdraw(kind) {
      const amount = Number(walletEl.querySelector('#tt-fut-dep-amt').value);
      let dest = '';
      if (kind === 'withdraw') {
        dest = (walletEl.querySelector('#tt-fut-dest').value || '').trim();
        const err = withdrawDestError(dest);
        if (err) {
          const m = walletEl.querySelector('#tt-fut-dep-msg');
          if (m) m.textContent = err;
          return;
        }
      }
      const res = kind === 'deposit' ? applyPaperDeposit(wallet(), amount) : applyPaperWithdraw(wallet(), amount);
      if (res.error) {
        const m = walletEl.querySelector('#tt-fut-dep-msg');
        if (m) m.textContent = res.error;
        return;
      }
      saveWallet(res.wallet);
      renderWallet();
      renderPreview();
      const m2 = walletEl.querySelector('#tt-fut-dep-msg');
      if (m2) m2.textContent = (kind === 'deposit' ? 'Deposited ' : 'Withdrew ')
        + fmt.usd(amount) + ' (simulated)' + (kind === 'withdraw' ? ' to ' + truncAddr(dest) : '')
        + '. New balance: ' + fmt.bal(res.wallet.balance) + '.';
    }
    walletEl.querySelector('#tt-fut-deposit').addEventListener('click', () => depWithdraw('deposit'));
    walletEl.querySelector('#tt-fut-withdraw').addEventListener('click', () => depWithdraw('withdraw'));
    renderFutWalletStatus();
  }

  // Wallet status only — the connect button lives in the global header.
  // Re-renders whenever the shared wallet state changes (connect from the
  // header, connect from the Solana tab, disconnect, account change).
  function renderFutWalletStatus() {
    const box = walletEl ? walletEl.querySelector('#tt-fut-wallet-status') : null;
    if (!box) return;
    const d = describeWallet(walletState);
    if (!d.connected) {
      box.innerHTML = '<p class="hint">No wallet connected — connect your wallet from the header to play as your address. Paper trading works without a wallet.</p>';
      return;
    }
    box.innerHTML = '<div class="kv"><span class="k">Connected wallet</span><span class="v">' + esc(d.truncated) + '</span></div>'
      + '<div class="kv"><span class="k">SOL balance</span><span class="v">' + esc(d.balanceText) + '</span></div>'
      + '<p class="hint">Paper trading is a simulation — no real funds move and nothing executes on-chain. The connected wallet is only used as your paper-account identity.</p>';
  }

  function entryPrice() {
    if (orderType === 'limit') {
      const lp = Number(limitPriceInput.value);
      return Number.isFinite(lp) && lp > 0 ? lp : null;
    }
    return livePrice != null && priceCoin === formCoin() ? livePrice : null;
  }

  // Market fill price: the mark shifted by the full slippage tolerance,
  // adverse to the trader. Limit orders keep the exact limit price.
  function marketEntry(mark) {
    if (mark == null) return null;
    return orderType === 'market'
      ? slipPrice(mark, getSlippagePct(), side === 'long' ? +1 : -1)
      : mark;
  }

  function renderPreview() {
    const mark = entryPrice();
    const entry = marketEntry(mark);
    const margin = Number(marginInput.value);
    openBtn.textContent = orderType === 'market'
      ? `Open ${side === 'long' ? 'Long' : 'Short'} ${lev}x`
      : `Place Limit ${side === 'long' ? 'Long' : 'Short'} ${lev}x`;
    root.querySelector('#tt-fut-long').classList.toggle('btn-primary', side === 'long');
    root.querySelector('#tt-fut-short').classList.toggle('btn-primary', side === 'short');
    root.querySelector('#tt-fut-market').classList.toggle('btn-primary', orderType === 'market');
    root.querySelector('#tt-fut-limit').classList.toggle('btn-primary', orderType === 'limit');
    root.querySelectorAll('#tt-fut-lev-row [data-lev]').forEach(b => b.classList.toggle('btn-primary', Number(b.dataset.lev) === lev));
    limitPriceInput.disabled = orderType !== 'limit';
    if (entry == null) {
      previewEl.innerHTML = '<p class="hint">' + (orderType === 'limit' ? 'Enter a limit price greater than 0.' : 'Live price loading — entry, notional, size and liquidation price appear here.') + '</p>';
      return;
    }
    if (!(margin > 0)) { previewEl.innerHTML = '<p class="hint">Margin must be greater than 0.</p>'; return; }
    const p = calcPosition({ side, entryPrice: entry, leverage: lev, margin });
    previewEl.innerHTML = `<table><tbody>
      <tr><td>Entry (${orderType === 'limit' ? 'limit' : 'live'})</td><td><b>${esc(fmt.price(entry))}</b>${orderType === 'market' && mark != null ? ' <span class="hint">(mark ' + esc(fmt.price(mark)) + ', incl. ' + getSlippagePct() + '% simulated slippage)</span>' : ''}</td></tr>
      <tr><td>Notional (${lev}x)</td><td>${esc(fmt.usd(p.notional))}</td></tr>
      <tr><td>Position size</td><td>${esc(fmt.num(p.qty, 4))} ${esc(formSymbol())}</td></tr>
      <tr><td>Liquidation price</td><td><b>${esc(fmt.price(p.liqPrice))}</b> (${side === 'long' ? 'price falling to this level liquidates' : 'price rising to this level liquidates'})</td></tr>
      <tr><td>Max loss</td><td>${esc(fmt.usd(p.maxLoss))} (your margin)</td></tr>
    </tbody></table>`;
  }

  // ---- chart (candlesticks, reused renderers from token.js) ----

  function redrawFutChart() {
    if (!canvas) return;
    root.querySelectorAll('.tf-btns .tf').forEach(b => b.classList.toggle('active', b.dataset.range === chartRange));
    if (legendEl) {
      if (chartCandles && chartCandles.length) legendEl.textContent = ohlcLegend(chartCandles[chartCandles.length - 1]);
      else if (chartPoints && chartPoints.length) legendEl.textContent = 'Close ' + fmt.price(chartPoints[chartPoints.length - 1].v);
      else legendEl.textContent = '';
    }
    if (chartCandles && chartCandles.length >= 2) {
      const s = summarizeCandles(chartCandles);
      drawCandles(canvas, chartCandles);
      if (subEl) subEl.textContent = `${s.n} candles · ${s.up} up / ${s.down} down · green = close ≥ open, red = close < open`;
      if (noteEl) noteEl.classList.add('hidden');
    } else if (chartPoints && chartPoints.length >= 2) {
      drawChart(canvas, chartPoints);
      if (subEl) subEl.textContent = 'Line chart of closing prices.';
      if (noteEl) {
        noteEl.textContent = 'Candlestick data is unavailable for this range' + (chartErr ? ' (' + chartErr + ')' : '') + ' — showing a line chart of closing prices instead. No candles are fabricated.';
        noteEl.classList.remove('hidden');
      }
    } else {
      drawChart(canvas, []);
      if (subEl) subEl.textContent = '';
      if (noteEl) {
        noteEl.textContent = 'No chart data is available for this coin' + (chartErr ? ' (' + chartErr + ')' : '') + '.';
        noteEl.classList.remove('hidden');
      }
    }
    const titleEl = root.querySelector('.fut-chart-card h3');
    if (titleEl) titleEl.textContent = `Candlestick — last ${chartRange === '1D' ? '24 hours' : chartRange === '7D' ? '7 days' : '30 days'} · ${COIN_GRAN[chartRange]} candles (USD)`;
  }

  async function loadFutChart(range) {
    chartRange = range;
    chartErr = '';
    const coinId = formCoin();
    if (!coinId) return;
    const myChart = ++chartReq;
    if (subEl) subEl.textContent = 'Loading ' + range + ' candles…';
    try {
      const rows = await cg(`/coins/${encodeURIComponent(coinId)}/ohlc`, { vs_currency: 'usd', days: RANGE_DAYS[range] });
      if (myChart !== chartReq) return;
      const c = toCandlesOhlc(rows);
      if (c.length >= 2) {
        chartCandles = c;
        chartPoints = c.map(k => ({ t: k.t, v: k.c }));
      } else {
        chartCandles = null;
        chartErr = 'too few candles returned';
      }
    } catch (e) {
      if (myChart !== chartReq) return;
      chartCandles = null;
      chartErr = String(e.message || e).slice(0, 120);
      try {
        const mc = await cg(`/coins/${encodeURIComponent(coinId)}/market_chart`, { vs_currency: 'usd', days: RANGE_DAYS[range] });
        if (myChart !== chartReq) return;
        chartPoints = (mc.prices || []).map(([t, v]) => ({ t, v })).filter(p => p.v != null);
      } catch { /* keep the previous line points */ }
    }
    if (myChart === chartReq) redrawFutChart();
  }

  async function loadMarketMeta() {
    const coinId = formCoin();
    if (!coinId) return;
    try {
      const data = await cg(`/coins/${encodeURIComponent(coinId)}`, { localization: 'false', tickers: 'false', market_data: 'true', community_data: 'false', developer_data: 'false', sparkline: 'false' });
      if (formCoin() !== coinId) return;
      meta = data?.market_data || null;
      // Seed the form's live price from this same response: the market panel
      // already shows current_price, so the order preview (entry / notional /
      // size / liquidation) becomes usable as soon as market data lands
      // instead of waiting on a second, separately queued /simple/price call
      // (keyless mode serializes requests at ~12s each). refreshFormPrice()
      // still refreshes the mark afterwards.
      const mp = Number(meta?.current_price?.usd);
      if (Number.isFinite(mp) && mp > 0) {
        livePrice = mp;
        priceCoin = coinId;
        marks[coinId] = mp;
      }
      if (data?.symbol) coinSymbol = String(data.symbol).toUpperCase();
      root.querySelector('#tt-fut-form-sym').textContent = coinSymbol;
      renderPairStrip();
      renderMarketPanel();
      renderPreview();
    } catch (e) {
      meta = null;
      marketBody.innerHTML = '<p class="error">Market data could not be loaded: ' + esc(e.message || 'unknown error') + '</p>';
    }
  }

  function renderPairStrip() {
    pairEl.textContent = formSymbol() + ' / USD';
    markEl.textContent = livePrice != null && priceCoin === formCoin() ? fmt.price(livePrice) : '—';
    const chg = meta ? meta.price_change_percentage_24h : null;
    chgEl.textContent = chg != null ? fmt.pct(chg) : '';
    chgEl.className = 'pair-change ' + (chg == null ? '' : chg >= 0 ? 'up' : 'down');
  }

  function renderMarketPanel() {
    if (!meta) { marketBody.innerHTML = '<p class="muted">Market data unavailable for this coin.</p>'; return; }
    const md = meta;
    marketBody.innerHTML = ''
      + '<div class="kv"><span class="k">Mark price</span><span class="v">' + fmt.price(Number(md.current_price?.usd)) + '</span></div>'
      + '<div class="kv"><span class="k">24h change</span><span class="v ' + ((Number(md.price_change_percentage_24h) || 0) >= 0 ? 'up' : 'down') + '">' + fmt.pct(Number(md.price_change_percentage_24h)) + '</span></div>'
      + '<div class="kv"><span class="k">24h high / low</span><span class="v">' + fmt.price(Number(md.high_24h?.usd)) + ' / ' + fmt.price(Number(md.low_24h?.usd)) + '</span></div>'
      + '<div class="kv"><span class="k">24h volume</span><span class="v">' + fmt.usd(Number(md.total_volume?.usd)) + '</span></div>'
      + '<div class="kv"><span class="k">Market cap</span><span class="v">' + fmt.usd(Number(md.market_cap?.usd)) + '</span></div>';
  }

  // ---- prices & marks ----

  async function fetchPrice(coinId) {
    const data = await cg(`/simple/price?ids=${encodeURIComponent(coinId)}&vs_currencies=usd`);
    const price = data && data[coinId] && data[coinId].usd;
    return (price != null && Number(price) > 0) ? Number(price) : null;
  }

  async function refreshFormPrice() {
    const coinId = formCoin();
    if (!coinId) return;
    try {
      const p = await fetchPrice(coinId);
      if (p != null) {
        livePrice = p;
        priceCoin = coinId;
        marks[coinId] = p;
        checkLimitFills();
      } else {
        livePrice = null;
      }
    } catch (e) {
      livePrice = null;
      msgEl.textContent = 'Live price failed to load: ' + e.message;
    }
    renderPairStrip();
    renderPreview();
  }

  function renderOpen() {
    const list = loadOpen();
    if (!list.length) {
      openEl.innerHTML = '<div class="card"><h3 style="margin-top:0">Open positions</h3><p class="hint">No open positions yet.</p></div>';
      return;
    }
    const rows = list.map((p) => {
      const mark = marks[p.coinId];
      const pnl = calcUnrealizedPnl({ side: p.side, entryPrice: p.entryPrice, markPrice: mark, qty: p.qty });
      const roe = pnl != null ? (pnl / p.margin) * 100 : null;
      return `<tr>
        <td><b>${esc(p.symbol)}</b><br><span class="hint">${esc(p.side)} ${p.leverage}x</span></td>
        <td>${esc(fmt.price(p.entryPrice))}</td>
        <td>${mark != null ? esc(fmt.price(mark)) : '—'}</td>
        <td>${esc(fmt.usd(p.margin))}</td>
        <td>${esc(fmt.usd(p.notional))}</td>
        <td><b>${esc(fmt.price(p.liqPrice))}</b></td>
        <td class="${pnl == null ? '' : (pnl >= 0 ? 'up' : 'down')}">${pnl != null ? esc(fmt.usd(pnl)) + ' (' + esc(fmt.pct(roe)) + ')' : '—'}</td>
        <td>${esc(new Date(p.openedAt).toLocaleString('en-US'))}</td>
        <td><button class="btn btn-ghost" data-close="${p.id}">Close</button></td>
      </tr>`;
    }).join('');
    openEl.innerHTML = `<div class="card"><h3 style="margin-top:0">Open positions (${list.length}) <button class="btn btn-ghost" id="tt-fut-refresh-marks">Refresh marks</button></h3>
      <table><thead><tr><th>Position</th><th>Entry</th><th>Mark</th><th>Margin</th><th>Notional</th><th>Liquidation</th><th>uPnL (ROE)</th><th>Opened</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      <p class="hint">Marks refresh from CoinGecko on demand. If a mark crosses the liquidation price, the position is liquidated automatically on refresh.</p></div>`;
    openEl.querySelector('#tt-fut-refresh-marks').addEventListener('click', refreshMarks);
    openEl.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => closePosition(b.dataset.close, 'closed')));
  }

  function renderClosed() {
    const list = loadClosed();
    if (!list.length) {
      closedEl.innerHTML = '<div class="card"><h3 style="margin-top:0">Journal — closed positions</h3><p class="hint">Nothing closed yet. Closing a position records its realized P&amp;L here.</p></div>';
      return;
    }
    const total = list.reduce((s, c) => s + c.pnl, 0);
    const rows = list.map((c) => `<tr>
      <td><b>${esc(c.symbol)}</b><br><span class="hint">${esc(c.side)} ${c.leverage}x</span></td>
      <td>${esc(fmt.price(c.entryPrice))}</td>
      <td>${esc(fmt.price(c.exitPrice))}</td>
      <td>${esc(fmt.usd(c.margin))}</td>
      <td class="${c.pnl >= 0 ? 'up' : 'down'}">${esc(fmt.usd(c.pnl))}</td>
      <td>${esc(c.reason === 'liquidated' ? 'Liquidated' : 'Closed')}</td>
      <td>${esc(new Date(c.closedAt).toLocaleString('en-US'))}</td>
    </tr>`).join('');
    closedEl.innerHTML = `<div class="card"><h3 style="margin-top:0">Journal — closed positions (${list.length})</h3>
      <p>Total realized P&amp;L: <b class="${total >= 0 ? 'up' : 'down'}">${esc(fmt.usd(total))}</b></p>
      <table><thead><tr><th>Position</th><th>Entry</th><th>Exit</th><th>Margin</th><th>Realized P&amp;L</th><th>Outcome</th><th>Closed</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function renderLimits() {
    const list = loadLimitOrders();
    const open = list.filter(o => o.status === 'open');
    const failed = list.filter(o => o.status === 'failed');
    if (!open.length && !failed.length) {
      limitsEl.innerHTML = '<p class="muted">No open limit orders.</p>';
      return;
    }
    const row = (o) => '<tr><td><b>' + esc(o.symbol) + '</b><br><span class="hint">' + esc(o.side) + ' ' + o.leverage + 'x</span></td>'
      + '<td class="num">' + fmt.price(o.limitPrice) + '</td>'
      + '<td class="num">' + fmt.usd(o.margin) + '</td>'
      + '<td>' + (o.status === 'failed'
        ? '<span class="down">' + esc(o.error || 'Failed') + '</span>'
        : esc(new Date(o.ts).toLocaleString('en-US'))) + '</td>'
      + '<td>' + (o.status === 'open'
        ? '<button class="btn btn-ghost" data-cancel-limit="' + esc(o.id) + '">Cancel</button>'
        : '<button class="btn btn-ghost" data-remove-limit="' + esc(o.id) + '">Remove</button>') + '</td></tr>';
    limitsEl.innerHTML = '<table><thead><tr><th>Order</th><th class="num">Limit</th><th class="num">Margin</th><th>Placed / status</th><th></th></tr></thead><tbody>'
      + open.map(row).join('') + failed.map(row).join('') + '</tbody></table>'
      + '<p class="hint">Limit orders fill when the mark price crosses the limit (checked whenever marks refresh).</p>';
    limitsEl.querySelectorAll('[data-cancel-limit]').forEach(b => b.addEventListener('click', () => {
      saveLimitOrders(loadLimitOrders().filter(o => o.id !== b.dataset.cancelLimit));
      renderLimits();
    }));
    limitsEl.querySelectorAll('[data-remove-limit]').forEach(b => b.addEventListener('click', () => {
      saveLimitOrders(loadLimitOrders().filter(o => o.id !== b.dataset.removeLimit));
      renderLimits();
    }));
  }

  function checkLimitFills() {
    const all = loadLimitOrders();
    if (!all.some(o => o.status === 'open')) return;
    let changed = false;
    const w = wallet();
    const open = loadOpen();
    for (const o of all) {
      if (o.status !== 'open') continue;
      const mark = marks[o.coinId];
      if (mark == null || !shouldFillLimit(o.side, o.limitPrice, mark)) continue;
      if (o.margin > w.balance) {
        o.status = 'failed';
        o.error = 'Insufficient paper balance at fill (' + fmt.bal(w.balance) + ' available).';
        changed = true;
        continue;
      }
      const pos = calcPosition({ side: o.side, entryPrice: o.limitPrice, leverage: o.leverage, margin: o.margin });
      open.push({
        id: 'fut_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        coinId: o.coinId, symbol: o.symbol, side: o.side, leverage: o.leverage,
        entryPrice: o.limitPrice, margin: o.margin, notional: pos.notional, qty: pos.qty, liqPrice: pos.liqPrice,
        openedAt: Date.now(),
      });
      w.balance -= o.margin;
      o.status = 'filled';
      o.filledAt = Date.now();
      changed = true;
    }
    if (changed) {
      saveLimitOrders(all);
      saveOpen(open);
      saveWallet(w);
      renderWallet(); renderOpen(); renderLimits();
      msgEl.textContent = 'A limit order filled at its limit price — see open positions.';
    }
  }

  async function refreshMarks() {
    const list = loadOpen();
    const limits = loadLimitOrders().filter(o => o.status === 'open');
    const ids = [...new Set([...list.map((p) => p.coinId), ...limits.map((o) => o.coinId)])];
    if (!ids.length) return;
    try {
      const data = await cg(`/simple/price?ids=${ids.map(encodeURIComponent).join(',')}&vs_currencies=usd`);
      ids.forEach((id) => {
        if (data && data[id] && data[id].usd != null) marks[id] = Number(data[id].usd);
      });
    } catch (e) {
      msgEl.textContent = 'Failed to refresh marks: ' + e.message;
      return;
    }
    checkLimitFills();
    // Liquidation check on fresh marks.
    let remaining = loadOpen();
    let changed = false;
    const closed = loadClosed();
    const w = wallet();
    remaining = remaining.filter((p) => {
      const mark = marks[p.coinId];
      if (mark == null) return true;
      const { pnl, returned, isLiq } = calcClose({ side: p.side, entryPrice: p.entryPrice, exitPrice: mark, qty: p.qty, margin: p.margin, leverage: p.leverage });
      if (!isLiq) return true;
      closed.push({ ...p, exitPrice: p.liqPrice, pnl, closedAt: Date.now(), reason: 'liquidated' });
      w.balance += returned;
      changed = true;
      return false;
    });
    if (changed) {
      saveOpen(remaining); saveClosed(closed); saveWallet(w);
      msgEl.textContent = 'A position was liquidated at its liquidation price. See the journal.';
      renderWallet();
    }
    renderOpen(); renderClosed(); renderLimits();
  }

  function closePosition(id, reason) {
    const list = loadOpen();
    const p = list.find((x) => x.id === id);
    if (!p) return;
    const mark = marks[p.coinId];
    if (mark == null) { msgEl.textContent = 'Refresh marks first — the close price is the live mark price.'; return; }
    // Manual close is a market fill: the exit is shifted by simulated
    // slippage, adverse to the trader (longs sell lower, shorts buy higher).
    const s = getSlippagePct();
    const exit = slipPrice(mark, s, p.side === 'long' ? -1 : +1);
    const { pnl, returned } = calcClose({ side: p.side, entryPrice: p.entryPrice, exitPrice: exit, qty: p.qty, margin: p.margin, leverage: p.leverage });
    const w = wallet();
    w.balance += returned;
    saveWallet(w);
    saveOpen(list.filter((x) => x.id !== id));
    const closed = loadClosed();
    closed.push({ ...p, exitPrice: exit, pnl, closedAt: Date.now(), reason });
    saveClosed(closed);
    msgEl.textContent = `Closed ${p.symbol} ${p.side} ${p.leverage}x at ${fmt.price(exit)} (mark ${fmt.price(mark)}, incl. ${s}% simulated slippage) — realized P&L ${fmt.usd(pnl)}.`;
    renderWallet(); renderOpen(); renderClosed();
  }

  function openPosition() {
    const coinId = formCoin();
    const margin = Number(marginInput.value);
    if (!coinId) { msgEl.textContent = 'Enter a CoinGecko coin id.'; return; }
    if (!(margin > 0)) { msgEl.textContent = 'Margin must be greater than 0.'; return; }
    const w = wallet();
    if (margin > w.balance) { msgEl.textContent = `Not enough paper balance (${fmt.bal(w.balance)} available).`; return; }

    if (orderType === 'limit') {
      const lp = Number(limitPriceInput.value);
      if (!Number.isFinite(lp) || lp <= 0) { msgEl.textContent = 'Enter a limit price greater than 0.'; return; }
      const pos = calcPosition({ side, entryPrice: lp, leverage: lev, margin });
      const orders = loadLimitOrders();
      orders.unshift({
        id: 'flim_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        ts: Date.now(), coinId, symbol: formSymbol(), side, leverage: lev,
        margin, limitPrice: lp, qty: pos.qty, status: 'open',
      });
      saveLimitOrders(orders);
      msgEl.textContent = `Limit ${side} ${lev}x ${formSymbol()} placed: ${fmt.num(pos.qty, 4)} @ ${fmt.price(lp)} (margin ${fmt.usd(margin)}). It fills when the mark price crosses your limit.`;
      renderLimits();
      renderPreview();
      return;
    }

    // Market: open at the live mark price, shifted by simulated slippage
    // (worst case, adverse to the trader). The mark itself stays the mark.
    msgEl.textContent = 'Fetching live entry price…';
    fetchPrice(coinId).then((mark) => {
      if (mark == null) { msgEl.textContent = `No live price for "${coinId}".`; return; }
      const w2 = wallet();
      if (margin > w2.balance) { msgEl.textContent = `Not enough paper balance (${fmt.bal(w2.balance)} available).`; return; }
      const s = getSlippagePct();
      const entry = slipPrice(mark, s, side === 'long' ? +1 : -1);
      const pos = calcPosition({ side, entryPrice: entry, leverage: lev, margin });
      const list = loadOpen();
      list.push({
        id: 'fut_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        coinId, symbol: formSymbol(), side, leverage: lev,
        entryPrice: entry, margin, notional: pos.notional, qty: pos.qty, liqPrice: pos.liqPrice,
        openedAt: Date.now(),
      });
      saveOpen(list);
      w2.balance -= margin;
      saveWallet(w2);
      marks[coinId] = mark;
      livePrice = mark;
      priceCoin = coinId;
      msgEl.textContent = `Opened ${side} ${lev}x ${formSymbol()} at ${fmt.price(entry)} (mark ${fmt.price(mark)}, incl. ${s}% simulated slippage) — liquidation ${fmt.price(pos.liqPrice)}.`;
      renderPairStrip(); renderWallet(); renderOpen(); renderPreview();
    }).catch((e) => { msgEl.textContent = 'Failed to load price: ' + e.message; });
  }

  // ---- wiring ----

  root.querySelector('#tt-fut-long').addEventListener('click', () => { side = 'long'; renderPreview(); });
  root.querySelector('#tt-fut-short').addEventListener('click', () => { side = 'short'; renderPreview(); });
  root.querySelector('#tt-fut-market').addEventListener('click', () => { orderType = 'market'; renderPreview(); });
  root.querySelector('#tt-fut-limit').addEventListener('click', () => { orderType = 'limit'; renderPreview(); });
  root.querySelectorAll('#tt-fut-lev-row [data-lev]').forEach(b => b.addEventListener('click', () => { lev = Number(b.dataset.lev); renderPreview(); }));
  root.querySelector('#tt-fut-use-mark').addEventListener('click', () => {
    if (livePrice != null && priceCoin === formCoin()) { limitPriceInput.value = String(livePrice); renderPreview(); }
    else msgEl.textContent = 'No live mark price yet — wait for the price to load.';
  });
  root.querySelectorAll('[data-pct]').forEach(b => b.addEventListener('click', () => {
    const pct = Number(b.dataset.pct);
    const avail = wallet().balance;
    marginInput.value = String(Math.max(0, Number((avail * pct).toFixed(2))));
    renderPreview();
  }));
  openBtn.addEventListener('click', openPosition);
  [coinInput, limitPriceInput, marginInput].forEach((elx) => {
    elx.addEventListener('input', renderPreview);
    elx.addEventListener('change', renderPreview);
  });
  coinInput.addEventListener('change', () => {
    livePrice = null;
    priceCoin = '';
    meta = null;
    coinSymbol = formCoin().toUpperCase();
    root.querySelector('#tt-fut-form-sym').textContent = coinSymbol;
    renderPairStrip();
    renderMarketPanel();
    refreshFormPrice();
    loadMarketMeta();
    loadFutChart(chartRange);
  });
  root.querySelectorAll('.tf-btns .tf').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.range !== chartRange) loadFutChart(b.dataset.range);
  }));
  window.addEventListener('resize', () => redrawFutChart());

  // Keep the wallet status and the deposit address row in sync with the
  // global header wallet (connect / disconnect / account change). Only the
  // status box and the address row refresh — the amount / destination
  // inputs are left untouched.
  subscribeWallet(() => {
    renderFutWalletStatus();
    const box = walletEl.querySelector('#tt-fut-depaddr');
    if (box) { box.innerHTML = depositAddressHtml(); wireDepositAddressCopy(walletEl); }
  });

  // Refresh when another tab selects a coin.
  document.addEventListener('tt:select', (e) => {
    const t = e.detail;
    if (!t || t.kind !== 'coin' || !t.id || t.id === formCoin()) return;
    coinInput.value = t.id;
    coinInput.dispatchEvent(new Event('change', { bubbles: true }));
    if (t.symbol) {
      coinSymbol = t.symbol.toUpperCase();
      root.querySelector('#tt-fut-form-sym').textContent = coinSymbol;
      renderPairStrip();
      renderPreview();
    }
  });

  renderWallet(); renderOpen(); renderClosed(); renderLimits(); renderPreview();
  refreshFormPrice();
  loadMarketMeta();
  loadFutChart(chartRange);
  refreshMarks();
}
