// Staking dashboard + simulator (PAPER ONLY) — TailTerminal.
//
// Live data used here (verified 2 Dec 2026 from this VM):
// - Native staking APY estimate: Solana RPC getInflationRate +
//   getVoteAccounts. Method (per spec): APY ~= network inflation x
//   (1 - stake-weighted average validator commission).
//   Primary source is data/native-apy.json, refreshed daily by GitHub
//   Actions (scripts/update-native-apy.py + .github/workflows/
//   update-apy.yml) — the public Solana RPC refuses browser requests
//   (HTTP 403 "Access forbidden" on the Origin header), so the app
//   reads the daily snapshot same-origin instead. If the file is
//   missing/unreadable, the app falls back to a live RPC attempt and
//   then to manual APY entry. The snapshot uses the exact same
//   calcNativeApy() formula below as the live path.
// - SOL price: CoinGecko /simple/price ("Powered by CoinGecko API").
// NOT verified as live sources (checked, do not use):
// - Sanctum Stat API (extra-api.sanctum.so /v1/apy/latest) answers but
//   returns 0.0 for mSOL/bSOL/INF and UNSUPPORTED_LST for jitoSOL.
// - Marinade api.marinade.finance: every probed path returns 404.
// - Jito endpoints: 404 / Cloudflare-blocked (403).
// - Sanctum ironforge API requires an API key (not available keyless).
// - CoinGecko market_chart vs SOL was REJECTED as an APY source: the
//   implied annualised APY swings wildly by window (mSOL 30d ~2.8% vs
//   365d ~10.2%; jitoSOL 30d ~1.3% vs 365d ~9.6%) because it tracks
//   market-price noise, not the stake-pool exchange rate.
// LST APYs are therefore manual input only — never prefilled with
// numbers from any unverified source. Empty means "unknown", not zero.
import { cg, fmt, el as h, esc, ATTRIB_HTML } from './api.js';

const RPC_URL = 'https://api.mainnet-beta.solana.com';
const LS_POSITIONS = 'tt_staking_v1';
const LS_MANUAL_APYS = 'tt_staking_apys_v1';

const OPTIONS = [
  {
    id: 'native', name: 'Native staking', kind: 'Native',
    detail: 'Stake SOL directly with a validator. Unstake takes ~1 epoch.',
    live: true,
  },
  {
    id: 'jitosol', name: 'JitoSOL', kind: 'LST · Jito',
    detail: 'Jito liquid staking token. Earns staking + MEV rewards.',
    mint: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYRCGG8iVgj',
  },
  {
    id: 'msol', name: 'mSOL', kind: 'LST · Marinade',
    detail: 'Marinade liquid staking token.',
    mint: 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',
  },
  {
    id: 'bsol', name: 'bSOL', kind: 'LST · BlazeStake',
    detail: 'BlazeStake liquid staking token.',
    mint: 'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1',
  },
  {
    id: 'inf', name: 'INF', kind: 'LST · Sanctum',
    detail: 'Sanctum Infinity — a basket of LSTs plus trading fees.',
    mint: '5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm',
  },
];

// ---- pure calculations (exported for testing) ----

// Simple interest: reward = amount x APY x days / 365. No compounding.
// Returns SOL rewards; USD values need a SOL price (null when unknown).
export function calcRewards({ amountSol, apyPct, solPriceUsd }) {
  const out = {
    perDay: null, perWeek: null, perMonth: null, perYear: null,
    perDayUsd: null, perWeekUsd: null, perMonthUsd: null, perYearUsd: null,
  };
  if (!(amountSol > 0) || !(apyPct >= 0) || !Number.isFinite(apyPct)) return out;
  const rate = apyPct / 100;
  out.perYear = amountSol * rate;
  out.perMonth = amountSol * rate * 30 / 365;
  out.perWeek = amountSol * rate * 7 / 365;
  out.perDay = amountSol * rate / 365;
  if (solPriceUsd > 0) {
    out.perYearUsd = out.perYear * solPriceUsd;
    out.perMonthUsd = out.perMonth * solPriceUsd;
    out.perWeekUsd = out.perWeek * solPriceUsd;
    out.perDayUsd = out.perDay * solPriceUsd;
  }
  return out;
}

// Native APY estimate from live RPC data.
// inflationTotal: fraction from getInflationRate (e.g. 0.0353).
// voteAccounts: array from getVoteAccounts (current), each with
// activatedStake (lamports) and commission (0-100).
// Returns { apyPct, inflationPct, avgCommissionPct, validators }.
export function calcNativeApy(inflationTotal, voteAccounts) {
  if (!(inflationTotal > 0) || !Array.isArray(voteAccounts) || voteAccounts.length === 0) {
    return null;
  }
  let totalStake = 0;
  let weightedCommission = 0;
  for (const v of voteAccounts) {
    const stake = Number(v.activatedStake) || 0;
    const commission = Number(v.commission) || 0;
    totalStake += stake;
    weightedCommission += stake * commission / 100;
  }
  if (totalStake <= 0) return null;
  const avgCommissionPct = weightedCommission / totalStake * 100;
  const apyPct = inflationTotal * 100 * (1 - avgCommissionPct / 100);
  return { apyPct, inflationPct: inflationTotal * 100, avgCommissionPct, validators: voteAccounts.length };
}

// ---- small helpers ----

function numVal(input) {
  const v = parseFloat(String(input.value).replace(/,/g, ''));
  return Number.isFinite(v) ? v : NaN;
}

function fmtSol(n, digits = 4) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: digits }) + ' SOL';
}

function fmtApy(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  return Number(n).toFixed(2) + '%';
}

function fmtClock(ts) {
  return new Date(ts).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function apyBadge(source) {
  if (source === 'live') return ' <span class="badge">Live</span>';
  if (source === 'daily') return ' <span class="badge">Daily</span>';
  return ' <span class="badge">Manual</span>';
}

// Daily APY snapshot written by GitHub Actions (data/native-apy.json).
// Same-origin fetch, so no CORS problem. Returns the same shape as the
// live RPC path plus source: 'daily', or null when missing/invalid.
async function loadDailyApy() {
  try {
    const res = await fetch('data/native-apy.json', { cache: 'no-store' });
    if (!res.ok) return null;
    const j = await res.json();
    if (!j || !Number.isFinite(Number(j.apyPct)) || Number(j.apyPct) <= 0) return null;
    const fetchedAt = Date.parse(j.fetchedAt);
    if (!Number.isFinite(fetchedAt)) return null;
    return {
      apyPct: Number(j.apyPct),
      inflationPct: Number(j.inflationPct),
      avgCommissionPct: Number(j.avgCommissionPct),
      validators: Number(j.validators),
      epoch: j.epoch ?? null,
      fetchedAt,
      source: 'daily',
    };
  } catch {
    return null;
  }
}

async function rpc(method) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('Solana RPC error ' + res.status);
    const json = await res.json();
    if (json.error) throw new Error('Solana RPC: ' + (json.error.message || 'unknown error'));
    return json.result;
  } finally {
    clearTimeout(timer);
  }
}

// ---- localStorage (paper positions + manual APYs) ----

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage unavailable (e.g. private mode) — positions just don't persist.
  }
}

// ---- render ----

export function renderStaking(el) {
  const state = {
    liveNative: null,        // { apyPct, inflationPct, avgCommissionPct, validators, epoch, fetchedAt } | null
    liveError: null,         // string | null
    liveLoading: false,
    solPrice: null,          // USD | null
    solPriceAt: null,        // timestamp | null
    solPriceError: null,     // string | null
    manualApys: loadJson(LS_MANUAL_APYS, {}), // { optionId: apyPct }
    positions: loadJson(LS_POSITIONS, []),    // [{ id, optionId, optionName, amountSol, apyPct, solPriceUsd, createdAt }]
  };

  const node = h(`
    <div>
      <h1>Staking</h1>
      <p class="lead">Compare Solana staking options and simulate rewards before you stake anything. Every live number below names its source and fetch time; anything without a live source is yours to fill in — never a guess.</p>

      <div class="notice" style="font-weight:700">Simulator only — no real staking, no on-chain execution. Nothing on this page moves real SOL or touches a wallet.</div>

      <div class="grid cols-2">
        <div class="card">
          <h2 style="margin-top:0">Staking options <button class="btn btn-ghost" id="sk-refresh" type="button">↻ Refresh live data</button></h2>
          <div id="sk-apy-status"><div class="hint">Loading live APY…</div></div>
          <div id="sk-apy-table"></div>
          <p class="hint" id="sk-apy-method"></p>
          <p class="hint">Why are LST APYs manual? The Sanctum stat API answers but returns 0.0% for mSOL / bSOL / INF (and rejects jitoSOL), Marinade's public API returns 404, Jito's endpoints are blocked, and deriving APY from CoinGecko market prices is too noisy (mSOL implied 2.8% over 30 days vs 10.2% over 365 days). Until a stable public source exists, enter the APY yourself from the provider's own page.</p>
        </div>

        <div class="card">
          <h2 style="margin-top:0">Reward simulator</h2>
          <label for="sk-amount">Amount to stake (SOL)</label>
          <input id="sk-amount" type="number" min="0" step="any" value="100">

          <label for="sk-option">Staking option</label>
          <select id="sk-option">
            ${OPTIONS.map(o => `<option value="${o.id}">${esc(o.name)} — ${esc(o.kind)}</option>`).join('')}
          </select>

          <label for="sk-apy">APY (%)</label>
          <input id="sk-apy" type="number" min="0" step="any" placeholder="e.g. 7">
          <p class="hint" id="sk-apy-note">Pick a row in the options table to prefill the APY, or type your own.</p>

          <div class="kv"><span class="k">Live SOL price</span><span class="v" id="sk-sol-price">Loading…</span></div>
          <p class="hint" id="sk-sol-note">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a></p>

          <h3 style="margin-bottom:6px">Estimated rewards (simple interest)</h3>
          <div class="kv"><span class="k">Per day</span><span class="v" id="sk-r-day">—</span></div>
          <div class="kv"><span class="k">Per week</span><span class="v" id="sk-r-week">—</span></div>
          <div class="kv"><span class="k">Per month</span><span class="v" id="sk-r-month">—</span></div>
          <div class="kv"><span class="k">Per year</span><span class="v" id="sk-r-year">—</span></div>
          <div class="kv"><span class="k">Stake value (USD)</span><span class="v" id="sk-stake-usd">—</span></div>
          <p class="hint">Assumption: simple interest — reward = amount × APY × days / 365. No compounding, no fees, no price change, no slashing. A month is counted as 30 days. Past APY does not predict future APY.</p>
          <div id="sk-sim-alerts"></div>
          <button class="btn btn-primary" id="sk-save-pos" type="button">Save simulated position</button>
        </div>
      </div>

      <div class="card" style="margin-top:16px">
        <h2 style="margin-top:0">APY comparison — same stake, every option</h2>
        <div id="sk-compare"></div>
        <p class="hint">Reward / year = stake amount × APY. Options without an APY (live or manual) show “—” instead of a made-up number.</p>
      </div>

      <div class="card" style="margin-top:16px">
        <h2 style="margin-top:0">Simulated positions (paper only)</h2>
        <div id="sk-positions"></div>
        <p class="hint">Stored only in this browser (localStorage key <code>tt_staking_v1</code>). Deleting a row removes it for good. These are notes, not stakes — no SOL is locked anywhere.</p>
      </div>
    </div>
  `);
  el.appendChild(node);

  const $ = (id) => node.querySelector('#' + id);
  const inputs = { amount: $('sk-amount'), option: $('sk-option'), apy: $('sk-apy') };
  let apyTouched = false; // true once the user types an APY by hand — live data must not overwrite it
  const out = {
    apyStatus: $('sk-apy-status'), apyTable: $('sk-apy-table'), apyMethod: $('sk-apy-method'),
    apyNote: $('sk-apy-note'), solPrice: $('sk-sol-price'), solNote: $('sk-sol-note'),
    rDay: $('sk-r-day'), rWeek: $('sk-r-week'), rMonth: $('sk-r-month'), rYear: $('sk-r-year'),
    stakeUsd: $('sk-stake-usd'), simAlerts: $('sk-sim-alerts'),
    compare: $('sk-compare'), positions: $('sk-positions'),
  };

  function effectiveApy(optionId) {
    if (optionId === 'native') {
      const manual = state.manualApys.native;
      if (Number.isFinite(manual)) return { value: manual, source: 'manual' };
      if (state.liveNative) return { value: state.liveNative.apyPct, source: state.liveNative.source === 'daily' ? 'daily' : 'live' };
      return { value: null, source: null };
    }
    const manual = state.manualApys[optionId];
    return Number.isFinite(manual) ? { value: manual, source: 'manual' } : { value: null, source: null };
  }

  // ---- options table ----
  function renderApyTable() {
    if (state.liveLoading && !state.liveNative && !state.liveError) {
      out.apyStatus.innerHTML = '<div class="hint">Loading live APY from Solana RPC…</div>';
    } else if (state.liveError && !state.liveNative) {
      out.apyStatus.innerHTML = '<div class="error">Live native APY unavailable: ' + esc(state.liveError)
        + ' — enter the APY manually below. <button class="btn btn-ghost" type="button" id="sk-retry">Retry</button></div>';
      const retry = out.apyStatus.querySelector('#sk-retry');
      if (retry) retry.addEventListener('click', loadLive);
    } else if (state.liveNative) {
      if (state.liveNative.source === 'daily') {
        out.apyStatus.innerHTML = '<div class="hint">Native APY as of ' + fmtDate(state.liveNative.fetchedAt)
          + ' · Source: Solana RPC via daily update (GitHub Actions)</div>';
      } else {
        out.apyStatus.innerHTML = '<div class="hint">Live native APY fetched ' + fmtClock(state.liveNative.fetchedAt)
          + ' · Source: Solana RPC (api.mainnet-beta.solana.com)</div>';
      }
    } else {
      out.apyStatus.innerHTML = '';
    }

    if (state.liveNative) {
      const n = state.liveNative;
      out.apyMethod.textContent = 'Native APY method: APY ≈ network inflation × (1 − stake-weighted average validator commission). '
        + 'Inflation ' + n.inflationPct.toFixed(2) + '% (epoch ' + n.epoch + ') × (1 − ' + n.avgCommissionPct.toFixed(2)
        + '%) ≈ ' + n.apyPct.toFixed(2) + '%, averaged over ' + n.validators
        + ' validators. Network average — a single validator pays more or less depending on its own commission and uptime.';
    } else {
      out.apyMethod.textContent = '';
    }

    const rows = OPTIONS.map(o => {
      const eff = effectiveApy(o.id);
      const manualVal = Number.isFinite(state.manualApys[o.id]) ? state.manualApys[o.id] : '';
      const source = o.id === 'native'
        ? (eff.source === 'live' ? 'Solana RPC (live)'
          : eff.source === 'daily' ? 'Solana RPC (daily update)'
          : eff.source === 'manual' ? 'Manual override' : 'Solana RPC (failed)')
        : 'Live APY unavailable';
      const updated = o.id === 'native' && state.liveNative
        ? (state.liveNative.source === 'daily' ? fmtDate(state.liveNative.fetchedAt) : fmtClock(state.liveNative.fetchedAt))
        : '—';
      const apyCell = eff.value !== null
        ? fmtApy(eff.value) + apyBadge(eff.source)
        : '<span class="hint">Enter APY →</span>';
      return `<tr data-option="${o.id}" style="cursor:pointer" title="Click to use in the simulator">
        <td><strong>${esc(o.name)}</strong><br><span class="hint">${esc(o.detail)}</span></td>
        <td>${apyCell}</td>
        <td>${esc(source)}</td>
        <td>${esc(updated)}</td>
        <td><input type="number" min="0" step="any" data-manual-apy="${o.id}" value="${manualVal}"
          placeholder="${o.id === 'native' && state.liveNative ? fmtApy(state.liveNative.apyPct) : 'APY %'}" style="width:90px" aria-label="Manual APY for ${esc(o.name)}"></td>
      </tr>`;
    }).join('');

    out.apyTable.innerHTML = `<table>
      <thead><tr><th>Option</th><th>APY</th><th>Source</th><th>Updated</th><th>Manual APY (%)</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="hint">Click a row to load it into the simulator. LST rows have no live APY — type the APY from the provider's own page and it is used everywhere below.</p>`;

    out.apyTable.querySelectorAll('tr[data-option]').forEach(tr => {
      tr.addEventListener('click', (e) => {
        if (e.target.matches('input')) return;
        selectOption(tr.dataset.option, true);
      });
    });
    out.apyTable.querySelectorAll('input[data-manual-apy]').forEach(inp => {
      inp.addEventListener('click', (e) => e.stopPropagation());
      inp.addEventListener('input', () => {
        const id = inp.dataset.manualApy;
        const v = parseFloat(String(inp.value).replace(/,/g, ''));
        if (Number.isFinite(v) && v >= 0) state.manualApys[id] = v;
        else delete state.manualApys[id];
        saveJson(LS_MANUAL_APYS, state.manualApys);
        // Update this row's cells in place — never rebuild the table here,
        // or the input being typed in would lose focus on every keystroke.
        const tr = inp.closest('tr[data-option]');
        if (tr) {
          const eff = effectiveApy(id);
          tr.children[1].innerHTML = eff.value !== null
            ? fmtApy(eff.value) + apyBadge(eff.source)
            : '<span class="hint">Enter APY →</span>';
          if (id === 'native') {
            tr.children[2].textContent = eff.source === 'live' ? 'Solana RPC (live)'
              : eff.source === 'daily' ? 'Solana RPC (daily update)'
              : eff.source === 'manual' ? 'Manual override' : 'Solana RPC (failed)';
          }
        }
        renderCompare();
        if (inputs.option.value === id) {
          const eff = effectiveApy(id);
          if (eff.value !== null) inputs.apy.value = String(eff.value);
        }
        recompute();
      });
    });
  }

  // ---- simulator ----
  function selectOption(optionId, prefillApy) {
    inputs.option.value = optionId;
    if (prefillApy) {
      const eff = effectiveApy(optionId);
      inputs.apy.value = eff.value !== null ? String(eff.value) : '';
      out.apyNote.textContent = eff.value !== null
        ? 'APY prefilled from the ' + (eff.source === 'live' ? 'live' : eff.source === 'daily' ? 'daily-updated' : 'manual') + ' value for ' + OPTIONS.find(o => o.id === optionId).name + '. Edit it if you disagree.'
        : 'No live APY for this option — enter the APY manually (check the provider’s own page).';
    }
    recompute();
  }

  function recompute() {
    const amount = numVal(inputs.amount);
    const apy = numVal(inputs.apy);
    const price = state.solPrice;
    const r = calcRewards({ amountSol: amount, apyPct: apy, solPriceUsd: price });

    const usd = (sol, usdVal) => sol === null ? '—'
      : fmtSol(sol, 4) + (usdVal === null ? '' : ' (' + fmt.usd(usdVal) + ')');
    out.rDay.textContent = usd(r.perDay, r.perDayUsd);
    out.rWeek.textContent = usd(r.perWeek, r.perWeekUsd);
    out.rMonth.textContent = usd(r.perMonth, r.perMonthUsd);
    out.rYear.textContent = usd(r.perYear, r.perYearUsd);
    out.stakeUsd.textContent = (Number.isFinite(amount) && amount > 0 && price > 0)
      ? fmt.usd(amount * price) + ' @ ' + fmt.price(price) + ' / SOL'
      : (price === null ? '— (SOL price unavailable)' : '—');

    const alerts = [];
    if (Number.isFinite(apy) && apy > 50) {
      alerts.push({ cls: 'notice', text: 'Unusually high APY (over 50%) — double-check the number before trusting the result.' });
    }
    if (Number.isFinite(amount) && amount > 0 && !Number.isFinite(apy)) {
      alerts.push({ cls: 'notice', text: 'Enter an APY to see estimated rewards.' });
    }
    out.simAlerts.innerHTML = alerts.map(a =>
      '<div class="' + a.cls + '">' + esc(a.text) + '</div>').join('');

    renderCompare();
  }

  function renderCompare() {
    const amount = numVal(inputs.amount);
    const rows = OPTIONS.map(o => {
      const eff = effectiveApy(o.id);
      const rewardYear = (Number.isFinite(amount) && amount > 0 && eff.value !== null)
        ? amount * eff.value / 100 : null;
      return `<tr>
        <td><strong>${esc(o.name)}</strong> <span class="hint">${esc(o.kind)}</span></td>
        <td>${eff.value !== null ? fmtApy(eff.value) + apyBadge(eff.source) : '—'}</td>
        <td>${rewardYear === null ? '—' : fmtSol(rewardYear, 4)
          + (state.solPrice > 0 ? ' (' + fmt.usd(rewardYear * state.solPrice) + ')' : '')}</td>
      </tr>`;
    }).join('');
    out.compare.innerHTML = (Number.isFinite(amount) && amount > 0)
      ? `<table><thead><tr><th>Option</th><th>APY</th><th>Reward / year for ${fmtSol(amount, 2)}</th></tr></thead><tbody>${rows}</tbody></table>`
      : '<p class="hint">Enter a stake amount above to compare options.</p>';
  }

  // ---- simulated positions ----
  function renderPositions() {
    if (state.positions.length === 0) {
      out.positions.innerHTML = '<p class="hint">No simulated positions yet. Run the simulator above and press “Save simulated position”.</p>';
      return;
    }
    const rows = state.positions.map(p => {
      const rewardYear = p.amountSol * p.apyPct / 100;
      return `<tr>
        <td><strong>${esc(p.optionName)}</strong></td>
        <td>${fmtSol(p.amountSol, 4)}</td>
        <td>${fmtApy(p.apyPct)}</td>
        <td>${fmtSol(rewardYear, 4)}${p.solPriceUsd > 0 ? ' (' + fmt.usd(rewardYear * p.solPriceUsd) + ')' : ''}</td>
        <td>${p.solPriceUsd > 0 ? fmt.price(p.solPriceUsd) + ' / SOL' : '—'}</td>
        <td>${esc(new Date(p.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}</td>
        <td><button class="btn btn-danger" type="button" data-del-pos="${esc(p.id)}">Delete</button></td>
      </tr>`;
    }).join('');
    out.positions.innerHTML = `<table>
      <thead><tr><th>Option</th><th>Amount</th><th>APY</th><th>Est. reward / year</th><th>SOL price at save</th><th>Saved</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
    out.positions.querySelectorAll('[data-del-pos]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.positions = state.positions.filter(p => p.id !== btn.dataset.delPos);
        saveJson(LS_POSITIONS, state.positions);
        renderPositions();
      });
    });
  }

  $('sk-save-pos').addEventListener('click', () => {
    const amount = numVal(inputs.amount);
    const apy = numVal(inputs.apy);
    const optionId = inputs.option.value;
    const option = OPTIONS.find(o => o.id === optionId) || OPTIONS[0];
    if (!(amount > 0)) {
      out.simAlerts.innerHTML = '<div class="error">Enter a stake amount above 0 SOL first.</div>';
      return;
    }
    if (!Number.isFinite(apy) || apy < 0) {
      out.simAlerts.innerHTML = '<div class="error">Enter an APY first (prefill it from the options table or type your own).</div>';
      return;
    }
    state.positions.unshift({
      id: 'pos-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36),
      optionId, optionName: option.name,
      amountSol: amount, apyPct: apy,
      solPriceUsd: state.solPrice, createdAt: Date.now(),
    });
    saveJson(LS_POSITIONS, state.positions);
    renderPositions();
    out.simAlerts.innerHTML = '<div class="notice">Simulated position saved (paper only — no SOL staked).</div>';
  });

  // ---- live data ----
  async function loadLive() {
    state.liveLoading = true;
    state.liveError = null;
    renderApyTable();
    // 1) Daily snapshot (GitHub Actions) — same-origin file, no CORS issue.
    const daily = await loadDailyApy();
    if (daily) {
      state.liveNative = daily;
      state.liveLoading = false;
      renderApyTable();
      if (inputs.option.value === 'native' && !apyTouched) {
        inputs.apy.value = String(daily.apyPct);
        out.apyNote.textContent = 'APY prefilled from the daily-updated value for Native staking. Edit it if you disagree.';
      }
      recompute();
      return;
    }
    // 2) Live RPC attempt (fails from browsers — public RPC refuses Origin
    //    headers — but works in some non-browser contexts).
    try {
      const [inflation, voteAccounts] = await Promise.all([
        rpc('getInflationRate'),
        rpc('getVoteAccounts'),
      ]);
      const calc = calcNativeApy(inflation?.total, voteAccounts?.current);
      if (!calc) throw new Error('unexpected RPC response shape');
      state.liveNative = {
        ...calc,
        epoch: inflation.epoch ?? null,
        fetchedAt: Date.now(),
        source: 'live',
      };
    } catch (e) {
      // The public Solana RPC (api.mainnet-beta.solana.com) refuses requests
      // sent from a browser — it answers HTTP 200 with JSON-RPC error 403
      // "Access forbidden" (verified 3 Dec 2026, with and without an Origin
      // header; plain curl without a browser User-Agent works). No no-key
      // CORS-friendly mainnet RPC was found, so a live native APY cannot
      // load from a browser at all; the honest fallback is manual APY.
      const m = e.message || 'fetch failed';
      state.liveError = m.includes('Access forbidden')
        ? 'the public Solana RPC refuses browser requests (Access forbidden)'
        : m;
    } finally {
      state.liveLoading = false;
    }
    renderApyTable();
    // Prefill the simulator with the fresh live native APY, unless the
    // user already typed their own APY or switched away from Native.
    if (state.liveNative && inputs.option.value === 'native' && !apyTouched) {
      inputs.apy.value = String(state.liveNative.apyPct);
      out.apyNote.textContent = 'APY prefilled from the live value for Native staking. Edit it if you disagree.';
    }
    recompute();
  }

  async function loadSolPrice() {
    out.solPrice.textContent = 'Loading…';
    try {
      const data = await cg('/simple/price', { ids: 'solana', vs_currencies: 'usd' });
      const price = data?.solana?.usd;
      if (price === null || price === undefined || !Number.isFinite(Number(price)) || Number(price) <= 0) {
        throw new Error('no price in response');
      }
      state.solPrice = Number(price);
      state.solPriceAt = Date.now();
      state.solPriceError = null;
      out.solPrice.textContent = fmt.price(state.solPrice) + ' / SOL';
      out.solNote.innerHTML = 'Live price from CoinGecko · fetched ' + fmtClock(state.solPriceAt) + ' · ' + ATTRIB_HTML;
    } catch (e) {
      state.solPrice = null;
      state.solPriceError = e.message || 'fetch failed';
      out.solPrice.textContent = 'Unavailable';
      out.solNote.innerHTML = 'SOL price unavailable (' + esc(state.solPriceError) + ') — rewards are shown in SOL only. ' + ATTRIB_HTML;
    }
    recompute();
  }

  $('sk-refresh').addEventListener('click', () => { loadLive(); loadSolPrice(); });
  inputs.option.addEventListener('change', () => selectOption(inputs.option.value, true));
  inputs.apy.addEventListener('input', () => { apyTouched = true; });
  Object.values(inputs).forEach(i => i.addEventListener('input', recompute));

  renderApyTable();
  renderPositions();
  loadLive();
  loadSolPrice();
  selectOption('native', true);
  recompute();
}
