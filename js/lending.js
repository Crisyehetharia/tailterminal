// Lending & Borrow — live Kamino rates + paper-only borrow simulator.
// No real borrowing, no on-chain execution: every position saved here is a
// simulation stored in localStorage only.
// Live rates: Kamino public REST API (https://api.kamino.finance, no key).
//   GET /v2/kamino-market -> primary market pubkey
//   GET /kamino-market/{pubkey}/reserves/metrics -> supplyApy / borrowApy
//     (decimals), totalSupplyUsd, totalBorrowUsd, maxLtv per reserve.
// MarginFi has NO verified public REST endpoint for rates (verified 2 Dec
// 2026: api.marginfi.com unreachable from this VM; official docs serve rates
// via the TypeScript SDK / on-chain reads only), so MarginFi is shown as
// unavailable and its APY must be entered manually in the simulator.
// Collateral prices: CoinGecko /simple/price — "Powered by CoinGecko API".
import { cg, fmt, el, esc, ATTRIB_HTML } from './api.js';

const KAMINO_BASE = 'https://api.kamino.finance';
const STORE_KEY = 'tt_lending_v1';
// Assets shown in the rates table (dedupe: keep the largest reserve per token).
const RATE_ASSETS = ['SOL', 'USDC', 'USDT', 'USDS', 'PYUSD', 'JLP'];
// Collateral choices in the simulator + their CoinGecko ids.
const COLLATERAL = {
  SOL: { id: 'solana', label: 'SOL' },
  USDC: { id: 'usd-coin', label: 'USDC' },
  USDT: { id: 'tether', label: 'USDT' },
};

// Pure calculation, exported for testing. All inputs are numbers.
// Returns nulls where the inputs cannot produce a valid result.
export function calcLending({ qty, price, ltvPct, liqPct, borrowUsd, borrowApyPct, days }) {
  const out = {
    collateralValue: null, maxBorrow: null, healthFactor: null,
    liquidationPrice: null, interest: null, totalRepay: null,
  };
  if (!(qty > 0) || !(price > 0)) return out;
  out.collateralValue = qty * price;
  if (!(ltvPct > 0)) return out;
  out.maxBorrow = out.collateralValue * ltvPct / 100;
  if (!(liqPct > 0)) return out;
  if (borrowUsd > 0) {
    out.healthFactor = (out.collateralValue * liqPct / 100) / borrowUsd;
    out.liquidationPrice = borrowUsd / (qty * liqPct / 100);
  }
  if (borrowUsd > 0 && borrowApyPct >= 0 && days > 0) {
    out.interest = borrowUsd * borrowApyPct / 100 * days / 365;
    out.totalRepay = borrowUsd + out.interest;
  }
  return out;
}

function numVal(input) {
  const v = parseFloat(String(input.value).replace(/,/g, ''));
  return Number.isFinite(v) ? v : NaN;
}

function fmtUnits(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  if (Math.abs(n) >= 1) return Number(n).toLocaleString('en-US', { maximumFractionDigits: 4 });
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 });
}

function fmtApy(decimal) {
  if (decimal === null || decimal === undefined || Number.isNaN(Number(decimal))) return '—';
  return (Number(decimal) * 100).toFixed(2) + '%';
}

function loadPositions() {
  try {
    const list = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function savePositions(list) {
  localStorage.setItem(STORE_KEY, JSON.stringify(list));
}

export function renderLending(root) {
  const node = el(`
    <div>
      <h1>Lending &amp; Borrow</h1>
      <p class="lead">Compare live lending rates on Solana, then simulate a borrow against collateral. This is a paper-only simulator — no real borrowing, no on-chain execution.</p>
      <div class="notice" style="margin-bottom:16px"><strong>Simulator only — no real borrowing, no on-chain execution.</strong> Nothing here moves funds or signs a transaction. Saved positions are simulations stored in your browser only.</div>

      <div class="card">
        <h2 style="margin-top:0">Live lending rates — Kamino</h2>
        <div id="ln-rates-body">
          <p class="hint">Loading live rates from Kamino…</p>
        </div>
        <p id="ln-rates-source" class="hint"></p>
        <p class="hint">Click a row to use that asset's borrow APY in the simulator below. Rates change with utilization and are not guaranteed.</p>
        <div class="notice" id="ln-marginfi-note">MarginFi rates are not shown: MarginFi has no public REST endpoint for lending rates — its official docs serve rates through the TypeScript SDK / on-chain reads only (api.marginfi.com was unreachable when verified on 2 Dec 2026). To simulate a MarginFi borrow, enter its APY manually in the simulator.</div>
        <p style="margin-top:10px"><button class="btn" id="ln-refresh-rates" type="button">Refresh rates</button></p>
      </div>

      <div class="grid cols-2" style="margin-top:16px">
        <div class="card">
          <h2 style="margin-top:0">Borrow simulator</h2>

          <label for="ln-collateral">Collateral asset</label>
          <select id="ln-collateral">
            <option value="SOL" selected>SOL</option>
            <option value="USDC">USDC</option>
            <option value="USDT">USDT</option>
          </select>

          <div class="form-row">
            <div>
              <label for="ln-qty">Collateral amount</label>
              <input id="ln-qty" type="number" min="0" step="any" value="10">
            </div>
            <div>
              <label for="ln-price">Collateral price (USD) <span id="ln-live-badge" class="badge" style="display:none">Live price</span></label>
              <input id="ln-price" type="number" min="0" step="any" placeholder="e.g. 72.00">
            </div>
          </div>
          <p id="ln-price-note" class="hint">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a></p>

          <div class="form-row">
            <div>
              <label for="ln-ltv">Max LTV (%)</label>
              <input id="ln-ltv" type="number" min="0" max="100" step="any" value="75">
            </div>
            <div>
              <label for="ln-liq">Liquidation threshold (%)</label>
              <input id="ln-liq" type="number" min="0" max="100" step="any" value="80">
            </div>
          </div>

          <div class="form-row">
            <div>
              <label for="ln-borrow">Amount to borrow (USD)</label>
              <input id="ln-borrow" type="number" min="0" step="any" placeholder="e.g. 540">
            </div>
            <div>
              <label for="ln-apy">Borrow APY (%)</label>
              <input id="ln-apy" type="number" min="0" step="any" placeholder="e.g. 5.80">
            </div>
          </div>
          <p id="ln-apy-note" class="hint">Enter manually, or click a row in the rates table above to prefill it.</p>
          <p><button class="btn btn-ghost" id="ln-use-max" type="button">Use max borrow</button></p>

          <label for="ln-days">Loan duration (days)</label>
          <input id="ln-days" type="number" min="0" step="any" value="30">

          <p style="margin-top:12px"><button class="btn btn-primary" id="ln-save-pos" type="button">Save simulated position</button></p>
        </div>

        <div class="card">
          <h2 style="margin-top:0">Simulation result</h2>
          <div id="ln-alerts"></div>
          <div class="kv"><span class="k">Collateral value</span><span class="v" id="ln-coll-value">—</span></div>
          <div class="kv"><span class="k">Max borrow (LTV)</span><span class="v" id="ln-max-borrow">—</span></div>
          <div class="kv"><span class="k">Amount borrowed</span><span class="v" id="ln-borrowed">—</span></div>
          <div class="kv"><span class="k">Health factor</span><span class="v" id="ln-hf">—</span></div>
          <div class="kv"><span class="k">Liquidation price of collateral</span><span class="v" id="ln-liq-price">—</span></div>
          <div class="kv"><span class="k">Interest over period</span><span class="v" id="ln-interest">—</span></div>
          <div class="kv"><span class="k">Total to repay (borrow + interest)</span><span class="v" id="ln-repay">—</span></div>
          <p class="hint" style="margin-top:14px">Formulas: collateral value = qty × price · max borrow = collateral value × LTV · health factor = (collateral value × liquidation threshold) / borrowed · liquidation price = borrowed / (qty × liquidation threshold) · interest = borrowed × APY × days / 365</p>
          <p class="hint">Health factor below 1 means the position would already be liquidatable. Below 1.2 is high liquidation risk; 2 or above is safer. Simple interest only — real protocols accrue interest continuously and charge fees.</p>
        </div>
      </div>

      <div class="card" style="margin-top:16px">
        <h2 style="margin-top:0">Saved simulated positions</h2>
        <p class="hint">Simulator only — no real borrowing, no on-chain execution. Stored in your browser (localStorage key <code>tt_lending_v1</code>).</p>
        <div id="ln-positions"></div>
      </div>
    </div>
  `);
  root.appendChild(node);

  const $ = (id) => node.querySelector('#' + id);
  const ratesBody = $('ln-rates-body');
  const ratesSource = $('ln-rates-source');
  const inputs = {
    collateral: $('ln-collateral'), qty: $('ln-qty'), price: $('ln-price'),
    ltv: $('ln-ltv'), liq: $('ln-liq'), borrow: $('ln-borrow'),
    apy: $('ln-apy'), days: $('ln-days'),
  };
  const out = {
    collValue: $('ln-coll-value'), maxBorrow: $('ln-max-borrow'), borrowed: $('ln-borrowed'),
    hf: $('ln-hf'), liqPrice: $('ln-liq-price'), interest: $('ln-interest'),
    repay: $('ln-repay'), alerts: $('ln-alerts'),
    liveBadge: $('ln-live-badge'), priceNote: $('ln-price-note'), apyNote: $('ln-apy-note'),
    positions: $('ln-positions'),
  };

  let priceTouched = false;
  let apyTouched = false;
  let currentCalc = null;
  inputs.price.addEventListener('input', () => { priceTouched = true; });
  inputs.apy.addEventListener('input', () => { apyTouched = true; });

  // ---- live Kamino rates ----
  async function loadRates() {
    ratesBody.innerHTML = '<p class="hint">Loading live rates from Kamino…</p>';
    ratesSource.textContent = '';
    try {
      const marketsRes = await fetch(KAMINO_BASE + '/v2/kamino-market');
      if (!marketsRes.ok) throw new Error('Kamino API error ' + marketsRes.status);
      const markets = await marketsRes.json();
      const primary = markets.find(m => m.isPrimary) || markets[0];
      if (!primary?.lendingMarket) throw new Error('No Kamino lending market found');
      const metricsRes = await fetch(
        KAMINO_BASE + '/kamino-market/' + primary.lendingMarket + '/reserves/metrics');
      if (!metricsRes.ok) throw new Error('Kamino API error ' + metricsRes.status);
      const reserves = await metricsRes.json();
      if (!Array.isArray(reserves) || reserves.length === 0) throw new Error('Empty reserves response');

      // Dedupe: one row per asset — keep the reserve with the largest supply.
      const best = new Map();
      for (const r of reserves) {
        const sym = r.liquidityToken;
        if (!RATE_ASSETS.includes(sym)) continue;
        const supply = parseFloat(r.totalSupplyUsd) || 0;
        if (!best.has(sym) || supply > (parseFloat(best.get(sym).totalSupplyUsd) || 0)) {
          best.set(sym, r);
        }
      }
      const rows = [...best.values()]
        .sort((a, b) => (parseFloat(b.totalSupplyUsd) || 0) - (parseFloat(a.totalSupplyUsd) || 0));
      if (rows.length === 0) throw new Error('No matching reserves in Kamino response');

      const fetchedAt = new Date();
      ratesBody.innerHTML = '<table><thead><tr><th>Protocol</th><th>Asset</th><th>Supply APY</th><th>Borrow APY</th><th>Utilization</th><th>Total supplied</th></tr></thead><tbody>' +
        rows.map(r => {
          const supply = parseFloat(r.totalSupplyUsd) || 0;
          const borrowed = parseFloat(r.totalBorrowUsd) || 0;
          const util = supply > 0 ? borrowed / supply * 100 : null;
          return '<tr class="ln-rate-row" data-symbol="' + esc(r.liquidityToken) + '" data-borrow-apy="' +
            esc((Number(r.borrowApy) * 100).toFixed(2)) + '" style="cursor:pointer" title="Click to use this borrow APY in the simulator">' +
            '<td>Kamino</td><td>' + esc(r.liquidityToken) + '</td>' +
            '<td>' + esc(fmtApy(r.supplyApy)) + '</td>' +
            '<td>' + esc(fmtApy(r.borrowApy)) + '</td>' +
            '<td>' + (util === null ? '—' : util.toFixed(1) + '%') + '</td>' +
            '<td>' + esc(fmt.usd(supply)) + '</td></tr>';
        }).join('') + '</tbody></table>';
      ratesSource.textContent = 'Source: Kamino public API (api.kamino.finance, ' +
        esc(primary.name) + ') · fetched ' + fetchedAt.toLocaleString('en-US') +
        ' · APYs are decimals converted to %; utilization = borrowed / supplied.';
      ratesBody.querySelectorAll('.ln-rate-row').forEach(tr => {
        tr.addEventListener('click', () => {
          inputs.apy.value = tr.dataset.borrowApy;
          apyTouched = true;
          out.apyNote.textContent = 'Borrow APY prefilled from Kamino ' + tr.dataset.symbol +
            ' — ' + tr.dataset.borrowApy + '% (live rate, fetched ' +
            new Date().toLocaleTimeString('en-US') + '). You can still edit it.';
          recompute();
        });
      });
    } catch (e) {
      ratesBody.innerHTML = '<div class="error">Live rates unavailable — Kamino API could not be reached (' +
        esc(e.message) + '). The simulator below still works with a manually entered borrow APY.</div>';
      ratesSource.textContent = 'Source attempted: Kamino public API (api.kamino.finance) · ' +
        new Date().toLocaleString('en-US') + ' · no rates shown, no mock data used.';
    }
  }
  $('ln-refresh-rates').addEventListener('click', loadRates);

  // ---- live collateral price from CoinGecko ----
  async function prefillPrice() {
    const asset = inputs.collateral.value;
    const cgId = COLLATERAL[asset]?.id;
    if (!cgId) return;
    out.liveBadge.style.display = 'none';
    out.priceNote.innerHTML = 'Fetching live price… ' + ATTRIB_HTML;
    try {
      const data = await cg('/simple/price', { ids: cgId, vs_currencies: 'usd' });
      const price = data?.[cgId]?.usd ?? null;
      if (price !== null && Number.isFinite(price) && price > 0 && !priceTouched) {
        inputs.price.value = String(price);
        out.liveBadge.style.display = '';
        out.priceNote.innerHTML = 'Live price from CoinGecko · fetched ' +
          new Date().toLocaleTimeString('en-US') + ' · ' + ATTRIB_HTML;
        recompute();
      } else if (price === null) {
        out.priceNote.innerHTML = 'Live price unavailable — enter the price manually. ' + ATTRIB_HTML;
      }
    } catch {
      out.priceNote.innerHTML = 'Live price unavailable — enter the price manually. ' + ATTRIB_HTML;
    }
  }

  inputs.collateral.addEventListener('change', () => {
    priceTouched = false;
    prefillPrice();
    recompute();
  });

  // ---- simulator ----
  function recompute() {
    const qty = numVal(inputs.qty);
    const price = numVal(inputs.price);
    const ltvPct = numVal(inputs.ltv);
    const liqPct = numVal(inputs.liq);
    const borrowUsd = numVal(inputs.borrow);
    const apyPct = numVal(inputs.apy);
    const days = numVal(inputs.days);
    const r = calcLending({
      qty, price, ltvPct, liqPct,
      borrowUsd: Number.isFinite(borrowUsd) ? borrowUsd : 0,
      borrowApyPct: Number.isFinite(apyPct) ? apyPct : NaN,
      days: Number.isFinite(days) ? days : NaN,
    });
    currentCalc = { qty, price, ltvPct, liqPct, borrowUsd, apyPct, days, ...r };

    out.collValue.textContent = r.collateralValue === null ? '—' : fmt.usd(r.collateralValue);
    out.maxBorrow.textContent = r.maxBorrow === null ? '—' : fmt.usd(r.maxBorrow);
    out.borrowed.textContent = (borrowUsd > 0) ? fmt.usd(borrowUsd) : '—';
    out.hf.textContent = r.healthFactor === null ? '—' : r.healthFactor.toFixed(3);
    out.liqPrice.textContent = r.liquidationPrice === null ? '—' : fmt.price(r.liquidationPrice);
    out.interest.textContent = r.interest === null ? '—' : fmt.usd(r.interest);
    out.repay.textContent = r.totalRepay === null ? '—' : fmt.usd(r.totalRepay);

    const alerts = [];
    if (Number.isFinite(borrowUsd) && borrowUsd > 0 && r.maxBorrow !== null && borrowUsd > r.maxBorrow) {
      alerts.push({ cls: 'error', text: 'Borrow amount exceeds the max borrow at this LTV (' + fmt.usd(r.maxBorrow) + '). Lower the amount or raise the collateral.' });
    }
    if (r.healthFactor !== null && r.healthFactor < 1) {
      alerts.push({ cls: 'error', text: 'Health factor below 1 — this position would already be liquidatable. Reduce the borrow amount.' });
    } else if (r.healthFactor !== null && r.healthFactor < 1.2) {
      alerts.push({ cls: 'error', text: 'Liquidation risk — health factor ' + r.healthFactor.toFixed(2) + ' is below 1.2. A small price drop liquidates the collateral.' });
    } else if (r.healthFactor !== null && r.healthFactor >= 2) {
      alerts.push({ cls: 'notice', text: 'Safer — health factor ' + r.healthFactor.toFixed(2) + ' is 2 or above.' });
    }
    if (Number.isFinite(ltvPct) && Number.isFinite(liqPct) && ltvPct >= liqPct) {
      alerts.push({ cls: 'error', text: 'Max LTV must be below the liquidation threshold, or the loan is liquidatable immediately.' });
    }
    out.alerts.innerHTML = alerts.map(a =>
      '<div class="' + a.cls + '">' + esc(a.text) + '</div>').join('');
  }

  Object.values(inputs).forEach(i => i.addEventListener('input', recompute));

  $('ln-use-max').addEventListener('click', () => {
    if (currentCalc?.maxBorrow !== null && currentCalc?.maxBorrow !== undefined) {
      inputs.borrow.value = String(Math.floor(currentCalc.maxBorrow * 100) / 100);
      recompute();
    }
  });

  // ---- saved simulated positions ----
  function renderPositions() {
    const list = loadPositions();
    if (list.length === 0) {
      out.positions.innerHTML = '<p class="hint">No simulated positions saved yet.</p>';
      return;
    }
    out.positions.innerHTML = '<table><thead><tr><th>Saved</th><th>Collateral</th><th>Borrowed</th><th>APY</th><th>Days</th><th>Health factor</th><th>Liq. price</th><th>Interest</th><th></th></tr></thead><tbody>' +
      list.map((p, i) =>
        '<tr><td>' + esc(new Date(p.savedAt).toLocaleString('en-US')) + '</td>' +
        '<td>' + esc(fmtUnits(p.qty)) + ' ' + esc(p.asset) + ' @ ' + esc(fmt.price(p.price)) + '</td>' +
        '<td>' + esc(fmt.usd(p.borrowUsd)) + '</td>' +
        '<td>' + esc(fmtApy((p.apyPct ?? 0) / 100)) + '</td>' +
        '<td>' + esc(String(p.days)) + '</td>' +
        '<td>' + (p.healthFactor === null ? '—' : esc(Number(p.healthFactor).toFixed(3))) + '</td>' +
        '<td>' + (p.liquidationPrice === null ? '—' : esc(fmt.price(p.liquidationPrice))) + '</td>' +
        '<td>' + (p.interest === null ? '—' : esc(fmt.usd(p.interest))) + '</td>' +
        '<td><button class="btn btn-danger" type="button" data-del="' + i + '">Delete</button></td></tr>'
      ).join('') + '</tbody></table>';
    out.positions.querySelectorAll('[data-del]').forEach(btn => {
      btn.addEventListener('click', () => {
        const list2 = loadPositions();
        list2.splice(Number(btn.dataset.del), 1);
        savePositions(list2);
        renderPositions();
      });
    });
  }

  $('ln-save-pos').addEventListener('click', () => {
    recompute();
    const c = currentCalc;
    if (!c || c.collateralValue === null || !(c.borrowUsd > 0)) {
      out.alerts.innerHTML = '<div class="error">Enter a valid collateral amount, price, and borrow amount before saving a simulated position.</div>';
      return;
    }
    const list = loadPositions();
    list.unshift({
      asset: inputs.collateral.value, qty: c.qty, price: c.price,
      ltvPct: c.ltvPct, liqPct: c.liqPct, borrowUsd: c.borrowUsd,
      apyPct: Number.isFinite(c.apyPct) ? c.apyPct : null, days: Number.isFinite(c.days) ? c.days : null,
      healthFactor: c.healthFactor, liquidationPrice: c.liquidationPrice,
      interest: c.interest, totalRepay: c.totalRepay, savedAt: Date.now(),
    });
    savePositions(list);
    renderPositions();
  });

  loadRates();
  prefillPrice();
  renderPositions();
  recompute();
}
