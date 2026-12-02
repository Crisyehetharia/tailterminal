// Position Sizing calculator — pure deterministic math, no mock numbers.
// size = dollar risk / |entry − stop|
// dollar risk = account size × risk per trade
// notional = size × entry
// risk:reward = |take-profit − entry| / |entry − stop|
import { cg, fmt, el, esc, ATTRIB_HTML } from './api.js';

// Pure calculation, exported for testing. All inputs are numbers (USD / %).
// Returns nulls where the inputs cannot produce a valid result.
export function calcSizing({ account, riskPct, entry, stop, tp }) {
  const out = {
    dollarRisk: null, stopDist: null, stopDistPct: null,
    sizeUnits: null, notional: null, rr: null,
    potentialProfit: null, potentialLoss: null,
  };
  if (!(account > 0) || !(riskPct > 0)) return out;
  out.dollarRisk = account * riskPct / 100;
  if (!(entry > 0) || !(stop > 0)) return out;
  out.stopDist = Math.abs(entry - stop);
  if (out.stopDist === 0) return out;
  out.stopDistPct = out.stopDist / entry * 100;
  out.sizeUnits = out.dollarRisk / out.stopDist;
  out.notional = out.sizeUnits * entry;
  out.potentialLoss = out.sizeUnits * out.stopDist; // == dollarRisk
  if (tp > 0) {
    const rewardDist = Math.abs(tp - entry);
    out.rr = rewardDist / out.stopDist;
    out.potentialProfit = out.sizeUnits * rewardDist;
  }
  return out;
}

function fmtUnits(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  if (Math.abs(n) >= 1e6) return Number(n).toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (Math.abs(n) >= 1) return Number(n).toLocaleString('en-US', { maximumFractionDigits: 4 });
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 });
}

function numVal(input) {
  const v = parseFloat(String(input.value).replace(/,/g, ''));
  return Number.isFinite(v) ? v : NaN;
}

export function renderSizing(root) {
  const sel = window.TT?.selected;
  const defaultSymbol = sel?.symbol || '';

  const node = el(`
    <div>
      <h1>Position Sizing</h1>
      <p class="lead">Size every trade from the risk you are willing to take — never from a guess. All values below are calculated live from your inputs.</p>

      <div class="grid cols-2">
        <div class="card">
          <h2 style="margin-top:0">Trade setup</h2>
          <label for="sz-symbol">Token symbol</label>
          <input id="sz-symbol" type="text" value="${esc(defaultSymbol)}" placeholder="e.g. SOL" autocomplete="off">

          <div class="form-row">
            <div>
              <label for="sz-account">Account size (USD)</label>
              <input id="sz-account" type="number" min="0" step="any" value="10000">
            </div>
            <div>
              <label for="sz-risk">Risk per trade (%)</label>
              <input id="sz-risk" type="number" min="0" step="any" value="1">
            </div>
          </div>

          <label for="sz-entry">Entry price (USD) <span id="sz-live-badge" class="badge" style="display:none">Live price</span></label>
          <input id="sz-entry" type="number" min="0" step="any" placeholder="e.g. 10.00">
          <p id="sz-entry-note" class="hint">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a></p>

          <div class="form-row">
            <div>
              <label for="sz-stop">Stop-loss price (USD)</label>
              <input id="sz-stop" type="number" min="0" step="any" placeholder="e.g. 9.00">
            </div>
            <div>
              <label for="sz-tp">Take-profit price (USD, optional)</label>
              <input id="sz-tp" type="number" min="0" step="any" placeholder="e.g. 12.00">
            </div>
          </div>
          <p class="hint">Long only: the stop-loss must sit below the entry price.</p>
        </div>

        <div class="card">
          <h2 style="margin-top:0">Result</h2>
          <div id="sz-alerts"></div>
          <div class="kv"><span class="k">Dollar risk</span><span class="v" id="sz-dollar-risk">—</span></div>
          <div class="kv"><span class="k">Entry → stop distance</span><span class="v" id="sz-stop-dist">—</span></div>
          <div class="kv"><span class="k">Position size</span><span class="v" id="sz-size">—</span></div>
          <div class="kv"><span class="k">Position size (USD / notional)</span><span class="v" id="sz-notional">—</span></div>
          <div class="kv"><span class="k">Position as % of account</span><span class="v" id="sz-acct-pct">—</span></div>
          <div class="kv"><span class="k">Risk : reward</span><span class="v" id="sz-rr">—</span></div>
          <div class="kv"><span class="k">Potential profit (at take-profit)</span><span class="v up" id="sz-profit">—</span></div>
          <div class="kv"><span class="k">Potential loss (at stop-loss)</span><span class="v down" id="sz-loss">—</span></div>
          <p class="hint" style="margin-top:14px">Formula: size = dollar risk / |entry − stop| · dollar risk = account size × risk % · notional = size × entry · risk:reward = |take-profit − entry| / |entry − stop|</p>
        </div>
      </div>
    </div>
  `);
  root.appendChild(node);

  const $ = (id) => node.querySelector('#' + id);
  const inputs = {
    symbol: $('sz-symbol'), account: $('sz-account'), risk: $('sz-risk'),
    entry: $('sz-entry'), stop: $('sz-stop'), tp: $('sz-tp'),
  };
  const out = {
    dollarRisk: $('sz-dollar-risk'), stopDist: $('sz-stop-dist'), size: $('sz-size'),
    notional: $('sz-notional'), acctPct: $('sz-acct-pct'), rr: $('sz-rr'),
    profit: $('sz-profit'), loss: $('sz-loss'), alerts: $('sz-alerts'),
    liveBadge: $('sz-live-badge'), entryNote: $('sz-entry-note'),
  };

  let entryTouched = false;
  inputs.entry.addEventListener('input', () => { entryTouched = true; });

  function recompute() {
    const account = numVal(inputs.account);
    const riskPct = numVal(inputs.risk);
    const entry = numVal(inputs.entry);
    const stop = numVal(inputs.stop);
    const tp = numVal(inputs.tp);
    const symbol = inputs.symbol.value.trim().toUpperCase() || '—';
    const r = calcSizing({ account, riskPct, entry, stop, tp: Number.isFinite(tp) ? tp : null });

    out.dollarRisk.textContent = r.dollarRisk === null ? '—' : fmt.usd(r.dollarRisk);
    out.stopDist.textContent = r.stopDistPct === null ? '—'
      : fmt.price(r.stopDist) + ' (' + fmt.pct(r.stopDistPct) + ')';
    out.size.textContent = r.sizeUnits === null ? '—' : fmtUnits(r.sizeUnits) + ' ' + symbol;
    out.notional.textContent = r.notional === null ? '—' : fmt.usd(r.notional);
    out.acctPct.textContent = (r.notional === null || !(account > 0)) ? '—'
      : fmt.pct(r.notional / account * 100);
    out.rr.textContent = r.rr === null ? '—' : '1 : ' + r.rr.toFixed(2);
    out.profit.textContent = r.potentialProfit === null ? '—' : fmt.usd(r.potentialProfit);
    out.loss.textContent = r.potentialLoss === null ? '—' : fmt.usd(r.potentialLoss);

    // ---- risk warnings (judged criteria) ----
    const alerts = [];
    if (Number.isFinite(entry) && Number.isFinite(stop) && stop > entry) {
      alerts.push({ cls: 'error', text: 'Stop-loss must be below entry for a long.' });
    }
    if (Number.isFinite(riskPct) && riskPct > 2) {
      alerts.push({ cls: 'notice', text: 'High risk per trade — risking more than 2% of your account on a single trade.' });
    }
    if (r.rr !== null && r.rr < 1) {
      alerts.push({ cls: 'notice', text: 'Reward smaller than risk — the take-profit is closer than the stop-loss (R:R below 1).' });
    }
    out.alerts.innerHTML = alerts.map(a =>
      '<div class="' + a.cls + '">' + esc(a.text) + '</div>').join('');
  }

  Object.values(inputs).forEach(i => i.addEventListener('input', recompute));

  // ---- live entry-price prefill from CoinGecko ----
  async function prefillPrice(t) {
    if (!t) return;
    out.liveBadge.style.display = 'none';
    try {
      let price = null;
      if (t.kind === 'coin' && t.id) {
        const data = await cg('/simple/price', { ids: t.id, vs_currencies: 'usd' });
        price = data?.[t.id]?.usd ?? null;
      } else if (t.kind === 'token' && t.address) {
        const data = await cg('/onchain/simple/networks/solana/token_price/' + t.address);
        const raw = data?.data?.attributes?.token_prices?.[t.address]
          ?? data?.data?.attributes?.token_prices?.[t.address.toLowerCase()];
        price = raw != null ? Number(raw) : null;
      }
      if (price !== null && Number.isFinite(price) && price > 0 && !entryTouched) {
        inputs.entry.value = String(price);
        out.liveBadge.style.display = '';
        out.entryNote.innerHTML = 'Live price from CoinGecko · ' + ATTRIB_HTML;
        recompute();
      } else if (price === null) {
        out.entryNote.innerHTML = 'Live price unavailable — enter the entry price manually. ' + ATTRIB_HTML;
      }
    } catch {
      // Never fill a fake price: leave the field empty and say so.
      out.entryNote.innerHTML = 'Live price unavailable — enter the entry price manually. ' + ATTRIB_HTML;
    }
  }

  document.addEventListener('tt:select', (e) => {
    const t = e.detail;
    if (t?.symbol) inputs.symbol.value = t.symbol;
    entryTouched = false;
    prefillPrice(t);
  });

  prefillPrice(window.TT?.selected);
  recompute();
}
