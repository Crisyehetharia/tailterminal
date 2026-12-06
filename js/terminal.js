// TailTerminal — Terminal view (Polyester-style layout pattern, own orange identity).
// Layout: markets rail (left) | token chart/detail (center) | trade ticket + pool
// activity (right) | positions / open orders / history (bottom strip).
// The layout PATTERN follows a standard trading terminal; no branding, colors,
// text or code from any other terminal is copied.
// Trade execution is paper-only, reusing the paper engine from paper.js.
// NOTE: AMM long-tail tokens have no central order book, and CoinGecko has no
// order-book endpoint for them — so the right rail shows live POOL ACTIVITY
// (buys/sells/volume) instead of a fabricated order book.
import { cg, fmt, el, esc, getSlippagePct } from './api.js';
import {
  loadPaperState, savePaperState, applyPaperTrade, paperPosKey,
  notifyPaperChanged, START_CASH, calcSpotFill,
} from './paper.js';
import { renderToken } from './token.js';
import { renderCalendar, renderPnlCalendar } from './calendar.js';

const ORDERS_KEY = 'tt_orders_v1';

function loadOrders() {
  try {
    const raw = localStorage.getItem(ORDERS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter(o => o && typeof o.id === 'string' && (o.side === 'BUY' || o.side === 'SELL')
      && typeof o.symbol === 'string' && Number.isFinite(o.qty) && Number.isFinite(o.limitPrice));
  } catch { return []; }
}
function saveOrders(arr) {
  try { localStorage.setItem(ORDERS_KEY, JSON.stringify(arr)); } catch {}
}
function notifyOrdersChanged() {
  document.dispatchEvent(new CustomEvent('tt:orders-changed'));
}

// Live price for a selected token (same sources as the Paper module).
async function fetchLivePrice(sel, force = false) {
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

export function renderTerminal(panel) {
  let selected = (window.TT && window.TT.selected)
    || { kind: 'coin', id: 'solana', symbol: 'SOL', name: 'Solana' };
  let livePrice = null;
  let priceError = null;
  let priceLoading = false;
  let side = 'BUY';
  let orderType = 'market'; // 'market' | 'limit'
  let amountMode = 'usd';   // 'usd' | 'units'
  let bottomTab = 'positions';
  const posPriceCache = new Map();

  const root = el(`
    <div class="terminal-grid">
      <aside class="rail card" id="tt-markets">
        <h2 style="margin-top:0">Markets</h2>
        <input id="tt-market-search" type="text" placeholder="Filter by symbol or name…" autocomplete="off">
        <div id="tt-market-list"><p class="muted">Loading markets…</p></div>
        <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a>.</p>
        <h3>Calendar</h3>
        <div id="tt-calendar"></div>
        <h3>Profit / Loss Calendar</h3>
        <div id="tt-pnl-calendar"></div>
      </aside>

      <section class="center-col" id="tt-center"></section>

      <aside class="rail card" id="tt-trade">
        <h2 style="margin-top:0">Trade Ticket</h2>
        <div class="kv"><span class="k">Token</span><span class="v" id="tt-ticket-token">—</span></div>
        <div class="kv"><span class="k">Live price</span><span class="v" id="tt-ticket-price">Loading…</span></div>
        <div class="kv"><span class="k">Available</span><span class="v" id="tt-ticket-avail">—</span></div>
        <div class="seg" style="margin-top:12px">
          <button class="btn seg-btn" id="tt-side-buy" type="button">Buy</button>
          <button class="btn seg-btn" id="tt-side-sell" type="button">Sell</button>
        </div>
        <div class="seg" style="margin-top:8px">
          <button class="btn seg-btn" id="tt-type-market" type="button">Market</button>
          <button class="btn seg-btn" id="tt-type-limit" type="button">Limit</button>
        </div>
        <label for="tt-limit-price">Limit price (USD)</label>
        <input id="tt-limit-price" type="number" min="0" step="any" inputmode="decimal" placeholder="e.g. 0.50">
        <div class="form-row" style="margin-top:10px">
          <button class="btn" id="tt-mode-usd" type="button">USD</button>
          <button class="btn" id="tt-mode-units" type="button">Units</button>
        </div>
        <label id="tt-amount-label" for="tt-amount">Amount (USD)</label>
        <input id="tt-amount" type="number" min="0" step="any" inputmode="decimal" placeholder="e.g. 100">
        <div class="pct-row">
          <button class="btn" data-pct="0.25" type="button">25%</button>
          <button class="btn" data-pct="0.5" type="button">50%</button>
          <button class="btn" data-pct="0.75" type="button">75%</button>
          <button class="btn" data-pct="1" type="button">MAX</button>
        </div>
        <p class="small muted" id="tt-equiv"></p>
        <div class="kv"><span class="k">Order size</span><span class="v" id="tt-size">—</span></div>
        <div class="kv"><span class="k">Estimated total</span><span class="v" id="tt-total">—</span></div>
        <button class="btn btn-primary" id="tt-place" type="button" style="width:100%;margin-top:12px">Place Market Buy</button>
        <p class="small" id="tt-msg" role="status"></p>
        <p class="small muted">Paper trading only — no real funds move. Limit orders rest locally and fill when the live price crosses your limit.</p>

        <h3>Pool activity</h3>
        <div id="tt-activity"><p class="muted">Loading pool activity…</p></div>
        <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a>. AMM pools have no central order book — activity above is live pool data, not a fabricated book. On-chain data provided by <a href="https://www.geckoterminal.com" target="_blank" rel="noopener">GeckoTerminal</a>.</p>
      </aside>

      <section class="terminal-bottom card" id="tt-bottom">
        <div class="seg" style="margin-bottom:12px">
          <button class="btn seg-btn" id="tt-btab-positions" type="button">Positions</button>
          <button class="btn seg-btn" id="tt-btab-orders" type="button">Open Orders</button>
          <button class="btn seg-btn" id="tt-btab-history" type="button">History</button>
          <button class="btn btn-ghost" id="tt-bottom-refresh" type="button">↻ Refresh</button>
        </div>
        <div id="tt-bottom-body"><p class="muted">Loading…</p></div>
        <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a>. Paper trading only.</p>
      </section>
    </div>
  `);
  panel.appendChild(root);

  const $ = (id) => root.querySelector('#' + id);
  const centerEl = $('tt-center');
  renderToken(centerEl); // center column reuses the Token module (chart + detail + risk)
  renderCalendar($('tt-calendar')); // month calendar (hackathon dates marked)
  renderPnlCalendar($('tt-pnl-calendar')); // daily realized P&L, split Profit / Loss views

  // ---------- markets rail ----------
  let markets = [];
  let pools = [];
  let marketsError = null;
  let poolsError = null;

  function renderMarketList() {
    const q = ($('tt-market-search').value || '').trim().toLowerCase();
    const box = $('tt-market-list');
    const filtered = markets.filter(m =>
      !q || (m.symbol || '').toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q));
    const poolRows = pools
      .filter(p => !q || (p.name || '').toLowerCase().includes(q))
      .slice(0, 8)
      .map(p => {
        const chg = Number(p.attrs?.price_change_percentage?.h24);
        return '<tr class="clickable" data-pool="' + esc(p.mint) + '" data-symbol="' + esc(p.symbol) + '" data-name="' + esc(p.name) + '">'
          + '<td><strong>' + esc(p.symbol) + '</strong> <span class="muted small">pool</span></td>'
          + '<td class="num">' + fmt.price(Number(p.attrs?.base_token_price_usd)) + '</td>'
          + '<td class="num ' + (chg > 0 ? 'up' : chg < 0 ? 'down' : '') + '">' + fmt.pct(chg) + '</td></tr>';
      }).join('');
    box.innerHTML = ''
      + (marketsError ? '<p class="error">' + esc(marketsError) + '</p>' : '')
      + '<table><thead><tr><th>Market</th><th class="num">Price</th><th class="num">24h</th></tr></thead><tbody>'
      + (filtered.length === 0 && !marketsError
        ? '<tr><td colspan="3" class="muted">No long-tail markets match.</td></tr>'
        : filtered.slice(0, 25).map(m => {
          const chg = Number(m.price_change_percentage_24h);
          return '<tr class="clickable" data-coin="' + esc(m.id) + '" data-symbol="' + esc(m.symbol) + '" data-name="' + esc(m.name) + '">'
            + '<td><strong>' + esc((m.symbol || '').toUpperCase()) + '</strong><br><span class="muted small">' + esc(m.name || '') + '</span></td>'
            + '<td class="num">' + fmt.price(Number(m.current_price)) + '</td>'
            + '<td class="num ' + (chg > 0 ? 'up' : chg < 0 ? 'down' : '') + '">' + fmt.pct(chg) + '</td></tr>';
        }).join(''))
      + '</tbody></table>'
      + (pools.length > 0 || poolsError ? '<h3>Trending pools</h3>' : '')
      + (poolsError ? '<p class="error">' + esc(poolsError) + '</p>' : '')
      + (pools.length > 0
        ? '<table><thead><tr><th>Pool</th><th class="num">Price</th><th class="num">24h</th></tr></thead><tbody>' + poolRows + '</tbody></table>'
        : '');
    box.querySelectorAll('tr[data-coin]').forEach(tr => {
      tr.addEventListener('click', () => {
        window.TT.select({ kind: 'coin', id: tr.dataset.coin, symbol: tr.dataset.symbol, name: tr.dataset.name });
      });
    });
    box.querySelectorAll('tr[data-pool]').forEach(tr => {
      tr.addEventListener('click', () => {
        window.TT.select({ kind: 'token', address: tr.dataset.pool, symbol: tr.dataset.symbol, name: tr.dataset.name });
      });
    });
  }

  async function loadMarkets() {
    try {
      const data = await cg('/coins/markets', {
        vs_currency: 'usd', category: 'solana-ecosystem',
        order: 'market_cap_desc', per_page: 100, page: 1,
      }, { ttl: 120000 });
      markets = (Array.isArray(data) ? data : []).filter(m => Number(m.market_cap) < 100_000_000);
      marketsError = null;
    } catch (e) {
      markets = [];
      marketsError = 'Markets could not be loaded: ' + (e.message || 'unknown error');
    }
    renderMarketList();
    try {
      const data = await cg('/onchain/networks/solana/trending_pools', {}, { ttl: 120000 });
      const list = Array.isArray(data?.data) ? data.data : [];
      pools = list.slice(0, 10).map(p => {
        const baseId = p?.relationships?.base_token?.data?.id || '';
        return {
          mint: baseId.replace(/^solana_/, ''),
          symbol: p?.attributes?.name ? String(p.attributes.name).split('/')[0].trim() : 'POOL',
          name: p?.attributes?.name || 'Pool',
          attrs: p?.attributes || {},
        };
      }).filter(p => p.mint);
      poolsError = null;
    } catch (e) {
      pools = [];
      poolsError = 'Trending pools need a CoinGecko API key (set one in Settings): ' + (e.message || 'unknown error');
    }
    renderMarketList();
  }
  $('tt-market-search').addEventListener('input', renderMarketList);

  // ---------- trade ticket ----------
  function ticketPrice() {
    return orderType === 'limit' ? parseFloat($('tt-limit-price').value) : livePrice;
  }
  function heldQty() {
    const s = loadPaperState();
    const p = s.positions.find(p => p.key === paperPosKey(selected));
    return p ? p.qty : 0;
  }
  function renderTicket() {
    $('tt-ticket-token').textContent = selected.symbol + ' — ' + selected.name
      + (selected.kind === 'token' ? ' (on-chain token)' : '');
    $('tt-ticket-price').textContent = priceLoading
      ? 'Loading live price…'
      : livePrice !== null ? fmt.price(livePrice) : 'Price unavailable';
    const s = loadPaperState();
    $('tt-ticket-avail').textContent = side === 'BUY'
      ? fmt.bal(s.cash) + ' cash'
      : fmt.num(heldQty(), 6) + ' ' + selected.symbol;
    $('tt-side-buy').classList.toggle('btn-primary', side === 'BUY');
    $('tt-side-sell').classList.toggle('btn-primary', side === 'SELL');
    $('tt-type-market').classList.toggle('btn-primary', orderType === 'market');
    $('tt-type-limit').classList.toggle('btn-primary', orderType === 'limit');
    $('tt-mode-usd').classList.toggle('btn-primary', amountMode === 'usd');
    $('tt-mode-units').classList.toggle('btn-primary', amountMode === 'units');
    $('tt-limit-price').disabled = orderType !== 'limit';
    $('tt-amount-label').textContent = amountMode === 'usd' ? 'Amount (USD)' : 'Amount (' + selected.symbol + ' units)';
    const blocked = priceLoading || (orderType === 'market' && livePrice === null);
    $('tt-place').disabled = blocked;
    $('tt-place').textContent = 'Place ' + (orderType === 'market' ? 'Market' : 'Limit') + ' ' + (side === 'BUY' ? 'Buy' : 'Sell');
    if (priceError && !priceLoading && orderType === 'market') {
      setTicketMsg('Live price could not be loaded: ' + priceError, true);
    }
    updateEquiv();
  }
  function updateEquiv() {
    const raw = parseFloat($('tt-amount').value);
    const px = ticketPrice();
    if (!Number.isFinite(raw) || raw <= 0) { $('tt-equiv').textContent = ''; $('tt-total').textContent = '—'; $('tt-size').textContent = '—'; return; }
    if (!Number.isFinite(px) || px <= 0) { $('tt-equiv').textContent = ''; $('tt-total').textContent = '—'; $('tt-size').textContent = '—'; return; }
    const qty0 = amountMode === 'usd' ? raw / px : raw;
    let qty = qty0;
    let total = qty * px;
    let execNote = '';
    if (orderType === 'market') {
      // Market estimate includes simulated slippage (exec price shifted
      // against you); limit estimates stay at the limit price, no slippage.
      const fill = side === 'BUY' && amountMode === 'usd'
        ? calcSpotFill({ side, price: px, usd: raw, slippagePct: getSlippagePct() })
        : calcSpotFill({ side, price: px, qty: qty0, slippagePct: getSlippagePct() });
      if (fill.error) { $('tt-equiv').textContent = ''; $('tt-total').textContent = '—'; $('tt-size').textContent = '—'; return; }
      qty = fill.qty;
      total = fill.total;
      execNote = ' (exec ' + fmt.price(fill.execPrice) + ', incl. ' + getSlippagePct() + '% simulated slippage)';
    }
    $('tt-equiv').textContent = amountMode === 'usd'
      ? fmt.usd(raw) + ' ≈ ' + fmt.num(qty, 6) + ' ' + selected.symbol + ' at ' + fmt.price(px) + execNote
      : fmt.num(raw, 6) + ' ' + selected.symbol + ' ≈ ' + fmt.usd(total) + ' at ' + fmt.price(px) + execNote;
    $('tt-size').textContent = fmt.num(qty, 6) + ' ' + selected.symbol;
    $('tt-total').textContent = fmt.usd(total);
  }
  // Fill the amount with a percentage of what is available:
  // cash for BUY, held quantity for SELL (converted to the amount mode).
  function pctAmount(pct) {
    const px = ticketPrice();
    if (!Number.isFinite(px) || px <= 0) { setTicketMsg('No price yet — wait for the live price to load.', true); return; }
    const st = loadPaperState();
    const usdValue = side === 'BUY' ? st.cash : heldQty() * px;
    if (!(usdValue > 0)) { setTicketMsg(side === 'BUY' ? 'No cash available for this order.' : 'No ' + selected.symbol + ' held to sell.', true); return; }
    const usdAmount = usdValue * pct;
    $('tt-amount').value = amountMode === 'usd'
      ? String(Number(usdAmount.toFixed(2)))
      : String(Number((usdAmount / px).toFixed(6)));
    updateEquiv();
  }
  function setTicketMsg(text, isError) {
    $('tt-msg').textContent = text;
    $('tt-msg').className = 'small' + (isError ? ' error' : '');
  }

  async function refreshTicketPrice(force = false) {
    const key = paperPosKey(selected);
    const sel = selected;
    priceLoading = true;
    priceError = null;
    renderTicket();
    let price;
    try {
      price = await fetchLivePrice(sel, force);
    } catch (e) {
      if (paperPosKey(selected) !== key) return;
      livePrice = null;
      priceError = e.message || 'Unknown error loading price.';
      priceLoading = false;
      renderTicket();
      return;
    }
    if (paperPosKey(selected) !== key) return;
    livePrice = price;
    priceLoading = false;
    renderTicket();
    checkFills(price, sel);
  }

  function checkFills(price, sel) {
    const key = paperPosKey(sel);
    const orders = loadOrders();
    let changed = false;
    for (const o of orders) {
      if (o.status !== 'open' || o.key !== key) continue;
      const hit = (o.side === 'BUY' && price <= o.limitPrice) || (o.side === 'SELL' && price >= o.limitPrice);
      if (!hit) continue;
      const st = loadPaperState();
      const res = applyPaperTrade(st, { side: o.side, key: o.key, symbol: o.symbol, qty: o.qty, price: o.limitPrice });
      if (res.ok) {
        savePaperState(st);
        o.status = 'filled';
        o.filledPrice = o.limitPrice;
        o.filledTs = Date.now();
        changed = true;
      } else {
        o.error = res.error;
        changed = true;
      }
    }
    if (changed) {
      saveOrders(orders);
      notifyPaperChanged();
      notifyOrdersChanged();
      renderBottom();
    }
  }

  function placeOrder() {
    const px = ticketPrice();
    if (!Number.isFinite(px) || px <= 0) {
      setTicketMsg(orderType === 'limit' ? 'Enter a limit price greater than 0.' : 'No live price — wait for the price to load.', true);
      return;
    }
    const raw = parseFloat($('tt-amount').value);
    if (!Number.isFinite(raw) || raw <= 0) {
      setTicketMsg('Enter an amount greater than 0.', true);
      return;
    }
    const qty = amountMode === 'usd' ? raw / px : raw;
    const key = paperPosKey(selected);
    if (orderType === 'market') {
      // Market fill with simulated slippage: USD buys spend exactly `raw`
      // (fewer units); the journal entry records the exec price + cost.
      const fill = side === 'BUY' && amountMode === 'usd'
        ? calcSpotFill({ side, price: px, usd: raw, slippagePct: getSlippagePct() })
        : calcSpotFill({ side, price: px, qty, slippagePct: getSlippagePct() });
      if (fill.error) { setTicketMsg(fill.error, true); return; }
      const fillQty = fill.qty;
      const st = loadPaperState();
      const res = applyPaperTrade(st, { side, key, symbol: selected.symbol, qty: fillQty, price: fill.execPrice });
      if (!res.ok) { setTicketMsg(res.error, true); return; }
      if (st.trades[0]) st.trades[0].slippageUsd = fill.slippageUsd;
      savePaperState(st);
      notifyPaperChanged();
      $('tt-amount').value = '';
      setTicketMsg((side === 'BUY' ? 'Bought ' : 'Sold ') + fmt.num(fillQty, 6) + ' ' + selected.symbol
        + ' for ' + fmt.usd(fill.total) + ' at ' + fmt.price(fill.execPrice) + ' (paper; simulated slippage ' + fmt.usd(fill.slippageUsd) + ').', false);
      renderTicket();
      renderBottom();
      return;
    }
    // Limit: rest locally, fill when the live price crosses.
    const orders = loadOrders();
    orders.unshift({
      id: 'ord_' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
      ts: Date.now(), side, key, symbol: selected.symbol, qty, limitPrice: px, status: 'open',
    });
    saveOrders(orders);
    notifyOrdersChanged();
    $('tt-amount').value = '';
    setTicketMsg('Limit ' + (side === 'BUY' ? 'buy' : 'sell') + ' placed: ' + fmt.num(qty, 6) + ' ' + selected.symbol
      + ' @ ' + fmt.price(px) + '. It fills when the live price crosses your limit (paper).', false);
    renderTicket();
    renderBottom();
  }

  $('tt-side-buy').addEventListener('click', () => { side = 'BUY'; renderTicket(); });
  $('tt-side-sell').addEventListener('click', () => { side = 'SELL'; renderTicket(); });
  $('tt-type-market').addEventListener('click', () => { orderType = 'market'; renderTicket(); });
  $('tt-type-limit').addEventListener('click', () => { orderType = 'limit'; renderTicket(); });
  $('tt-mode-usd').addEventListener('click', () => {
    if (amountMode !== 'usd' && livePrice !== null) {
      const raw = parseFloat($('tt-amount').value);
      if (Number.isFinite(raw) && raw > 0) $('tt-amount').value = String(raw * ticketPrice());
    }
    amountMode = 'usd'; renderTicket();
  });
  $('tt-mode-units').addEventListener('click', () => {
    if (amountMode !== 'units' && livePrice !== null) {
      const raw = parseFloat($('tt-amount').value);
      if (Number.isFinite(raw) && raw > 0) $('tt-amount').value = String(raw / ticketPrice());
    }
    amountMode = 'units'; renderTicket();
  });
  $('tt-amount').addEventListener('input', updateEquiv);
  $('tt-limit-price').addEventListener('input', updateEquiv);
  root.querySelectorAll('[data-pct]').forEach(b => {
    b.addEventListener('click', () => pctAmount(Number(b.dataset.pct)));
  });
  $('tt-place').addEventListener('click', placeOrder);

  // ---------- pool activity ----------
  async function loadActivity() {
    const box = $('tt-activity');
    box.innerHTML = '<p class="muted">Loading pool activity…</p>';
    try {
      if (selected.kind === 'token') {
        const data = await cg('/onchain/networks/solana/tokens/' + selected.address + '/pools', { page: 1 }, { ttl: 120000 });
        const pool = Array.isArray(data?.data) ? data.data[0] : null;
        if (!pool) { box.innerHTML = '<p class="muted">No pool found for this token.</p>'; return; }
        const a = pool.attributes || {};
        const tx = a.transactions?.h24 || {};
        box.innerHTML = '<div class="kv"><span class="k">Pool</span><span class="v">' + esc(a.name || '—') + '</span></div>'
          + '<div class="kv"><span class="k">Price</span><span class="v">' + fmt.price(Number(a.base_token_price_usd)) + '</span></div>'
          + '<div class="kv"><span class="k">Volume 24h</span><span class="v">' + fmt.usd(Number(a.volume_usd?.h24)) + '</span></div>'
          + '<div class="kv"><span class="k">Buys / sells 24h</span><span class="v">' + fmt.num(Number(tx.buys), 0) + ' / ' + fmt.num(Number(tx.sells), 0) + '</span></div>'
          + '<div class="kv"><span class="k">Liquidity</span><span class="v">' + fmt.usd(Number(a.reserve_in_usd)) + '</span></div>'
          + '<div class="kv"><span class="k">Pool created</span><span class="v">' + (a.pool_created_at ? fmt.timeAgo(new Date(a.pool_created_at).getTime()) : '—') + '</span></div>';
      } else {
        const data = await cg('/coins/' + selected.id, {}, { ttl: 120000 });
        const md = data?.market_data || {};
        box.innerHTML = '<div class="kv"><span class="k">Price</span><span class="v">' + fmt.price(Number(md.current_price?.usd)) + '</span></div>'
          + '<div class="kv"><span class="k">Market cap</span><span class="v">' + fmt.usd(Number(md.market_cap?.usd)) + '</span></div>'
          + '<div class="kv"><span class="k">Volume 24h</span><span class="v">' + fmt.usd(Number(md.total_volume?.usd)) + '</span></div>'
          + '<div class="kv"><span class="k">Change 24h / 7d</span><span class="v">' + fmt.pct(Number(md.price_change_percentage_24h)) + ' / ' + fmt.pct(Number(md.price_change_percentage_7d)) + '</span></div>';
      }
    } catch (e) {
      box.innerHTML = '<p class="error">Pool activity could not be loaded: ' + esc(e.message || 'unknown error') + '</p>';
    }
  }

  // ---------- bottom strip ----------
  function setBottomTab(name) {
    bottomTab = name;
    $('tt-btab-positions').classList.toggle('btn-primary', name === 'positions');
    $('tt-btab-orders').classList.toggle('btn-primary', name === 'orders');
    $('tt-btab-history').classList.toggle('btn-primary', name === 'history');
    renderBottom();
  }
  $('tt-btab-positions').addEventListener('click', () => setBottomTab('positions'));
  $('tt-btab-orders').addEventListener('click', () => setBottomTab('orders'));
  $('tt-btab-history').addEventListener('click', () => setBottomTab('history'));
  $('tt-bottom-refresh').addEventListener('click', async () => {
    await refreshTicketPrice(true);
    renderBottom(true);
  });

  async function fetchPosPrice(p) {
    const { kind, ref } = (() => {
      const i = String(p.key).indexOf(':');
      return { kind: p.key.slice(0, i), ref: p.key.slice(i + 1) };
    })();
    const sel = kind === 'token'
      ? { kind: 'token', address: ref, symbol: p.symbol, name: p.symbol }
      : { kind: 'coin', id: ref, symbol: p.symbol, name: p.symbol };
    try {
      const price = await fetchLivePrice(sel);
      posPriceCache.set(p.key, { price });
    } catch (e) {
      posPriceCache.set(p.key, { error: e.message });
    }
  }

  async function renderBottom(force = false) {
    const body = $('tt-bottom-body');
    if (bottomTab === 'orders') {
      const orders = loadOrders();
      const open = orders.filter(o => o.status === 'open');
      const done = orders.filter(o => o.status !== 'open').slice(0, 10);
      const row = (o) => '<tr><td>' + esc(new Date(o.ts).toLocaleString('en-US')) + '</td>'
        + '<td>' + (o.side === 'BUY' ? '<span class="badge buy">BUY</span>' : '<span class="badge" style="color:var(--danger);border-color:var(--danger)">SELL</span>') + '</td>'
        + '<td><strong>' + esc(o.symbol) + '</strong></td>'
        + '<td class="num">' + fmt.num(o.qty, 6) + '</td>'
        + '<td class="num">' + fmt.price(o.limitPrice) + '</td>'
        + '<td>' + esc(o.status) + (o.error ? ' — <span class="down">' + esc(o.error) + '</span>' : '') + '</td>'
        + '<td>' + (o.status === 'open' ? '<button class="btn btn-danger" data-cancel="' + esc(o.id) + '">Cancel</button>' : '') + '</td></tr>';
      body.innerHTML = '<h3 style="margin-top:0">Open Orders (' + open.length + ')</h3>'
        + (open.length === 0
          ? '<p class="muted">No open limit orders. Place a limit order from the Trade Ticket — it fills when the live price crosses your limit.</p>'
          : '<table><thead><tr><th>Placed</th><th>Side</th><th>Symbol</th><th class="num">Qty</th><th class="num">Limit</th><th>Status</th><th></th></tr></thead><tbody>'
            + open.map(row).join('') + '</tbody></table>')
        + (done.length > 0 ? '<h3>Recently closed</h3><table><thead><tr><th>Placed</th><th>Side</th><th>Symbol</th><th class="num">Qty</th><th class="num">Limit</th><th>Status</th><th></th></tr></thead><tbody>'
            + done.map(row).join('') + '</tbody></table>' : '');
      body.querySelectorAll('[data-cancel]').forEach(b => {
        b.addEventListener('click', () => {
          const arr = loadOrders();
          const o = arr.find(x => x.id === b.dataset.cancel);
          if (o) { o.status = 'cancelled'; saveOrders(arr); notifyOrdersChanged(); renderBottom(); }
        });
      });
      return;
    }
    const st = loadPaperState();
    if (bottomTab === 'history') {
      body.innerHTML = '<h3 style="margin-top:0">History</h3>'
        + (st.trades.length === 0
          ? '<p class="muted">No trades yet. Your first paper trade will appear here.</p>'
          : '<table><thead><tr><th>Time</th><th>Side</th><th>Symbol</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Total</th></tr></thead><tbody>'
            + st.trades.map(t => '<tr><td>' + esc(new Date(t.ts).toLocaleString('en-US')) + '</td>'
              + '<td>' + (t.side === 'BUY' ? '<span class="badge buy">BUY</span>' : '<span class="badge" style="color:var(--danger);border-color:var(--danger)">SELL</span>') + '</td>'
              + '<td><strong>' + esc(t.symbol) + '</strong></td>'
              + '<td class="num">' + fmt.num(t.qty, 6) + '</td>'
              + '<td class="num">' + fmt.price(t.price) + '</td>'
              + '<td class="num">' + fmt.usd(t.qty * t.price) + '</td></tr>').join('')
            + '</tbody></table>');
      return;
    }
    // positions
    body.innerHTML = '<h3 style="margin-top:0">Positions &amp; Balances</h3><p class="muted">Loading live prices…</p>';
    if (st.positions.length === 0) {
      body.innerHTML = '<h3 style="margin-top:0">Positions &amp; Balances</h3>'
        + '<div class="kv"><span class="k">Cash</span><span class="v">' + fmt.bal(st.cash) + '</span></div>'
        + '<div class="kv"><span class="k">Total portfolio</span><span class="v">' + fmt.bal(st.cash) + '</span></div>'
        + '<p class="muted">No open positions yet — place your first paper trade from the Trade Ticket.</p>';
      return;
    }
    await Promise.all(st.positions.map(p => fetchPosPrice(p)));
    let posValue = 0;
    let unknown = 0;
    for (const p of st.positions) {
      const c = posPriceCache.get(p.key);
      if (c && Number.isFinite(c.price)) posValue += p.qty * c.price; else unknown += 1;
    }
    const total = st.cash + posValue;
    const pnl = total - START_CASH;
    const rows = st.positions.map(p => {
      const c = posPriceCache.get(p.key);
      const live = c && Number.isFinite(c.price) ? c.price : null;
      const value = live !== null ? p.qty * live : null;
      const pp = live !== null ? (live - p.avgPrice) * p.qty : null;
      return '<tr><td><strong>' + esc(p.symbol) + '</strong></td>'
        + '<td class="num">' + fmt.num(p.qty, 6) + '</td>'
        + '<td class="num">' + fmt.price(p.avgPrice) + '</td>'
        + '<td class="num">' + (live !== null ? fmt.price(live) : '<span class="muted">unavailable</span>') + '</td>'
        + '<td class="num">' + (value !== null ? fmt.usd(value) : '—') + '</td>'
        + '<td class="num ' + (pp === null ? '' : pp > 0 ? 'up' : pp < 0 ? 'down' : '') + '">' + (pp !== null ? (pp >= 0 ? '+' : '') + fmt.usd(pp) : '—') + '</td></tr>';
    }).join('');
    body.innerHTML = '<h3 style="margin-top:0">Positions &amp; Balances</h3>'
      + '<div class="kv"><span class="k">Cash</span><span class="v">' + fmt.bal(st.cash) + '</span></div>'
      + '<div class="kv"><span class="k">Positions value (live)</span><span class="v">' + fmt.bal(posValue) + '</span></div>'
      + '<div class="kv"><span class="k">Total portfolio</span><span class="v">' + fmt.bal(total) + '</span></div>'
      + '<div class="kv"><span class="k">Total P&amp;L vs $10,000 start</span><span class="v ' + (pnl > 0 ? 'up' : pnl < 0 ? 'down' : '') + '">' + (pnl >= 0 ? '+' : '') + fmt.bal(pnl) + '</span></div>'
      + (unknown > 0 ? '<p class="small muted">Live price unavailable for ' + unknown + ' position(s); value excluded above.</p>' : '')
      + '<table><thead><tr><th>Symbol</th><th class="num">Qty</th><th class="num">Avg price</th><th class="num">Live price</th><th class="num">Value</th><th class="num">Unrealized P&amp;L</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  document.addEventListener('tt:paper-changed', () => { renderTicket(); renderBottom(); });
  document.addEventListener('tt:orders-changed', () => { if (bottomTab === 'orders') renderBottom(); });
  document.addEventListener('tt:select', (e) => {
    selected = e.detail || selected;
    livePrice = null;
    priceError = null;
    renderTicket();
    refreshTicketPrice();
    loadActivity();
  });

  // ---- initial load ----
  renderTicket();
  loadMarkets();
  refreshTicketPrice();
  loadActivity();
  setBottomTab('positions');
}
