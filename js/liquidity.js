// TailTerminal — Liquidity (paper Provide LP) module.
// SIMULATION ONLY. Constant-product AMM math (x*y=k), no on-chain calls,
// no real liquidity provision, no real funds. Positions live in localStorage
// only, and deposits draw from the shared paper wallet (tt_futures_wallet_v1,
// same balance the header Deposit/Withdraw panel and the Futures tab use).
//
// Math (50/50 split by value at the current price ratio):
//   Deposit value V (USD):  qtyA = (V/2) / priceA ; qtyB = (V/2) / priceB
//   LP tokens received: sqrt(qtyA * qtyB) — the standard constant-product
//     mint amount (simulated LP units, not a real token).
//   At current prices the pool rebalances to the 50/50 ratio:
//     k = qtyA * qtyB ; r = priceA / priceB
//     qtyA' = sqrt(k / r) ; qtyB' = sqrt(k * r)
//     valueNow = qtyA' * priceA + qtyB' * priceB = 2 * sqrt(k * priceA * priceB)
//     hodlValue = qtyA * priceA + qtyB * priceB
//     impermanent loss = valueNow - hodlValue (<= 0 when prices move apart).
//   Pool share = V / (TVL + V) — only when the pool's TVL is known.
//   Est. fee / day = volume24h * feeTier * share — only when volume AND the
//     fee tier are known; otherwise "unavailable", never invented.
//
// Pool stats (TVL, volume 24h, fee tier) come from CoinGecko's onchain
// trending pools (GeckoTerminal data), matched by pool name. That endpoint
// answers 401 to browser-origin requests without an API key (verified
// 3 Dec 2026), so keyless mode shows "—" for the stats — honestly, with a
// pointer at Settings — while pair prices still load from /simple/price.
//
// Price loading resilience (added after the live check 3 Dec 2026 found the
// tab stuck on "Loading live prices…" keyless): all CoinGecko requests share
// one global queue in api.js (12 s interval keyless, 65 s wait on each 429),
// so a fresh tab's /simple/price call can sit queued for minutes behind
// earlier tabs' requests and rate-limit retries while the shared IP is
// throttled. To survive that, this module (a) reuses a recent price snapshot
// from localStorage (tt_lp_prices_v1, < 10 min old, clearly labelled with its
// timestamp) so the form works at once on repeat visits, (b) retries a failed
// price load up to 3 times with visible attempt status, and (c) ends in an
// honest failed state with a Retry button instead of an eternal spinner.
// No price is ever invented: without live or snapshot prices the form stays
// locked and says so.

import { cg, fmt, esc, ATTRIB_HTML, GECKO_TERMINAL_HTML } from './api.js';
import { loadWallet, saveWallet, applyPaperWithdraw, applyPaperDeposit } from './futures.js';

// Popular Solana pairs. Prices come from CoinGecko /simple/price.
export const LP_PAIRS = [
  { pair: 'SOL/USDC', a: { symbol: 'SOL', id: 'solana' }, b: { symbol: 'USDC', id: 'usd-coin' } },
  { pair: 'SOL/USDT', a: { symbol: 'SOL', id: 'solana' }, b: { symbol: 'USDT', id: 'tether' } },
  { pair: 'JUP/USDC', a: { symbol: 'JUP', id: 'jupiter' }, b: { symbol: 'USDC', id: 'usd-coin' } },
  { pair: 'RAY/USDC', a: { symbol: 'RAY', id: 'raydium' }, b: { symbol: 'USDC', id: 'usd-coin' } },
  { pair: 'BONK/USDC', a: { symbol: 'BONK', id: 'bonk' }, b: { symbol: 'USDC', id: 'usd-coin' } },
];

export const LP_KEY = 'tt_lp_positions_v1'; // open LP positions (simulated)

// Recent pair prices, kept so the tab stays usable while a fresh live load
// is still queued behind CoinGecko's keyless rate limit. A snapshot is only
// trusted when it is < PRICES_MAX_AGE_MS old and holds a positive price for
// every pair token; anything else is ignored (never a guessed price).
export const PRICES_KEY = 'tt_lp_prices_v1';
export const PRICES_MAX_AGE_MS = 10 * 60 * 1000;

export function loadPriceSnapshot() {
  try {
    const s = JSON.parse(localStorage.getItem(PRICES_KEY) || 'null');
    if (!s || typeof s.at !== 'number' || !s.prices || typeof s.prices !== 'object') return null;
    if (Date.now() - s.at > PRICES_MAX_AGE_MS) return null;
    const ids = new Set(LP_PAIRS.flatMap((p) => [p.a.id, p.b.id]));
    const out = {};
    for (const id of ids) {
      const v = s.prices[id];
      if (typeof v !== 'number' || !(v > 0)) return null;
      out[id] = v;
    }
    return { at: s.at, prices: out };
  } catch {
    return null;
  }
}

export function savePriceSnapshot(prices) {
  try {
    localStorage.setItem(PRICES_KEY, JSON.stringify({ at: Date.now(), prices }));
  } catch {
    // Storage unavailable — the tab still works, it just won't cache prices.
  }
}

// ---------- pure math (exported for testing) ----------

// Split a USD deposit 50/50 by value at the current prices.
// Returns { qtyA, qtyB, lpTokens, valueA, valueB } (nulls on bad input).
export function calcProvide({ priceA, priceB, usdValue }) {
  const out = { qtyA: null, qtyB: null, lpTokens: null, valueA: null, valueB: null };
  if (!(priceA > 0) || !(priceB > 0) || !(usdValue > 0)) return out;
  out.valueA = usdValue / 2;
  out.valueB = usdValue / 2;
  out.qtyA = out.valueA / priceA;
  out.qtyB = out.valueB / priceB;
  out.lpTokens = Math.sqrt(out.qtyA * out.qtyB);
  return out;
}

// Current value of an LP position at live prices, with the constant-product
// rebalance applied, versus simply holding the deposited tokens.
// Returns { qtyANow, qtyBNow, valueNow, hodlValue, il, ilPct } (nulls on bad input).
export function calcPositionValue({ qtyA, qtyB, priceA, priceB }) {
  const out = { qtyANow: null, qtyBNow: null, valueNow: null, hodlValue: null, il: null, ilPct: null };
  if (!(qtyA > 0) || !(qtyB > 0) || !(priceA > 0) || !(priceB > 0)) return out;
  const k = qtyA * qtyB;
  const r = priceA / priceB;
  out.qtyANow = Math.sqrt(k / r);
  out.qtyBNow = Math.sqrt(k * r);
  out.valueNow = out.qtyANow * priceA + out.qtyBNow * priceB;
  out.hodlValue = qtyA * priceA + qtyB * priceB;
  out.il = out.valueNow - out.hodlValue;
  out.ilPct = out.hodlValue > 0 ? (out.il / out.hodlValue) * 100 : null;
  return out;
}

// Share of the pool as a fraction (0..1). Null when the pool TVL is unknown.
export function calcShare({ usdValue, tvl }) {
  if (!(usdValue > 0) || !(tvl > 0)) return null;
  return usdValue / (tvl + usdValue);
}

// Estimated fee earnings per day (USD). Null when volume, fee tier or share
// is unknown — the estimate is shown as "unavailable", never guessed.
export function calcFeePerDay({ volume24h, feeTier, share }) {
  if (volume24h == null || feeTier == null || share == null) return null;
  if (!(volume24h >= 0) || !(feeTier >= 0) || !(share > 0)) return null;
  return volume24h * feeTier * share;
}

// ---------- storage ----------

export function loadLpPositions() {
  try {
    const arr = JSON.parse(localStorage.getItem(LP_KEY) || '[]');
    if (!Array.isArray(arr)) return [];
    return arr.filter((p) => p && typeof p.id === 'string' && typeof p.pair === 'string'
      && Number.isFinite(p.qtyA) && p.qtyA > 0 && Number.isFinite(p.qtyB) && p.qtyB > 0
      && Number.isFinite(p.priceA) && p.priceA > 0 && Number.isFinite(p.priceB) && p.priceB > 0
      && Number.isFinite(p.lpTokens) && p.lpTokens > 0 && Number.isFinite(p.usdValue) && p.usdValue > 0);
  } catch {
    return [];
  }
}

export function saveLpPositions(list) {
  localStorage.setItem(LP_KEY, JSON.stringify(list));
}

// ---------- pool stats (onchain trending pools) ----------

// pool_fee_percentage is a percent string, e.g. "0.05" = 0.05%.
// Fallback: fee suffix in the pool name, e.g. "SOL / USDC 0.25%".
// Returns the fee tier as a decimal (0.0005 for 0.05%), or null.
function parseFeeTier(a) {
  const v = parseFloat(a?.pool_fee_percentage);
  if (Number.isFinite(v) && v >= 0) return v / 100;
  const m = String(a?.name || '').match(/(\d+(?:\.\d+)?)\s*%\s*$/);
  if (m) {
    const f = parseFloat(m[1]);
    if (Number.isFinite(f) && f >= 0) return f / 100;
  }
  return null;
}

function normPoolName(s) {
  return String(s || '').replace(/\s/g, '').toUpperCase();
}

// Pool names sometimes carry a fee suffix ("SOL / USDC 0.25%") — strip it
// before matching, so the same pool matches with or without the suffix.
function stripFeeSuffix(s) {
  return String(s || '').replace(/\s*\d+(?:\.\d+)?\s*%\s*$/, '');
}

// Find a trending pool matching the pair (either token order is the same pool).
// Returns { poolName, tvl, volume24h, feeTier } (null fields when unknown),
// or null when no trending pool matches the pair.
export function matchPoolStats(pools, pair) {
  const [x, y] = pair.split('/');
  const want = new Set([normPoolName(pair), normPoolName(y + '/' + x)]);
  for (const p of pools || []) {
    const a = p?.attributes || {};
    const names = [a.pool_name, stripFeeSuffix(a.name)].map(normPoolName);
    if (!names.some((n) => n && want.has(n))) continue;
    const tvl = parseFloat(a.reserve_in_usd);
    const volume24h = parseFloat(a.volume_usd?.h24);
    return {
      poolName: a.pool_name || a.name || pair,
      tvl: Number.isFinite(tvl) && tvl > 0 ? tvl : null,
      volume24h: Number.isFinite(volume24h) && volume24h >= 0 ? volume24h : null,
      feeTier: parseFeeTier(a),
    };
  }
  return null;
}

// ---------- formatting ----------

function fmtQty(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  if (Math.abs(n) >= 1) return Number(n).toLocaleString('en-US', { maximumFractionDigits: 4 });
  if (Math.abs(n) >= 0.0001) return Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 });
  return Number(n).toExponential(2);
}

function toInputNum(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '';
  return String(parseFloat(Number(n).toPrecision(10)));
}

// ---------- UI ----------

export function renderLiquidity(panel) {
  panel.innerHTML = `
    <h1>Liquidity — Provide LP</h1>
    <p class="lead">Simulate providing liquidity to a Solana AMM pool (constant-product, x·y=k). Your deposit is split 50/50 by value between the two tokens at the current price ratio.</p>
    <div class="notice"><strong>Simulated — virtual funds only, no real money moves.</strong> No on-chain transaction, no real liquidity is provided, nothing is signed. Positions are simulations stored in your browser only.</div>
    <p style="margin-top:12px">Paper balance (shared with Futures + header): <b id="lp-balance">—</b></p>

    <section class="card">
      <h2 style="margin-top:0">Pools — popular Solana pairs <button class="btn btn-ghost" id="lp-refresh" type="button">Refresh</button></h2>
      <div id="lp-pairs"><p class="muted">Loading live prices…</p></div>
      <p class="hint" id="lp-pools-note"></p>
      <p class="hint">Click a row to select that pool. TVL, volume and fee tier come from the pool's on-chain data; when the pool is not in the trending list (or no API key is set) they show "—".</p>
    </section>

    <section class="card">
      <h2 style="margin-top:0">Provide liquidity — <span id="lp-sel-pair">SOL/USDC</span></h2>
      <div class="form-row">
        <div>
          <label for="lp-usd">Deposit value (USD)</label>
          <input id="lp-usd" type="number" min="0" step="any" inputmode="decimal" value="100">
        </div>
        <div>
          <label for="lp-qtya">Token A amount (<span id="lp-qtya-sym">SOL</span>)</label>
          <input id="lp-qtya" type="number" min="0" step="any" inputmode="decimal" placeholder="e.g. 0.77">
        </div>
      </div>
      <p class="hint">The deposit is split 50/50 by value — token B is calculated automatically from the current price ratio.</p>
      <div id="lp-preview"><p class="muted">Loading live prices…</p></div>
      <p class="hint" id="lp-msg" role="status"></p>
      <button class="btn btn-primary" id="lp-provide" type="button">Provide liquidity (Simulated)</button>
      <p class="hint">Impermanent loss: if the two token prices move apart, an LP position can end up worth less than simply holding both tokens. The simulation rebalances with constant-product math (x·y=k) — each position below shows the live HODL comparison.</p>
    </section>

    <section class="card">
      <h2 style="margin-top:0">My LP positions</h2>
      <div id="lp-positions"><p class="muted">No LP positions yet — provide liquidity above to open one.</p></div>
      <p class="hint" id="lp-pos-msg" role="status"></p>
    </section>
    <p class="attrib">${ATTRIB_HTML} · ${GECKO_TERMINAL_HTML}</p>`;

  const q = (sel) => panel.querySelector(sel);
  let prices = null; // { coinId: usd }
  let pricesState = 'loading'; // 'loading' | 'ready' | 'stale' | 'failed'
  let pricesAttempts = 0; // load attempts this tab visit (max 3 before 'failed')
  let pricesInFlight = false;
  let pricesStaleAt = null; // timestamp of the snapshot in use, or null
  let poolStats = {}; // pair -> { poolName, tvl, volume24h, feeTier } | null
  let poolStatsState = 'loading'; // 'loading' | 'ready' | 'unavailable'
  let poolStatsError = '';
  let selectedPair = 'SOL/USDC';

  function pairDef(pairName) {
    return LP_PAIRS.find((p) => p.pair === pairName) || LP_PAIRS[0];
  }

  function renderBalance() {
    const b = q('#lp-balance');
    if (b) b.textContent = fmt.usd(loadWallet().balance);
  }

  function statsFor(pairName) {
    return poolStats[pairName] || null;
  }

  function renderPairs() {
    const box = q('#lp-pairs');
    if (!box) return;
    if (!prices) {
      box.innerHTML = pricesState === 'failed'
        ? '<p class="muted">Live prices couldn\'t load — CoinGecko is rate-limiting keyless requests. Set an API key in Settings for instant prices, or try again.</p><p><button class="btn" type="button" id="lp-retry-prices">Retry prices</button></p>'
        : '<p class="muted">Loading live prices… (attempt ' + pricesAttempts + '/3 — keyless CoinGecko requests can be slow when rate-limited)</p>';
      const retry = box.querySelector('#lp-retry-prices');
      if (retry) retry.addEventListener('click', () => { pricesAttempts = 0; loadPrices(); });
      return;
    }
    const rows = LP_PAIRS.map((p) => {
      const priceA = prices[p.a.id];
      const priceB = prices[p.b.id];
      const s = statsFor(p.pair);
      const sel = p.pair === selectedPair ? ' ✓' : '';
      return `<tr class="clickable" data-pair="${esc(p.pair)}">
        <td><strong>${esc(p.pair)}${sel}</strong></td>
        <td class="num">${esc(fmt.price(priceA))}</td>
        <td class="num">${esc(fmt.price(priceB))}</td>
        <td class="num">${s?.tvl != null ? esc(fmt.usd(s.tvl)) : '—'}</td>
        <td class="num">${s?.volume24h != null ? esc(fmt.usd(s.volume24h)) : '—'}</td>
        <td class="num">${s?.feeTier != null ? (s.feeTier * 100).toFixed(2) + '%' : '—'}</td>
      </tr>`;
    }).join('');
    box.innerHTML = `<table><thead><tr><th>Pool</th><th class="num">Price A (USD)</th><th class="num">Price B (USD)</th><th class="num">TVL</th><th class="num">Volume 24h</th><th class="num">Fee tier</th></tr></thead><tbody>${rows}</tbody></table>`;
    const note = q('#lp-pools-note');
    if (note) {
      const staleNote = pricesState === 'stale' && pricesStaleAt
        ? 'Prices as of ' + new Date(pricesStaleAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' — refreshing live prices… '
        : '';
      if (poolStatsState === 'unavailable') {
        note.textContent = staleNote + (poolStatsError.includes('401')
          ? 'Pool stats (TVL, volume, fee tier) need a CoinGecko API key — set one in Settings (top right). Prices above still load without a key.'
          : 'Pool stats unavailable: ' + poolStatsError);
      } else if (poolStatsState === 'ready' && LP_PAIRS.some((p) => !statsFor(p.pair))) {
        note.textContent = staleNote + 'Some pairs have no trending-pool match right now — their TVL / volume / fee tier show "—".';
      } else {
        note.textContent = staleNote;
      }
    }
  }

  function renderPreview() {
    const box = q('#lp-preview');
    if (!box) return;
    const p = pairDef(selectedPair);
    const priceA = prices?.[p.a.id];
    const priceB = prices?.[p.b.id];
    if (!priceA || !priceB) {
      box.innerHTML = pricesState === 'failed'
        ? '<p class="muted">Live prices couldn\'t load — retry from the Pools section above, or set an API key in Settings.</p>'
        : '<p class="muted">Loading live prices…</p>';
      return;
    }
    const usd = Number(q('#lp-usd').value);
    const calc = calcProvide({ priceA, priceB, usdValue: usd });
    const s = statsFor(selectedPair);
    const share = calcShare({ usdValue: usd, tvl: s?.tvl });
    const fee = calcFeePerDay({ volume24h: s?.volume24h, feeTier: s?.feeTier, share });
    box.innerHTML = `
      <div class="kv"><span class="k">Token A — ${esc(fmtQty(calc.qtyA))} ${esc(p.a.symbol)} @ ${esc(fmt.price(priceA))}</span><span class="v">${esc(fmt.usd(calc.valueA))}</span></div>
      <div class="kv"><span class="k">Token B — ${esc(fmtQty(calc.qtyB))} ${esc(p.b.symbol)} @ ${esc(fmt.price(priceB))}</span><span class="v">${esc(fmt.usd(calc.valueB))}</span></div>
      <div class="kv"><span class="k">LP tokens received</span><span class="v">${esc(fmtQty(calc.lpTokens))} LP</span></div>
      <div class="kv"><span class="k">Pool share</span><span class="v">${share == null ? '—' : (share * 100).toFixed(4) + '%'}</span></div>
      <div class="kv"><span class="k">Est. fee / day</span><span class="v">${fee == null ? 'unavailable' : esc(fmt.usd(fee))}</span></div>`;
  }

  function renderPositions() {
    const box = q('#lp-positions');
    if (!box) return;
    const list = loadLpPositions();
    if (!list.length) {
      box.innerHTML = '<p class="muted">No LP positions yet — provide liquidity above to open one.</p>';
      return;
    }
    box.innerHTML = list.map((pos) => {
      const priceA = prices?.[pos.idA];
      const priceB = prices?.[pos.idB];
      const v = (priceA && priceB)
        ? calcPositionValue({ qtyA: pos.qtyA, qtyB: pos.qtyB, priceA, priceB }) : null;
      const s = statsFor(pos.pair) || { tvl: pos.tvl ?? null, volume24h: pos.volume24h ?? null, feeTier: pos.feeTier ?? null };
      const share = calcShare({ usdValue: pos.usdValue, tvl: s.tvl });
      const fee = calcFeePerDay({ volume24h: s.volume24h, feeTier: s.feeTier, share });
      const ilCls = v?.il == null ? '' : v.il < 0 ? 'down' : v.il > 0 ? 'up' : '';
      return `<div class="card" style="margin-bottom:12px">
        <h3 style="margin-top:0">${esc(pos.pair)} <span class="muted">· opened ${esc(fmt.timeAgo(pos.createdAt || Date.now()))}</span></h3>
        <div class="kv"><span class="k">Deposited</span><span class="v">${esc(fmtQty(pos.qtyA))} ${esc(pos.symbolA)} + ${esc(fmtQty(pos.qtyB))} ${esc(pos.symbolB)} (${esc(fmt.usd(pos.usdValue))})</span></div>
        <div class="kv"><span class="k">LP tokens</span><span class="v">${esc(fmtQty(pos.lpTokens))} LP</span></div>
        <div class="kv"><span class="k">Current value</span><span class="v">${v?.valueNow == null ? '—' : esc(fmt.usd(v.valueNow))}</span></div>
        <div class="kv"><span class="k">Value if HODL</span><span class="v">${v?.hodlValue == null ? '—' : esc(fmt.usd(v.hodlValue))}</span></div>
        <div class="kv"><span class="k">Impermanent loss</span><span class="v ${ilCls}">${v?.il == null ? '—' : esc(fmt.usd(v.il)) + ' (' + esc(fmt.pct(v.ilPct)) + ')'}</span></div>
        <div class="kv"><span class="k">Est. fee / day</span><span class="v">${fee == null ? 'unavailable' : esc(fmt.usd(fee))}</span></div>
        <p style="margin-top:10px"><button class="btn btn-danger" type="button" data-remove="${esc(pos.id)}">Remove liquidity</button></p>
      </div>`;
    }).join('');
    box.querySelectorAll('[data-remove]').forEach((btn) => {
      btn.addEventListener('click', () => removePosition(btn.dataset.remove));
    });
  }

  function provide() {
    const msg = q('#lp-msg');
    const p = pairDef(selectedPair);
    const priceA = prices?.[p.a.id];
    const priceB = prices?.[p.b.id];
    if (!priceA || !priceB) {
      if (msg) msg.textContent = pricesState === 'failed'
        ? 'Live prices couldn\'t load — retry from the Pools section above, or set an API key in Settings.'
        : 'Prices are still loading — try again in a moment.';
      return;
    }
    const usd = Number(q('#lp-usd').value);
    if (!(usd > 0)) {
      if (msg) msg.textContent = 'Enter an amount greater than 0.';
      return;
    }
    const w = loadWallet();
    if (usd > w.balance) {
      if (msg) msg.textContent = 'Insufficient paper balance — deposit cannot exceed the available balance.';
      return;
    }
    const calc = calcProvide({ priceA, priceB, usdValue: usd });
    const res = applyPaperWithdraw(w, usd);
    if (res.error) {
      if (msg) msg.textContent = res.error;
      return;
    }
    saveWallet(res.wallet);
    const s = statsFor(selectedPair);
    const pos = {
      id: 'lp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      pair: selectedPair,
      symbolA: p.a.symbol, symbolB: p.b.symbol, idA: p.a.id, idB: p.b.id,
      qtyA: calc.qtyA, qtyB: calc.qtyB, priceA, priceB,
      lpTokens: calc.lpTokens, usdValue: usd,
      tvl: s?.tvl ?? null, volume24h: s?.volume24h ?? null, feeTier: s?.feeTier ?? null,
      createdAt: Date.now(),
    };
    const list = loadLpPositions();
    list.push(pos);
    saveLpPositions(list);
    renderBalance();
    renderPositions();
    if (msg) msg.textContent = 'Provided ' + fmt.usd(usd) + ' (simulated) to ' + selectedPair + ': '
      + fmtQty(calc.qtyA) + ' ' + p.a.symbol + ' + ' + fmtQty(calc.qtyB) + ' ' + p.b.symbol
      + ', ' + fmtQty(calc.lpTokens) + ' LP tokens. New balance: ' + fmt.usd(res.wallet.balance) + '.';
  }

  function removePosition(id) {
    const msg = q('#lp-pos-msg');
    const list = loadLpPositions();
    const pos = list.find((x) => x.id === id);
    if (!pos) return;
    const priceA = prices?.[pos.idA];
    const priceB = prices?.[pos.idB];
    if (!priceA || !priceB) {
      if (msg) msg.textContent = pricesState === 'failed'
        ? 'Live prices couldn\'t load — retry from the Pools section above, or set an API key in Settings.'
        : 'Prices are still loading — try again in a moment.';
      return;
    }
    const v = calcPositionValue({ qtyA: pos.qtyA, qtyB: pos.qtyB, priceA, priceB });
    if (v.valueNow == null) return;
    if (!confirm('Remove ' + pos.pair + ' liquidity and return ' + fmt.usd(v.valueNow) + ' (simulated) to your paper wallet?')) return;
    const res = applyPaperDeposit(loadWallet(), v.valueNow);
    saveWallet(res.wallet);
    saveLpPositions(list.filter((x) => x.id !== id));
    renderBalance();
    renderPositions();
    if (msg) {
      let text = 'Removed ' + pos.pair + ' liquidity (simulated): returned ' + fmt.usd(v.valueNow)
        + ' to your paper wallet. New balance: ' + fmt.usd(res.wallet.balance) + '.';
      if (v.il != null && v.il < 0) {
        text += ' Impermanent loss vs HODL: ' + fmt.usd(v.il) + ' (' + fmt.pct(v.ilPct) + ').';
      }
      msg.textContent = text;
    }
  }

  async function loadPrices() {
    if (pricesInFlight) return; // one load at a time — Refresh/retry clicks don't double-queue
    pricesInFlight = true;
    pricesAttempts += 1;
    if (pricesState !== 'stale') pricesState = 'loading';
    renderPairs();
    renderPreview();
    const ids = [...new Set(LP_PAIRS.flatMap((p) => [p.a.id, p.b.id]))].join(',');
    try {
      const data = await cg('/simple/price', { ids, vs_currencies: 'usd' }, { ttl: 120000 });
      const next = {};
      let ok = false;
      for (const id of ids.split(',')) {
        const v = data?.[id]?.usd;
        if (typeof v === 'number' && v > 0) { next[id] = v; ok = true; }
      }
      if (!ok) throw new Error('CoinGecko returned no usable prices');
      prices = next;
      pricesState = 'ready';
      pricesStaleAt = null;
      savePriceSnapshot(next);
    } catch {
      if (pricesAttempts < 3) {
        // Still queued/rate-limited most likely — try again shortly. The
        // shared cg() queue paces the actual request; this just re-queues.
        pricesInFlight = false;
        setTimeout(loadPrices, 5000);
        renderPairs();
        renderPreview();
        return;
      }
      // Out of attempts. Keep snapshot prices when we have them (state
      // stays 'stale' and the form keeps working); only go 'failed' when
      // there is nothing at all to show.
      if (!prices) pricesState = 'failed';
    }
    pricesInFlight = false;
    renderPairs();
    renderPreview();
    renderPositions();
  }

  async function loadPoolStats() {
    poolStatsState = 'loading';
    try {
      const data = await cg('/onchain/networks/solana/trending_pools', {}, { ttl: 120000 });
      const pools = (data?.data || []).filter((p) => p?.attributes);
      poolStats = {};
      for (const p of LP_PAIRS) poolStats[p.pair] = matchPoolStats(pools, p.pair);
      poolStatsState = 'ready';
    } catch (e) {
      poolStats = {};
      poolStatsState = 'unavailable';
      poolStatsError = String(e?.message || e);
    }
    renderPairs();
    renderPreview();
    renderPositions();
  }

  // ---- wiring ----
  panel.addEventListener('click', (e) => {
    const row = e.target.closest('[data-pair]');
    if (row) {
      selectedPair = row.dataset.pair;
      const p = pairDef(selectedPair);
      const sel = q('#lp-sel-pair');
      if (sel) sel.textContent = selectedPair;
      const sym = q('#lp-qtya-sym');
      if (sym) sym.textContent = p.a.symbol;
      renderPairs();
      renderPreview();
    }
  });

  q('#lp-refresh').addEventListener('click', () => { renderBalance(); pricesAttempts = 0; loadPrices(); loadPoolStats(); });

  // The paper balance can change from the header panel or the Futures tab
  // while this tab is open; the app renders each tab once, so refresh the
  // displayed balance whenever this tab becomes active again (the action
  // itself always reads the live stored balance — only the display would
  // go stale). Covers nav clicks, deep-links and programmatic tab switches.
  const balanceObserver = new MutationObserver(() => {
    if (panel.classList.contains('active')) renderBalance();
  });
  balanceObserver.observe(panel, { attributes: true, attributeFilter: ['class'] });

  q('#lp-usd').addEventListener('input', () => {
    const p = pairDef(selectedPair);
    const priceA = prices?.[p.a.id];
    const usd = Number(q('#lp-usd').value);
    if (priceA && usd > 0) q('#lp-qtya').value = toInputNum((usd / 2) / priceA);
    renderPreview();
  });

  q('#lp-qtya').addEventListener('input', () => {
    const p = pairDef(selectedPair);
    const priceA = prices?.[p.a.id];
    const qtyA = Number(q('#lp-qtya').value);
    if (priceA && qtyA > 0) q('#lp-usd').value = toInputNum(2 * qtyA * priceA);
    renderPreview();
  });

  q('#lp-provide').addEventListener('click', provide);

  renderBalance();
  // Use a recent price snapshot at once so the form works while the live
  // load is still queued behind the keyless rate limit (see header comment);
  // the live load below refreshes it in the background.
  const snap = loadPriceSnapshot();
  if (snap) {
    prices = snap.prices;
    pricesState = 'stale';
    pricesStaleAt = snap.at;
  }
  renderPairs();
  renderPreview();
  renderPositions();
  loadPrices();
  loadPoolStats();
}
