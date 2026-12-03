// TailTerminal — Risk Profile dashboard.
// Paper-only summary of risk across the simulated positions stored by the
// other modules. No on-chain calls, no real funds. All values come from
// localStorage state + live CoinGecko prices; anything that cannot be
// priced is listed as "unvalued" and excluded from the total — never
// invented.
//
// Data read (never written, except the profile choice):
//   tt_futures_wallet_v1  { balance }              — free paper USD (Futures)
//   tt_paper_v1           { cash, positions[] }    — spot paper account
//     positions: { key: 'coin:<id>' | 'token:<address>', symbol, qty, avgPrice }
//   tt_futures_v1         open futures positions
//     { id, coinId, symbol, side: 'long'|'short', leverage, entryPrice,
//       margin, notional, qty, liqPrice?, openedAt }
//   tt_lp_positions_v1    LP positions (built by js/liquidity.js)
//     { id, pair, symbolA, symbolB, idA, idB, qtyA, qtyB, priceA, priceB,
//       lpTokens, usdValue, tvl, volume24h, feeTier, createdAt }
//     — normalized on read to the internal shape
//     { pool, tokenA, tokenB, amountA, amountB, entryPriceA, entryPriceB,
//       lpTokens, openedAt } (the older direct shape is still accepted).
//   tt_lending_v1         simulated loans
//     { asset, qty, price, ltvPct, liqPct, borrowUsd, apyPct, days,
//       healthFactor, liquidationPrice, interest, totalRepay, savedAt }
//   tt_staking_v1         simulated stakes
//     { id, optionId, optionName, amountSol, apyPct, solPriceUsd, createdAt }
//   tt_risk_profile_v1    'conservative' | 'moderate' | 'aggressive'
//
// Honesty rules built into the math:
// - Staking and lending positions are standalone simulators: saving one
//   does NOT deduct cash, so their value is shown separately and is NOT
//   added to the portfolio total (adding it would double-count the cash).
// - LP value uses the constant-product impermanent-loss formula:
//   k = (priceA/entryA) / (priceB/entryB); IL factor = 2*sqrt(k)/(1+k);
//   LP value = HODL value * IL factor, where HODL value is the deposited
//   tokens held at current prices.
// - Concentration uses position value (margin + uPnL for futures), not
//   notional; leverage warnings cover the notional risk separately.
import { cg, fmt, esc } from './api.js';
import { MMR, calcLiqPrice, calcUnrealizedPnl } from './futures.js';

const FUTURES_OPEN_KEY = 'tt_futures_v1';
const FUTURES_WALLET_KEY = 'tt_futures_wallet_v1';
const SPOT_KEY = 'tt_paper_v1';
const LP_KEY = 'tt_lp_positions_v1';
const LENDING_KEY = 'tt_lending_v1';
const STAKING_KEY = 'tt_staking_v1';
const PROFILE_KEY = 'tt_risk_profile_v1';

const START_BALANCE = 10000; // same default as the Futures wallet and Spot cash
const LIQ_WARN_PCT = 5; // liquidation closer than this is always warned, any profile
const HF_WARN = 1.2; // lending health factor below this is warned (lending.js agrees)
const HF_CRITICAL = 1; // health factor below this is already liquidatable

 export const PROFILE_LIMITS = {
  conservative: { label: 'Conservative', maxLeverage: 2, maxSinglePct: 10 },
  moderate: { label: 'Moderate', maxLeverage: 5, maxSinglePct: 25 },
  aggressive: { label: 'Aggressive', maxLeverage: 10, maxSinglePct: 50 },
};

const SYMBOL_TO_ID = {
  SOL: 'solana', USDC: 'usd-coin', USDT: 'tether', USDS: 'usds', PYUSD: 'pyusd',
  JUP: 'jupiter', RAY: 'raydium', BONK: 'bonk', WIF: 'dogwifcoin',
  MSOL: 'msol', JITOSOL: 'jito-staked-sol', BSOL: 'blazestake-staked-sol',
  INF: 'sanctum-infinity', BTC: 'bitcoin', ETH: 'ethereum',
};

// ---------- profile ----------

export function loadRiskProfile() {
  try {
    const v = localStorage.getItem(PROFILE_KEY);
    if (v && PROFILE_LIMITS[v]) return v;
  } catch { /* fall through */ }
  return 'moderate';
}

export function saveRiskProfile(v) {
  if (!PROFILE_LIMITS[v]) return false;
  try { localStorage.setItem(PROFILE_KEY, v); } catch { /* ignore */ }
  return true;
}

// ---------- small helpers ----------

function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }
function loadJson(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null');
    return v === null || v === undefined ? fallback : v;
  } catch { return fallback; }
}
function sum(list, fn) { return list.reduce((a, x) => a + (fn(x) || 0), 0); }

// ---------- pure math (exported for testing) ----------

// LP current value under constant-product AMM. Returns nulls when any
// input price is missing/invalid. ilPct is negative when the LP position
// is worth less than holding the deposited tokens.
export function calcLpValue(pos, priceA, priceB) {
  const out = { hodlValue: null, lpValue: null, ilUsd: null, ilPct: null };
  const nums = [pos?.amountA, pos?.amountB, pos?.entryPriceA, pos?.entryPriceB, priceA, priceB];
  if (!nums.every(v => isNum(v) && v > 0)) return out;
  const hodl = pos.amountA * priceA + pos.amountB * priceB;
  const k = (priceA / pos.entryPriceA) / (priceB / pos.entryPriceB);
  const ilFactor = 2 * Math.sqrt(k) / (1 + k);
  const lp = hodl * ilFactor;
  out.hodlValue = hodl;
  out.lpValue = lp;
  out.ilUsd = lp - hodl;
  out.ilPct = hodl > 0 ? (lp / hodl - 1) * 100 : null;
  return out;
}

// Futures risk metrics for validated open positions. `marks` maps coinId ->
// live mark price (null/undefined = unpriced). Positions without a usable
// mark go to `unvalued` and are excluded from totals.
export function calcFuturesMetrics(positions, marks) {
  const items = [];
  const unvalued = [];
  for (const p of positions) {
    const label = ((p.symbol || p.coinId || '?') + ' ' + (p.side || '')).trim();
    const mark = marks ? marks[p.coinId] : null;
    if (!isNum(mark) || mark <= 0) { unvalued.push(label); continue; }
    const liq = (isNum(p.liqPrice) && p.liqPrice > 0)
      ? p.liqPrice
      : calcLiqPrice({ side: p.side, entryPrice: p.entryPrice, leverage: p.leverage, mmr: MMR });
    const qty = (isNum(p.qty) && p.qty > 0)
      ? p.qty
      : (p.margin * p.leverage) / p.entryPrice;
    const upnl = calcUnrealizedPnl({ side: p.side, entryPrice: p.entryPrice, markPrice: mark, qty });
    const equity = p.margin + (upnl ?? 0);
    let liqDistancePct = null;
    if (isNum(liq) && liq > 0) {
      liqDistancePct = p.side === 'long'
        ? (mark - liq) / mark * 100
        : (liq - mark) / mark * 100;
    }
    items.push({
      label, coinId: p.coinId, symbol: p.symbol, side: p.side,
      leverage: p.leverage, margin: p.margin, notional: p.margin * p.leverage,
      qty, mark, liqPrice: liq, upnl, equity, liqDistancePct,
    });
  }
  const totalMargin = sum(items, i => i.margin);
  const withLiq = items.filter(i => isNum(i.liqDistancePct));
  return {
    count: positions.length,
    valuedCount: items.length,
    items,
    unvalued,
    totalMargin,
    totalNotional: sum(items, i => i.notional),
    totalUpnl: sum(items, i => i.upnl),
    totalEquity: sum(items, i => i.equity),
    weightedLeverage: totalMargin > 0
      ? sum(items, i => i.margin * i.leverage) / totalMargin
      : null,
    nearestLiq: withLiq.length
      ? withLiq.reduce((a, b) => (a.liqDistancePct <= b.liqDistancePct ? a : b))
      : null,
  };
}

// ---------- state loading (localStorage only, never throws) ----------

function loadAllState() {
  const skipped = { spot: 0, futures: 0, lp: 0, lending: 0, staking: 0 };

  const w = loadJson(FUTURES_WALLET_KEY, null);
  const cashFutures = isNum(w?.balance) ? w.balance : START_BALANCE;

  const spotRaw = loadJson(SPOT_KEY, null);
  const cashSpot = isNum(spotRaw?.cash) ? spotRaw.cash : START_BALANCE;
  const spot = [];
  const tokenAddresses = new Set();
  if (Array.isArray(spotRaw?.positions)) {
    for (const p of spotRaw.positions) {
      if (!p || typeof p.key !== 'string' || typeof p.symbol !== 'string'
        || !isNum(p.qty) || !isNum(p.avgPrice)) { skipped.spot++; continue; }
      const i = p.key.indexOf(':');
      const kind = i >= 0 ? p.key.slice(0, i) : '';
      const ref = i >= 0 ? p.key.slice(i + 1) : '';
      if ((kind !== 'coin' && kind !== 'token') || !ref) { skipped.spot++; continue; }
      if (kind === 'token') tokenAddresses.add(ref.toLowerCase());
      spot.push({ key: p.key, kind, ref, symbol: p.symbol, qty: p.qty, avgPrice: p.avgPrice });
    }
  }

  const futuresRaw = loadJson(FUTURES_OPEN_KEY, []);
  const futures = [];
  if (Array.isArray(futuresRaw)) {
    for (const p of futuresRaw) {
      if (!p || typeof p.coinId !== 'string' || typeof p.symbol !== 'string'
        || (p.side !== 'long' && p.side !== 'short')
        || !isNum(p.entryPrice) || p.entryPrice <= 0
        || !isNum(p.leverage) || p.leverage < 1
        || !isNum(p.margin) || p.margin <= 0) { skipped.futures++; continue; }
      futures.push(p);
    }
  }

  const lpRaw = loadJson(LP_KEY, []);
  const lp = [];
  if (Array.isArray(lpRaw)) {
    for (const p of lpRaw) {
      // liquidity.js writes { pair, symbolA, symbolB, qtyA, qtyB, priceA,
      // priceB, lpTokens, createdAt }; normalize it to the internal shape.
      // The older direct shape { pool, tokenA, tokenB, amountA, amountB,
      // entryPriceA, entryPriceB } is still accepted as-is.
      const norm = (p && typeof p.symbolA === 'string' && typeof p.symbolB === 'string')
        ? {
            pool: typeof p.pair === 'string' ? p.pair : (p.symbolA + '/' + p.symbolB),
            tokenA: p.symbolA, tokenB: p.symbolB,
            amountA: p.qtyA, amountB: p.qtyB,
            entryPriceA: p.priceA, entryPriceB: p.priceB,
            lpTokens: p.lpTokens, openedAt: p.createdAt,
          }
        : p;
      if (!norm || typeof norm.tokenA !== 'string' || typeof norm.tokenB !== 'string'
        || !isNum(norm.amountA) || norm.amountA <= 0
        || !isNum(norm.amountB) || norm.amountB <= 0
        || !isNum(norm.entryPriceA) || norm.entryPriceA <= 0
        || !isNum(norm.entryPriceB) || norm.entryPriceB <= 0) { skipped.lp++; continue; }
      lp.push(norm);
    }
  }

  const lendingRaw = loadJson(LENDING_KEY, []);
  const lending = [];
  if (Array.isArray(lendingRaw)) {
    for (const p of lendingRaw) {
      if (!p || typeof p.asset !== 'string'
        || !isNum(p.qty) || p.qty <= 0
        || !isNum(p.price) || p.price <= 0
        || !isNum(p.liqPct) || p.liqPct <= 0
        || !isNum(p.borrowUsd) || p.borrowUsd <= 0) { skipped.lending++; continue; }
      lending.push(p);
    }
  }

  const stakingRaw = loadJson(STAKING_KEY, []);
  const staking = [];
  if (Array.isArray(stakingRaw)) {
    for (const p of stakingRaw) {
      if (!p || typeof p.optionId !== 'string'
        || !isNum(p.amountSol) || p.amountSol <= 0
        || !isNum(p.apyPct) || p.apyPct < 0) { skipped.staking++; continue; }
      staking.push(p);
    }
  }

  return { cashFutures, cashSpot, spot, tokenAddresses, futures, lp, lending, staking, skipped };
}

// ---------- live prices ----------

// One batched /simple/price call for every CoinGecko id we need, plus one
// onchain token_price call per spot token address. Never throws: failures
// come back as empty prices + error strings, and the UI shows "—".
async function fetchPrices(state) {
  const ids = new Set(['solana']); // SOL price is needed for staking
  for (const p of state.spot) if (p.kind === 'coin') ids.add(p.ref);
  for (const p of state.futures) ids.add(p.coinId);
  for (const p of state.lending) {
    const id = SYMBOL_TO_ID[p.asset.toUpperCase()];
    if (id) ids.add(id);
  }
  for (const p of state.lp) {
    for (const sym of [p.tokenA, p.tokenB]) {
      const id = SYMBOL_TO_ID[String(sym).toUpperCase()] || (/^[a-z0-9-]+$/.test(String(sym)) ? String(sym) : null);
      if (id) ids.add(id);
    }
  }
  const coins = {};
  const errors = [];
  if (ids.size) {
    try {
      const data = await cg('/simple/price', { ids: [...ids].join(','), vs_currencies: 'usd' }, { ttl: 60000 });
      for (const [id, v] of Object.entries(data || {})) {
        const price = Number(v?.usd);
        if (isNum(price) && price > 0) coins[id] = price;
      }
    } catch (e) {
      errors.push('CoinGecko price feed: ' + (e?.message || e));
    }
  }
  const tokens = {};
  for (const addr of state.tokenAddresses) {
    try {
      const data = await cg('/onchain/simple/networks/solana/token_price/' + addr, {}, { ttl: 60000 });
      const map = data?.data?.attributes?.token_prices || data?.token_prices || data;
      const raw = map && typeof map === 'object' ? (map[addr] ?? map[addr.toLowerCase()]) : undefined;
      const price = Number(raw);
      if (isNum(price) && price > 0) tokens[addr] = price;
    } catch { /* unvalued — no invented price */ }
  }
  return { coins, tokens, errors };
}

function priceFor(prices, ref) {
  if (!prices) return null;
  if (ref.kind === 'coin') {
    const p = prices.coins[ref.ref];
    return isNum(p) && p > 0 ? p : null;
  }
  if (ref.kind === 'token') {
    const p = prices.tokens[ref.ref.toLowerCase()];
    return isNum(p) && p > 0 ? p : null;
  }
  if (ref.symbol) {
    const id = SYMBOL_TO_ID[String(ref.symbol).toUpperCase()];
    if (id) {
      const p = prices.coins[id];
      if (isNum(p) && p > 0) return p;
    }
    const p2 = prices.coins[String(ref.symbol).toLowerCase()];
    return isNum(p2) && p2 > 0 ? p2 : null;
  }
  return null;
}

// ---------- pure summary (exported for testing) ----------
//
// input:
//   { cashFutures, cashSpot,
//     spot: [{ label, value|null }],
//     futures: <calcFuturesMetrics result>,
//     lp: [{ label, value|null, hodlValue|null, ilUsd|null, ilPct|null }],
//     lending: { count, totalCollateral|null, totalBorrowed, lowestHf|null },
//     staking: { count, totalValue|null },
//     profile: 'conservative' | 'moderate' | 'aggressive' }
export function summarizeRisk(input) {
  const limits = PROFILE_LIMITS[input.profile] || PROFILE_LIMITS.moderate;
  const spotValued = input.spot.filter(s => isNum(s.value));
  const spotValue = sum(spotValued, s => s.value);
  const lpValued = input.lp.filter(s => isNum(s.value));
  const lpValue = sum(lpValued, s => s.value);
  const futValuedCount = input.futures.valuedCount ?? (input.futures.items ? input.futures.items.length : 0);
  const futEquity = input.futures.count && futValuedCount ? (input.futures.totalEquity || 0) : 0;
  const total = (input.cashFutures || 0) + (input.cashSpot || 0) + spotValue + futEquity + lpValue;

  const allocation = [
    { label: 'Paper cash — Futures wallet', value: input.cashFutures },
    { label: 'Paper cash — Spot', value: input.cashSpot },
    { label: 'Spot holdings', value: input.spot.length ? (spotValued.length ? spotValue : null) : null, empty: input.spot.length === 0 },
    { label: 'Futures equity (margin + uPnL)', value: input.futures.count ? (futValuedCount ? futEquity : null) : null, empty: input.futures.count === 0 },
    { label: 'LP positions', value: input.lp.length ? (lpValued.length ? lpValue : null) : null, empty: input.lp.length === 0 },
  ];

  const unvalued = [
    ...input.spot.filter(s => !isNum(s.value)).map(s => s.label + ' (spot)'),
    ...input.futures.unvalued.map(l => l + ' (futures)'),
    ...input.lp.filter(s => !isNum(s.value)).map(s => s.label + ' (LP)'),
  ];

  // Concentration: largest single funded position (spot holding, futures
  // position equity, LP position) as % of total. Staking/lending are
  // standalone simulations and are not counted here.
  const candidates = [
    ...input.spot.filter(s => isNum(s.value)).map(s => ({ label: s.label + ' (spot)', value: s.value })),
    ...input.futures.items.map(i => ({ label: i.label + ' (futures)', value: i.equity })),
    ...input.lp.filter(s => isNum(s.value)).map(s => ({ label: s.label + ' (LP)', value: s.value })),
  ];
  const concentration = candidates.length && total > 0
    ? candidates.reduce((a, b) => (a.value >= b.value ? a : b))
    : null;
  const concentrationPct = concentration && total > 0
    ? concentration.value / total * 100
    : null;

  const warnings = [];
  for (const item of input.futures.items) {
    if (item.leverage > limits.maxLeverage) {
      warnings.push({
        severity: 'warn',
        text: `Leverage ${item.leverage}x on ${item.label} exceeds your ${limits.label} limit of ${limits.maxLeverage}x.`,
      });
    }
    if (isNum(item.liqDistancePct) && item.liqDistancePct < LIQ_WARN_PCT) {
      warnings.push({
        severity: 'critical',
        text: item.liqDistancePct <= 0
          ? `Liquidation price crossed on ${item.label} — it would already be liquidated.`
          : `Liquidation is ${item.liqDistancePct.toFixed(1)}% away on ${item.label} — within ${LIQ_WARN_PCT}% of the mark price.`,
      });
    }
  }
  for (const c of candidates) {
    if (total > 0 && c.value / total * 100 > limits.maxSinglePct) {
      warnings.push({
        severity: 'warn',
        text: `${c.label} is ${(c.value / total * 100).toFixed(1)}% of portfolio, above your ${limits.label} limit of ${limits.maxSinglePct}%.`,
      });
    }
  }
  if (isNum(input.lending.lowestHf)) {
    if (input.lending.lowestHf < HF_CRITICAL) {
      warnings.push({ severity: 'critical', text: `A loan health factor of ${input.lending.lowestHf.toFixed(2)} is below 1 — it would already be liquidatable.` });
    } else if (input.lending.lowestHf < HF_WARN) {
      warnings.push({ severity: 'warn', text: `Loan health factor ${input.lending.lowestHf.toFixed(2)} is below ${HF_WARN} — a small price drop liquidates the collateral.` });
    }
  }

  const hasCritical = warnings.some(w => w.severity === 'critical');
  const hasLeverageBreach = input.futures.items.some(i => i.leverage > limits.maxLeverage);
  let level = 'Low';
  let levelReason = `Low — no position breaches your ${limits.label} limits and no liquidation is near.`;
  if (hasCritical || hasLeverageBreach || (isNum(concentrationPct) && concentrationPct > 50)) {
    level = 'High';
    if (hasCritical) {
      const c = warnings.find(w => w.severity === 'critical');
      levelReason = 'High — ' + c.text.charAt(0).toLowerCase() + c.text.slice(1);
    } else if (hasLeverageBreach) {
      levelReason = `High — a position's leverage is above your ${limits.label} limit of ${limits.maxLeverage}x.`;
    } else {
      levelReason = `High — a single position is ${concentrationPct.toFixed(1)}% of your portfolio (above 50%).`;
    }
  } else if (warnings.length) {
    level = 'Moderate';
    levelReason = `Moderate — ${warnings.length} position${warnings.length > 1 ? 's' : ''} exceed${warnings.length > 1 ? '' : 's'} your ${limits.label} limits.`;
  }

  return {
    total, allocation, unvalued, concentration,
    concentrationPct, warnings, level, levelReason,
    spotValue, lpValue, futEquity,
  };
}

// ---------- UI ----------

function fmtPct(v) {
  if (!isNum(v)) return '—';
  return v.toFixed(1) + '%';
}

function levelBadge(level) {
  const cls = level === 'High' ? 'error' : level === 'Moderate' ? 'notice' : '';
  return `<span class="${cls}" style="display:inline-block;padding:2px 10px;border-radius:999px;font-weight:700">${esc(level)}</span>`;
}

export function renderRisk(panel) {
  let profile = loadRiskProfile();
  let prices = null;
  let priceErrors = [];
  let pricesLoading = true;

  function buildInput(state) {
    const marks = {};
    if (prices) {
      for (const p of state.futures) {
        const m = priceFor(prices, { kind: 'coin', ref: p.coinId });
        if (m !== null) marks[p.coinId] = m;
      }
    }
    const futures = calcFuturesMetrics(state.futures, marks);

    const spot = state.spot.map(p => {
      const price = priceFor(prices, p);
      return { label: p.symbol, value: price !== null ? p.qty * price : null };
    });

    const lp = state.lp.map(p => {
      const priceA = priceFor(prices, { symbol: p.tokenA });
      const priceB = priceFor(prices, { symbol: p.tokenB });
      const v = calcLpValue(p, priceA, priceB);
      return {
        label: p.pool || (p.tokenA + '/' + p.tokenB),
        value: v.lpValue, hodlValue: v.hodlValue, ilUsd: v.ilUsd, ilPct: v.ilPct,
      };
    });

    let totalCollateral = 0;
    let totalBorrowed = 0;
    let lowestHf = null;
    let lendingValued = false;
    for (const p of state.lending) {
      totalBorrowed += p.borrowUsd;
      const live = priceFor(prices, { symbol: p.asset });
      const price = live !== null ? live : p.price;
      const collValue = p.qty * price;
      totalCollateral += collValue;
      if (live !== null) lendingValued = true;
      const hf = p.borrowUsd > 0 ? (collValue * p.liqPct / 100) / p.borrowUsd : null;
      if (isNum(hf) && (lowestHf === null || hf < lowestHf)) lowestHf = hf;
    }
    const lending = {
      count: state.lending.length,
      totalCollateral: state.lending.length ? totalCollateral : null,
      totalBorrowed,
      lowestHf,
      livePrices: lendingValued,
    };

    const solPrice = prices ? prices.coins.solana : null;
    let stakingValue = 0;
    let stakingValued = 0;
    for (const p of state.staking) {
      const price = (isNum(solPrice) && solPrice > 0) ? solPrice : (isNum(p.solPriceUsd) && p.solPriceUsd > 0 ? p.solPriceUsd : null);
      if (price !== null) { stakingValue += p.amountSol * price; stakingValued++; }
    }
    const staking = {
      count: state.staking.length,
      totalValue: state.staking.length ? (stakingValued ? stakingValue : null) : null,
      valuedCount: stakingValued,
    };

    return {
      cashFutures: state.cashFutures, cashSpot: state.cashSpot,
      spot, futures, lp, lending, staking, profile,
    };
  }

  function draw() {
    const state = loadAllState();
    const input = buildInput(state);
    const s = summarizeRisk(input);
    const limits = PROFILE_LIMITS[profile];
    const fut = input.futures;
    const lpTotalHodl = sum(input.lp.filter(x => isNum(x.hodlValue)), x => x.hodlValue);
    const lpTotalIl = sum(input.lp.filter(x => isNum(x.ilUsd)), x => x.ilUsd);
    const lpValuedAny = input.lp.some(x => isNum(x.value));

    const skippedTotal = Object.values(state.skipped).reduce((a, b) => a + b, 0);

    panel.innerHTML = `
    <h1>Risk Profile</h1>
    <p class="lead">Paper-only risk summary across your simulated positions — spot, futures, LP, lending and staking. Nothing here moves real funds.</p>

    <div class="card">
      <h2 style="margin-top:0">Your risk profile</h2>
      <div class="form-row" role="group" aria-label="Risk profile">
        ${Object.entries(PROFILE_LIMITS).map(([key, l]) =>
          `<button class="btn${key === profile ? ' btn-primary' : ''}" type="button" data-profile="${key}" aria-pressed="${key === profile}">${esc(l.label)}</button>`).join('')}
      </div>
      <p class="hint">${esc(limits.label)} limits: max leverage <b>${limits.maxLeverage}x</b> · single position max <b>${limits.maxSinglePct}%</b> of portfolio. Limits: Conservative 2x / 10% · Moderate 5x / 25% · Aggressive 10x / 50%.</p>
    </div>

    <div class="card" style="margin-top:16px">
      <h2 style="margin-top:0">Overall risk level: ${levelBadge(s.level)}</h2>
      <p>${esc(s.levelReason)}</p>
      <p class="hint">Rules: <b>High</b> if any liquidation is &lt; ${LIQ_WARN_PCT}% away, leverage is above your profile limit, concentration is above 50%, or a loan health factor is below 1. <b>Moderate</b> if any other profile limit is breached. Otherwise <b>Low</b>. Liquidation within ${LIQ_WARN_PCT}% is warned under every profile.</p>
    </div>

    <div class="card" style="margin-top:16px">
      <h2 style="margin-top:0">Portfolio summary</h2>
      <p class="hint">${pricesLoading ? 'Loading live prices…' : priceErrors.length ? 'Live prices unavailable — positions are shown as unvalued.' : 'Prices live from CoinGecko.'}</p>
      <div class="kv"><span class="k">Total portfolio value</span><span class="v"><b>${fmt.bal(s.total)}</b></span></div>
      <table><thead><tr><th>Bucket</th><th>Value</th><th>% of total</th></tr></thead><tbody>
        ${s.allocation.map(a => `<tr><td>${esc(a.label)}</td><td>${a.empty ? '<span class="hint">no positions</span>' : isNum(a.value) ? fmt.bal(a.value) : '—'}</td><td>${a.empty || !isNum(a.value) || s.total <= 0 ? '—' : fmtPct(a.value / s.total * 100)}</td></tr>`).join('')}
      </tbody></table>
      ${s.unvalued.length ? `<p class="hint">Unvalued — excluded from total: ${esc(s.unvalued.join(', '))}. Prices were unavailable for these positions.</p>` : ''}
      <p class="hint">Staking and lending are standalone simulators — saving one does not deduct cash, so their value is <b>not</b> added to the total above (adding it would double-count the cash).</p>
      ${skippedTotal ? `<p class="hint">${skippedTotal} saved entr${skippedTotal > 1 ? 'ies' : 'y'} could not be read and were ignored.</p>` : ''}
    </div>

    <div class="grid cols-2" style="margin-top:16px">
      <div class="card">
        <h2 style="margin-top:0">Futures risk</h2>
        ${fut.count === 0 ? '<p class="hint">No open futures positions.</p>' : `
        <div class="kv"><span class="k">Open positions</span><span class="v">${fut.count}${fut.valuedCount < fut.count ? ` (${fut.valuedCount} priced)` : ''}</span></div>
        <div class="kv"><span class="k">Total margin</span><span class="v">${fmt.usd(fut.totalMargin)}</span></div>
        <div class="kv"><span class="k">Total notional</span><span class="v">${fmt.usd(fut.totalNotional)}</span></div>
        <div class="kv"><span class="k">Weighted avg leverage</span><span class="v">${isNum(fut.weightedLeverage) ? fut.weightedLeverage.toFixed(2) + 'x' : '—'}</span></div>
        <div class="kv"><span class="k">Total unrealized PnL</span><span class="v">${fmt.usd(fut.totalUpnl)}</span></div>
        <div class="kv"><span class="k">Nearest liquidation</span><span class="v">${fut.nearestLiq ? `${fut.nearestLiq.liqDistancePct.toFixed(1)}% away (${esc(fut.nearestLiq.label)})` : '—'}</span></div>`}
      </div>

      <div class="card">
        <h2 style="margin-top:0">LP risk</h2>
        ${input.lp.length === 0 ? '<p class="hint">No LP positions.</p>' : `
        <div class="kv"><span class="k">LP positions</span><span class="v">${input.lp.length}</span></div>
        <div class="kv"><span class="k">Current LP value</span><span class="v">${lpValuedAny ? fmt.usd(s.lpValue) : '—'}</span></div>
        <div class="kv"><span class="k">Value if held (HODL)</span><span class="v">${lpValuedAny ? fmt.usd(lpTotalHodl) : '—'}</span></div>
        <div class="kv"><span class="k">Impermanent loss</span><span class="v">${lpValuedAny ? fmt.usd(lpTotalIl) + ' (' + (lpTotalIl / lpTotalHodl * 100).toFixed(2) + '%)' : '—'}</span></div>
        <p class="hint">IL is estimated with the constant-product formula from the entry price ratio.</p>`}
      </div>

      <div class="card">
        <h2 style="margin-top:0">Lending risk</h2>
        ${input.lending.count === 0 ? '<p class="hint">No active loans.</p>' : `
        <div class="kv"><span class="k">Active loans</span><span class="v">${input.lending.count}</span></div>
        <div class="kv"><span class="k">Total collateral</span><span class="v">${fmt.usd(input.lending.totalCollateral)}</span></div>
        <div class="kv"><span class="k">Total borrowed</span><span class="v">${fmt.usd(input.lending.totalBorrowed)}</span></div>
        <div class="kv"><span class="k">Lowest health factor</span><span class="v">${isNum(input.lending.lowestHf) ? input.lending.lowestHf.toFixed(2) : '—'}</span></div>
        <p class="hint">${input.lending.livePrices ? 'Health factors use live collateral prices.' : 'Live prices unavailable — health factors use the price saved with each loan.'}</p>`}
      </div>

      <div class="card">
        <h2 style="margin-top:0">Staking</h2>
        ${input.staking.count === 0 ? '<p class="hint">No simulated staking positions.</p>' : `
        <div class="kv"><span class="k">Staking positions</span><span class="v">${input.staking.count}</span></div>
        <div class="kv"><span class="k">Staked value</span><span class="v">${isNum(input.staking.totalValue) ? fmt.usd(input.staking.totalValue) : '—'}</span></div>
        <p class="hint">Standalone simulation — not added to the portfolio total above.</p>`}
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <h2 style="margin-top:0">Concentration</h2>
      ${s.concentration
        ? `<p>Largest single exposure: <b>${esc(s.concentration.label)}</b> — ${fmt.bal(s.concentration.value)} (${fmtPct(s.concentrationPct)} of total).</p>`
        : '<p class="hint">No funded positions to measure concentration.</p>'}
      <p class="hint">Concentration counts funded positions only (spot, futures, LP) and uses position value — margin + uPnL for futures — not notional. Staking and lending are standalone simulations.</p>
    </div>

    <div class="card" style="margin-top:16px">
      <h2 style="margin-top:0">Warnings (${s.warnings.length})</h2>
      ${s.warnings.length === 0
        ? `<p class="hint">No warnings — all positions are within your ${esc(limits.label)} limits.</p>`
        : s.warnings.map(w => `<div class="${w.severity === 'critical' ? 'error' : 'notice'}">${esc(w.text)}</div>`).join('')}
    </div>

    <p style="margin-top:16px"><button class="btn" id="rk-refresh" type="button">Refresh prices</button></p>
    <p class="hint">Simulated — virtual funds only, no real money moves. Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a>.</p>`;

    panel.querySelectorAll('[data-profile]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (saveRiskProfile(btn.dataset.profile)) {
          profile = btn.dataset.profile;
          draw();
        }
      });
    });
    const refreshBtn = panel.querySelector('#rk-refresh');
    if (refreshBtn) refreshBtn.addEventListener('click', () => { refreshPrices(); });
  }

  async function refreshPrices() {
    pricesLoading = true;
    draw();
    const state = loadAllState();
    const res = await fetchPrices(state);
    prices = { coins: res.coins, tokens: res.tokens };
    priceErrors = res.errors;
    pricesLoading = false;
    draw();
  }

  draw();
  refreshPrices();
}
