// TailTerminal — Paper Trading tab.
// Virtual $10,000 portfolio. All prices are live from CoinGecko via cg();
// no mock or fabricated prices are ever used. P&L is computed from live prices.
import { cg, fmt, el, esc, getSlippagePct, slipPrice } from './api.js';

const LS_KEY = 'tt_paper_v1';
export const START_CASH = 10000;

function initialState() {
  return { cash: START_CASH, positions: [], trades: [] };
}

function loadState() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return initialState();
    const s = JSON.parse(raw);
    if (!s || typeof s.cash !== 'number' || !Number.isFinite(s.cash)) return initialState();
    if (!Array.isArray(s.positions) || !Array.isArray(s.trades)) return initialState();
    return {
      cash: s.cash,
      positions: s.positions.filter(p => p && typeof p.key === 'string' && typeof p.symbol === 'string'
        && Number.isFinite(p.qty) && Number.isFinite(p.avgPrice)),
      trades: s.trades.filter(t => t && Number.isFinite(t.ts) && (t.side === 'BUY' || t.side === 'SELL')
        && typeof t.symbol === 'string' && Number.isFinite(t.qty) && Number.isFinite(t.price)),
    };
  } catch {
    return initialState();
  }
}

function posKey(sel) {
  if (!sel) return '';
  return sel.kind === 'token' ? 'token:' + (sel.address || '') : 'coin:' + (sel.id || '');
}

function parseKey(key) {
  const i = String(key).indexOf(':');
  return { kind: key.slice(0, i), ref: key.slice(i + 1) };
}

// ---- shared paper engine (also used by the Terminal trade ticket) ----
// Pure trade execution against a state object: validates, mutates, journals.
// Returns { ok: true } or { ok: false, error }. Mirrors doTrade() below.
export function loadPaperState() { return loadState(); }
export function savePaperState(s) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(s)); } catch {}
}
export function paperPosKey(sel) { return posKey(sel); }
export function applyPaperTrade(state, { side, key, symbol, qty, price }) {
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) {
    return { ok: false, error: 'Invalid trade: quantity and price must be positive numbers.' };
  }
  const cost = qty * price;
  const pos = state.positions.find(p => p.key === key);
  // Realized P&L, recorded on the journal entry so the P&L calendar can
  // group it by close date. Only a SELL realises anything: qty sold times
  // (sell price − average cost held before this sell).
  let realizedPnl;
  if (side === 'BUY') {
    if (cost > state.cash + 1e-9) {
      return { ok: false, error: 'Insufficient cash: this trade costs ' + fmt.usd(cost) + ' but you have ' + fmt.bal(state.cash) + '.' };
    }
    state.cash -= cost;
    if (pos) {
      pos.avgPrice = (pos.qty * pos.avgPrice + qty * price) / (pos.qty + qty);
      pos.qty += qty;
    } else {
      state.positions.push({ key, symbol, qty, avgPrice: price });
    }
  } else if (side === 'SELL') {
    const held = pos ? pos.qty : 0;
    if (qty > held + 1e-9) {
      return { ok: false, error: 'You only hold ' + fmt.num(held, 6) + ' ' + symbol + ' — cannot sell ' + fmt.num(qty, 6) + '.' };
    }
    realizedPnl = qty * (price - pos.avgPrice);
    state.cash += cost;
    pos.qty -= qty;
    if (pos.qty <= 1e-9) state.positions.splice(state.positions.indexOf(pos), 1);
  } else {
    return { ok: false, error: 'Unknown side: ' + side };
  }
  state.trades.unshift({ ts: Date.now(), side, symbol, qty, price,
    ...(realizedPnl !== undefined ? { realizedPnl } : {}) });
  return { ok: true };
}
export function notifyPaperChanged() {
  document.dispatchEvent(new CustomEvent('tt:paper-changed'));
}

// Pure: a market fill with simulated slippage (worst case = full tolerance,
// adverse to the trader — the price is always shifted against you).
// BUY with usd: spend exactly `usd`; execPrice = price*(1+s);
//   qty = usd/execPrice; slippageUsd = usd - qty*price (value lost vs mark).
// BUY with qty: pay qty*execPrice; slippageUsd = qty*(execPrice-price).
// SELL (qty): receive qty*execPrice with execPrice = price*(1-s);
//   slippageUsd = qty*price - proceeds.
// Returns { execPrice, qty, total, slippageUsd } — total is the cash that
// moves (BUY = cash spent, SELL = cash received) — or { error }.
export function calcSpotFill({ side, price, usd, qty, slippagePct }) {
  const s = Number.isFinite(slippagePct) ? slippagePct : getSlippagePct();
  if (!Number.isFinite(price) || price <= 0) return { error: 'Invalid price.' };
  if (side === 'BUY') {
    const execPrice = slipPrice(price, s, +1);
    if (usd !== undefined) {
      if (!Number.isFinite(usd) || usd <= 0) return { error: 'Invalid amount.' };
      const q = usd / execPrice;
      return { execPrice, qty: q, total: usd, slippageUsd: usd - q * price };
    }
    if (!Number.isFinite(qty) || qty <= 0) return { error: 'Invalid amount.' };
    return { execPrice, qty, total: qty * execPrice, slippageUsd: qty * (execPrice - price) };
  }
  if (side === 'SELL') {
    if (!Number.isFinite(qty) || qty <= 0) return { error: 'Invalid amount.' };
    const execPrice = slipPrice(price, s, -1);
    return { execPrice, qty, total: qty * execPrice, slippageUsd: qty * price - qty * execPrice };
  }
  return { error: 'Unknown side: ' + side };
}

// Live price for a selected token, or for a position (parsed from its key).
// coin: GET /simple/price?ids={id}&vs_currencies=usd
// token: GET /onchain/simple/networks/solana/token_price/{address}
// Returns a finite number, or throws with an honest error message.
async function fetchPrice(sel, force = false) {
  if (!sel || (sel.kind !== 'token' && !sel.id) || (sel.kind === 'token' && !sel.address)) {
    throw new Error('No token selected.');
  }
  const ttl = force ? 0 : 60000;
  let price;
  if (sel.kind === 'token') {
    const data = await cg('/onchain/simple/networks/solana/token_price/' + sel.address, {}, { ttl });
    const map = data?.data?.attributes?.token_prices || data?.token_prices || data;
    const raw = map && typeof map === 'object' ? (map[sel.address] ?? map[sel.address.toLowerCase()]) : undefined;
    price = Number(raw);
  } else {
    const data = await cg('/simple/price', { ids: sel.id, vs_currencies: 'usd' }, { ttl });
    price = Number(data?.[sel.id]?.usd);
  }
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error('CoinGecko returned no usable price for ' + (sel.symbol || sel.id || sel.address) + '.');
  }
  return price;
}

export function renderPaper(panel) {
  let state = loadState();
  let selected = (window.TT && window.TT.selected)
    || { kind: 'coin', id: 'solana', symbol: 'SOL', name: 'Solana' };
  let livePrice = null;      // live price of the selected token, null = unknown
  let priceError = null;     // honest error string when the selected-token price fails
  let priceLoading = false;
  let mode = 'usd';          // 'usd' | 'units' — amount input mode
  const priceCache = new Map(); // posKey -> { price } | { error }

  function save() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch {}
  }

  const root = el(`
    <div>
      <h1>Paper Trading</h1>
      <p class="lead">Practice with a virtual $10,000. Every price below is live from CoinGecko — no simulated prices.</p>

      <div class="card">
        <h2 style="margin-top:0">Portfolio</h2>
        <div class="grid cols-2">
          <div>
            <div class="kv"><span class="k">Cash</span><span class="v" id="pp-cash">—</span></div>
            <div class="kv"><span class="k">Positions value (live)</span><span class="v" id="pp-posval">—</span></div>
          </div>
          <div>
            <div class="kv"><span class="k">Total portfolio</span><span class="v" id="pp-total">—</span></div>
            <div class="kv"><span class="k">Total P&amp;L vs $10,000 start</span><span class="v" id="pp-pnl">—</span></div>
          </div>
        </div>
        <p class="small muted" id="pp-note"></p>
      </div>

      <div class="card">
        <h2 style="margin-top:0">Trade</h2>
        <div class="kv"><span class="k">Token</span><span class="v" id="pp-token">—</span></div>
        <div class="kv"><span class="k">Live price</span><span class="v" id="pp-price">Loading live price…</span></div>
        <div class="kv"><span class="k">You hold</span><span class="v" id="pp-held">—</span></div>
        <div class="form-row" style="margin-top:10px">
          <button class="btn" id="pp-mode-usd" type="button">Amount in USD</button>
          <button class="btn" id="pp-mode-units" type="button">Amount in units</button>
          <button class="btn btn-ghost" id="pp-refresh" type="button">↻ Refresh price</button>
        </div>
        <label id="pp-amount-label" for="pp-amount">Amount (USD)</label>
        <input id="pp-amount" type="number" min="0" step="any" inputmode="decimal" placeholder="e.g. 100">
        <p class="small muted" id="pp-equiv"></p>
        <p class="small muted" id="pp-slip-note"></p>
        <div class="form-row" style="margin-top:12px">
          <button class="btn btn-primary" id="pp-buy" type="button">Buy</button>
          <button class="btn btn-danger" id="pp-sell" type="button">Sell</button>
        </div>
        <p class="small" id="pp-msg" role="status"></p>
      </div>

      <div class="card">
        <h2 style="margin-top:0">Positions</h2>
        <div id="pp-positions"><p class="muted">Loading live prices…</p></div>
      </div>

      <div class="card">
        <h2 style="margin-top:0">Trade Journal</h2>
        <div id="pp-journal"><p class="muted">No trades yet. Your first buy or sell will appear here.</p></div>
        <div style="margin-top:14px">
          <button class="btn btn-danger" id="pp-reset" type="button">Reset paper account</button>
          <span class="small muted"> Restores $10,000 cash and clears all positions and trades.</span>
        </div>
      </div>

      <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a>. Paper trading only — no real funds move.</p>
    </div>
  `);
  panel.appendChild(root);

  const $ = (id) => root.querySelector('#' + id);

  function heldQty() {
    const p = state.positions.find(p => p.key === posKey(selected));
    return p ? p.qty : 0;
  }

  function renderSummary() {
    let posValue = 0;
    let unknown = 0;
    for (const p of state.positions) {
      const c = priceCache.get(p.key);
      if (c && Number.isFinite(c.price)) posValue += p.qty * c.price;
      else unknown += 1;
    }
    const total = state.cash + posValue;
    const pnl = total - START_CASH;
    const pnlPct = (pnl / START_CASH) * 100;
    $('pp-cash').textContent = fmt.bal(state.cash);
    $('pp-posval').textContent = fmt.bal(posValue);
    $('pp-total').textContent = fmt.bal(total);
    const pnlEl = $('pp-pnl');
    pnlEl.textContent = (pnl >= 0 ? '+' : '') + fmt.bal(pnl) + ' (' + fmt.pct(pnlPct) + ')';
    pnlEl.className = 'v ' + (pnl > 0 ? 'up' : pnl < 0 ? 'down' : '');
    $('pp-note').textContent = unknown > 0
      ? 'Note: live price is unavailable for ' + unknown + ' position' + (unknown > 1 ? 's' : '') + ' right now, so its value is excluded from the totals above.'
      : state.positions.length === 0
        ? 'No open positions — portfolio value equals cash.'
        : 'Position values and P&L use live CoinGecko prices.';
  }

  function renderPositions() {
    const box = $('pp-positions');
    if (state.positions.length === 0) {
      box.innerHTML = '<p class="muted">No open positions yet. Buy a token above to open your first position.</p>';
      return;
    }
    const rows = state.positions.map(p => {
      const c = priceCache.get(p.key);
      const live = c && Number.isFinite(c.price) ? c.price : null;
      const value = live !== null ? p.qty * live : null;
      const pnl = live !== null ? (live - p.avgPrice) * p.qty : null;
      const pnlPct = live !== null && p.avgPrice > 0 ? ((live - p.avgPrice) / p.avgPrice) * 100 : null;
      const pnlCls = pnl === null ? '' : pnl > 0 ? 'up' : pnl < 0 ? 'down' : '';
      return '<tr>'
        + '<td><strong>' + esc(p.symbol) + '</strong></td>'
        + '<td class="num">' + fmt.num(p.qty, 6) + '</td>'
        + '<td class="num">' + fmt.price(p.avgPrice) + '</td>'
        + '<td class="num">' + (live !== null ? fmt.price(live) : '<span class="muted">price unavailable</span>') + '</td>'
        + '<td class="num">' + (value !== null ? fmt.usd(value) : '—') + '</td>'
        + '<td class="num ' + pnlCls + '">' + (pnl !== null ? (pnl >= 0 ? '+' : '') + fmt.usd(pnl) + ' (' + fmt.pct(pnlPct) + ')' : '—') + '</td>'
        + '</tr>';
    }).join('');
    box.innerHTML = '<table><thead><tr>'
      + '<th>Symbol</th><th class="num">Qty</th><th class="num">Avg price</th>'
      + '<th class="num">Live price</th><th class="num">Value</th><th class="num">Unrealized P&amp;L</th>'
      + '</tr></thead><tbody>' + rows + '</tbody></table>'
      + '<p class="small muted">Live prices by CoinGecko API.</p>';
  }

  function renderJournal() {
    const box = $('pp-journal');
    if (state.trades.length === 0) {
      box.innerHTML = '<p class="muted">No trades yet. Your first buy or sell will appear here.</p>';
      return;
    }
    const rows = state.trades.map(t => {
      const total = t.qty * t.price;
      const badge = t.side === 'BUY'
        ? '<span class="badge buy">BUY</span>'
        : '<span class="badge" style="color:var(--danger);border-color:var(--danger)">SELL</span>';
      return '<tr>'
        + '<td>' + esc(new Date(t.ts).toLocaleString('en-US')) + '</td>'
        + '<td>' + badge + '</td>'
        + '<td><strong>' + esc(t.symbol) + '</strong></td>'
        + '<td class="num">' + fmt.num(t.qty, 6) + '</td>'
        + '<td class="num">' + fmt.price(t.price) + '</td>'
        + '<td class="num">' + fmt.usd(total) + '</td>'
        + '<td class="num">' + (t.slippageUsd > 0 ? fmt.usd(t.slippageUsd) : '—') + '</td>'
        + '</tr>';
    }).join('');
    box.innerHTML = '<table><thead><tr>'
      + '<th>Time</th><th>Side</th><th>Symbol</th>'
      + '<th class="num">Qty</th><th class="num">Price</th><th class="num">Total</th><th class="num">Slippage</th>'
      + '</tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderForm() {
    $('pp-token').textContent = selected.symbol + ' — ' + selected.name
      + (selected.kind === 'token' ? ' (on-chain token)' : '');
    $('pp-price').textContent = priceLoading
      ? 'Loading live price…'
      : livePrice !== null ? fmt.price(livePrice)
      : 'Price unavailable';
    $('pp-held').textContent = fmt.num(heldQty(), 6) + ' ' + selected.symbol;
    $('pp-mode-usd').classList.toggle('btn-primary', mode === 'usd');
    $('pp-mode-units').classList.toggle('btn-primary', mode === 'units');
    $('pp-amount-label').textContent = mode === 'usd' ? 'Amount (USD)' : 'Amount (' + selected.symbol + ' units)';
    const blocked = priceLoading || livePrice === null;
    $('pp-buy').disabled = blocked;
    $('pp-sell').disabled = blocked;
    $('pp-slip-note').textContent = 'Market fills include ' + getSlippagePct()
      + '% simulated slippage (buys execute above the live price, sells below it). Change it in Settings.';
    if (priceError && !priceLoading) {
      $('pp-msg').textContent = 'Live price could not be loaded: ' + priceError
        + ' Buy and Sell are disabled until the price loads. Try Refresh price.';
      $('pp-msg').className = 'small error';
    }
    // Otherwise leave pp-msg alone: it may hold a trade confirmation from doTrade().
    updateEquiv();
  }

  function updateEquiv() {
    const raw = parseFloat($('pp-amount').value);
    if (!Number.isFinite(raw) || raw <= 0) { $('pp-equiv').textContent = ''; return; }
    if (livePrice === null) { $('pp-equiv').textContent = ''; return; }
    $('pp-equiv').textContent = mode === 'usd'
      ? fmt.usd(raw) + ' ≈ ' + fmt.num(raw / livePrice, 6) + ' ' + selected.symbol + ' at ' + fmt.price(livePrice)
      : fmt.num(raw, 6) + ' ' + selected.symbol + ' ≈ ' + fmt.usd(raw * livePrice) + ' at ' + fmt.price(livePrice);
  }

  function renderAll() {
    renderSummary();
    renderPositions();
    renderJournal();
    renderForm();
  }

  async function refreshSelectedPrice(force = false) {
    // Guard against a stale refresh: if the user selects another token while
    // this fetch is in flight, the old token's price must never be applied
    // to the new selection (that could enable a trade at the wrong price).
    const key = posKey(selected);
    const sel = selected;
    priceLoading = true;
    priceError = null;
    renderForm();
    let price;
    try {
      price = await fetchPrice(sel, force);
    } catch (e) {
      if (posKey(selected) !== key) return; // superseded by a newer selection
      livePrice = null;
      priceError = e.message || 'Unknown error loading price.';
      priceLoading = false;
      renderForm();
      return;
    }
    if (posKey(selected) !== key) return; // superseded by a newer selection
    livePrice = price;
    if ($('pp-msg').classList.contains('error')) setMsg('', false);
    priceLoading = false;
    renderForm();
  }

  async function refreshPositionPrices(force = false) {
    if (state.positions.length === 0) { renderSummary(); renderPositions(); return; }
    // Fetch live prices for every open position (serialized + cached by cg()).
    await Promise.all(state.positions.map(async (p) => {
      const { kind, ref } = parseKey(p.key);
      const sel = kind === 'token'
        ? { kind: 'token', address: ref, symbol: p.symbol, name: p.symbol }
        : { kind: 'coin', id: ref, symbol: p.symbol, name: p.symbol };
      try {
        priceCache.set(p.key, { price: await fetchPrice(sel, force) });
      } catch (e) {
        priceCache.set(p.key, { error: e.message || 'Price unavailable.' });
      }
    }));
    renderSummary();
    renderPositions();
  }

  function setMsg(text, isError) {
    $('pp-msg').textContent = text;
    $('pp-msg').className = 'small' + (isError ? ' error' : '');
  }

  function doTrade(side) {
    if (livePrice === null) {
      setMsg('No live price — Buy and Sell are disabled until the price loads.', true);
      return;
    }
    const raw = parseFloat($('pp-amount').value);
    if (!Number.isFinite(raw) || raw <= 0) {
      setMsg('Enter an amount greater than 0.', true);
      return;
    }
    // Market fill with simulated slippage: USD buys spend exactly `raw`
    // (fewer units for the money); unit buys/sells move `raw` units.
    const fill = side === 'BUY' && mode === 'usd'
      ? calcSpotFill({ side, price: livePrice, usd: raw, slippagePct: getSlippagePct() })
      : calcSpotFill({ side, price: livePrice, qty: mode === 'usd' ? raw / livePrice : raw, slippagePct: getSlippagePct() });
    if (fill.error) { setMsg(fill.error, true); return; }
    const { execPrice, qty } = fill;
    const key = posKey(selected);
    const pos = state.positions.find(p => p.key === key);
    // Realized P&L on a SELL, at the average cost held before this sell.
    // Recorded on the journal entry so the P&L calendar can group it by
    // close date. (BUY trades realise nothing.)
    let realizedPnl;

    if (side === 'BUY') {
      if (fill.total > state.cash + 1e-9) {
        setMsg('Insufficient cash: this trade costs ' + fmt.usd(fill.total) + ' but you have ' + fmt.bal(state.cash) + '.', true);
        return;
      }
      state.cash -= fill.total;
      if (pos) {
        pos.avgPrice = (pos.qty * pos.avgPrice + qty * execPrice) / (pos.qty + qty);
        pos.qty += qty;
      } else {
        state.positions.push({ key, symbol: selected.symbol, qty, avgPrice: execPrice });
      }
    } else {
      const held = pos ? pos.qty : 0;
      if (qty > held + 1e-9) {
        setMsg('You only hold ' + fmt.num(held, 6) + ' ' + selected.symbol + ' — cannot sell ' + fmt.num(qty, 6) + '.', true);
        return;
      }
      realizedPnl = qty * (execPrice - pos.avgPrice);
      state.cash += fill.total;
      pos.qty -= qty;
      if (pos.qty <= 1e-9) state.positions.splice(state.positions.indexOf(pos), 1);
    }

    state.trades.unshift({ ts: Date.now(), side, symbol: selected.symbol, qty, price: execPrice, slippageUsd: fill.slippageUsd,
      ...(realizedPnl !== undefined ? { realizedPnl } : {}) });
    save();
    notifyPaperChanged();
    priceCache.set(key, { price: livePrice });
    $('pp-amount').value = '';
    setMsg(side === 'BUY'
      ? 'Bought ' + fmt.num(qty, 6) + ' ' + selected.symbol + ' for ' + fmt.usd(fill.total) + ' at ' + fmt.price(execPrice) + ' (simulated slippage ' + fmt.usd(fill.slippageUsd) + ').'
      : 'Sold ' + fmt.num(qty, 6) + ' ' + selected.symbol + ' for ' + fmt.usd(fill.total) + ' at ' + fmt.price(execPrice) + ' (simulated slippage ' + fmt.usd(fill.slippageUsd) + ').', false);
    renderAll();
  }

  // ---- wiring ----
  $('pp-mode-usd').addEventListener('click', () => {
    if (mode !== 'usd' && livePrice !== null) {
      const raw = parseFloat($('pp-amount').value);
      if (Number.isFinite(raw) && raw > 0) $('pp-amount').value = String(raw * livePrice);
    }
    mode = 'usd';
    renderForm();
  });
  $('pp-mode-units').addEventListener('click', () => {
    if (mode !== 'units' && livePrice !== null) {
      const raw = parseFloat($('pp-amount').value);
      if (Number.isFinite(raw) && raw > 0) $('pp-amount').value = String(raw / livePrice);
    }
    mode = 'units';
    renderForm();
  });
  $('pp-amount').addEventListener('input', updateEquiv);
  $('pp-buy').addEventListener('click', () => doTrade('BUY'));
  $('pp-sell').addEventListener('click', () => doTrade('SELL'));
  $('pp-refresh').addEventListener('click', async () => {
    await refreshSelectedPrice(true);
    await refreshPositionPrices(true);
  });
  $('pp-reset').addEventListener('click', () => {
    if (!confirm('Reset paper trading? This restores $10,000 cash and clears all positions and trades.')) return;
    state = initialState();
    save();
    notifyPaperChanged();
    priceCache.clear();
    $('pp-amount').value = '';
    renderAll();
    refreshSelectedPrice(true);
  });

  document.addEventListener('tt:select', (e) => {
    selected = e.detail || selected;
    livePrice = null;
    priceError = null;
    renderForm();
    refreshSelectedPrice();
  });

  document.addEventListener('tt:paper-changed', () => {
    // Another panel (e.g. the Terminal trade ticket) changed the paper state.
    state = loadState();
    renderAll();
    refreshPositionPrices();
  });

  // ---- initial load ----
  save(); // persist the initial state on first visit so a refresh keeps it
  renderAll();
  refreshSelectedPrice();
  refreshPositionPrices();
}
