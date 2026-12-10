// Whale Tracker — top holders, top traders and wallet PnL for a Solana token.
// Observation only: no trading, no execution, no identity claims.
// All three endpoints are CoinGecko Analyst+ (Pro/Analyst key, pro-api base):
//   GET /onchain/networks/solana/tokens/{address}/top_holders
//       ?holders=10|20|40&include_pnl_details=true
//       Response: data.attributes.{ last_updated_at, holders[] }
//       holder: { rank, address, label|null, amount, percentage, value,
//                 average_buy_price_usd|null, total_buy_count|null,
//                 total_sell_count|null, unrealized_pnl_usd|null,
//                 unrealized_pnl_percentage|null, realized_pnl_usd|null,
//                 realized_pnl_percentage|null, explorer_url }
//       Beta. Max 40 holders on Solana. Cached by CoinGecko ~60s.
//   GET /onchain/networks/solana/tokens/{address}/top_traders
//       ?traders=10&sort=realized_pnl_usd_desc
//       Response: data.attributes.traders[]
//       trader: { address, name|null, label|null, type|null,
//                 realized_pnl_usd, unrealized_pnl_usd|null,
//                 token_balance|null, average_buy_price_usd,
//                 average_sell_price_usd, total_buy_count, total_sell_count,
//                 total_buy_token_amount, total_sell_token_amount,
//                 total_buy_usd, total_sell_usd, explorer_url }
//       Beta. Only tokens created after 1 Sep 2023; no stablecoins / wSOL.
//   GET /onchain/wallets/{address}/pnl?networks=solana&sort=realized_pnl_usd_desc&per_page=10
//       Response: data.attributes.{ wallet_address, total_realized_pnl_usd,
//                 total_unrealized_pnl_usd, total_tokens,
//                 networks[], token_stats[] }
//       networks param is required; only one VM family per request (solana here).
// Field shapes verified against docs.coingecko.com reference pages
// (top-token-holders-token-address, top-token-traders-token-address,
// wallet-pnl) on 3 Dec 2026. Keyless access was verified live to return
// 401 "Requests without API key are not allowed for this endpoint."
//
// WITHOUT a Pro/Analyst key this tab shows an honest gate and NO data —
// nothing is fabricated, no mock holders. Addresses are pseudonymous:
// TailTerminal never claims who owns a wallet. A "label" shown here is
// the label returned by the CoinGecko API itself, not an identity claim.
import { cg, getSettings, fmt, el, esc, ATTRIB_HTML, GECKO_TERMINAL_HTML } from './api.js';

const SNAP_KEY = 'tt_whale_snap_v1';
const ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function shortAddr(a) {
  if (!a) return '—';
  return a.length <= 12 ? a : a.slice(0, 4) + '…' + a.slice(-4);
}

export function parseNum(v) {
  // null / undefined / '' from the API mean "unknown", NOT zero —
  // Number(null) is 0, so guard explicitly before converting.
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function validSolanaAddress(a) {
  return ADDR_RE.test(String(a || '').trim());
}

// Pure: diff a previous holders snapshot vs the current list.
// Returns { added, removed, changed } — changed entries carry delta fields.
export function diffHolders(prev, curr) {
  const p = new Map((prev || []).map(h => [h.address, h]));
  const c = new Map((curr || []).map(h => [h.address, h]));
  const added = [], removed = [], changed = [];
  for (const [addr, h] of c) {
    if (!p.has(addr)) { added.push(h); continue; }
    const o = p.get(addr);
    const dAmt = (parseNum(h.amount) ?? 0) - (parseNum(o.amount) ?? 0);
    const dPct = (parseNum(h.percentage) ?? 0) - (parseNum(o.percentage) ?? 0);
    const dVal = (parseNum(h.value) ?? 0) - (parseNum(o.value) ?? 0);
    if (dAmt !== 0 || dPct !== 0 || dVal !== 0) {
      changed.push({ ...h, dAmount: dAmt, dPercentage: dPct, dValue: dVal });
    }
  }
  for (const [addr, h] of p) if (!c.has(addr)) removed.push(h);
  return { added, removed, changed };
}

// Pure: combined % of supply held by the top n holders.
export function topShare(holders, n = 10) {
  return (holders || []).slice(0, n).reduce((s, h) => s + (parseNum(h.percentage) || 0), 0);
}

function loadSnaps() {
  try { return JSON.parse(localStorage.getItem(SNAP_KEY) || '{}'); } catch { return {}; }
}
function saveSnaps(s) {
  localStorage.setItem(SNAP_KEY, JSON.stringify(s));
}

function friendlyError(e) {
  const m = String(e && e.message ? e.message : e);
  if (m.includes('401')) return 'CoinGecko rejected the request (401): this endpoint needs a Pro/Analyst API key. Check the key in Settings — a Demo key or keyless mode cannot access it.';
  if (m.includes('429')) return 'Rate limited by CoinGecko (429). Wait a minute and try again.';
  if (m.includes('400')) return 'CoinGecko rejected the request (400). Top traders only cover tokens created after 1 Sep 2023 and exclude stablecoins and wrapped SOL — this token may be unsupported.';
  if (m.includes('404')) return 'CoinGecko returned 404: no data for this token address on Solana.';
  return m;
}

function addrCell(h) {
  const a = esc(h.address || '');
  const short = esc(shortAddr(h.address));
  const url = h.explorer_url ? esc(h.explorer_url) : 'https://solscan.io/account/' + a;
  const label = h.label ? ' <span class="muted">(' + esc(h.label) + ')</span>' : '';
  return '<td><a href="' + url + '" target="_blank" rel="noopener" title="' + a + '">' + short + '</a>' + label +
    ' <button class="btn btn-ghost btn-copy" data-copy="' + a + '" title="Copy full address">⧉</button></td>';
}

function pnlCell(v) {
  const n = parseNum(v);
  if (n === null) return '<td>—</td>';
  return '<td class="' + (n >= 0 ? 'up' : 'down') + '">' + fmt.usd(n) + '</td>';
}

export function renderWhale(root) {
  const s = getSettings();
  root.innerHTML = `
    <h2>Whale Tracker</h2>
    <p class="muted">Top holders, top traders and wallet PnL for a Solana token — from the CoinGecko Analyst+ endpoints. Observation only: no trading, no execution.</p>
    <p class="muted">Addresses are pseudonymous. TailTerminal shows on-chain addresses and their holdings/activity only, and never claims who owns a wallet. Any label shown is the label returned by the CoinGecko API itself, not an identity verified by us.</p>
    <div id="whale-gate"></div>
    <div id="whale-main"></div>
    <div id="whale-out"></div>
    <p class="attrib">${ATTRIB_HTML} · ${GECKO_TERMINAL_HTML} · Top holders/traders data is in Beta (CoinGecko), updated about every 60 seconds.</p>`;

  const gate = root.querySelector('#whale-gate');
  const main = root.querySelector('#whale-main');
  const out = root.querySelector('#whale-out');

  if (s.keyType !== 'pro') {
    const demo = s.keyType === 'demo';
    gate.innerHTML = `<div class="notice">
      <strong>Whale Tracker needs a Pro / Analyst API key.</strong><br>
      ${demo
        ? 'Your Demo key cannot access these endpoints — top holders, top traders and wallet PnL are Analyst+ only (Analyst, Lite, Pro or Enterprise plan).'
        : 'Keyless mode and the free Demo key cannot access these endpoints — top holders, top traders and wallet PnL are Analyst+ only (Analyst, Lite, Pro or Enterprise plan).'}
      Without a Pro/Analyst key this tab shows no data at all — nothing here is fabricated or mocked.<br>
      <button class="btn btn-primary" id="whale-open-settings">Open Settings</button>
    </div>`;
    root.querySelector('#whale-open-settings').addEventListener('click', () => {
      document.getElementById('settings-btn')?.click();
    });
    return;
  }

  const sel = (window.TT && window.TT.selected) || {};
  const prefill = sel.kind === 'token' && sel.address ? sel.address : '';
  main.innerHTML = `
    <div class="panel">
      <label>Solana token mint address</label>
      <div class="row">
        <input id="whale-mint" type="text" placeholder="e.g. DejWCE... (BONK mint)" value="${esc(prefill)}" style="flex:1">
        <select id="whale-count" title="How many holders/traders">
          <option value="10">Top 10</option>
          <option value="20">Top 20</option>
          <option value="40">Top 40</option>
        </select>
        <button class="btn btn-primary" id="whale-load">Load holders &amp; traders</button>
      </div>
      <p class="hint">Tip: pick a token in Markets or Terminal first, then come back here — its mint address is filled in automatically.</p>
      <div class="row">
        <button class="btn btn-ghost" id="whale-snapshot">Save holders snapshot</button>
        <span class="hint" id="whale-snap-info"></span>
      </div>
    </div>
    <div class="panel">
      <h3>Wallet PnL lookup</h3>
      <div class="row">
        <input id="whale-wallet" type="text" placeholder="Solana wallet address" style="flex:1">
        <button class="btn btn-primary" id="whale-pnl">Check wallet PnL</button>
      </div>
      <p class="hint">Click any holder or trader address below to look up that wallet here.</p>
      <div id="whale-pnl-out"></div>
    </div>`;

  const mintEl = main.querySelector('#whale-mint');
  const countEl = main.querySelector('#whale-count');
  const snapInfo = main.querySelector('#whale-snap-info');
  let lastHolders = null;
  let lastMint = '';

  function refreshSnapInfo() {
    const mint = mintEl.value.trim();
    const snaps = loadSnaps();
    snapInfo.textContent = mint && snaps[mint]
      ? 'Snapshot saved ' + fmt.timeAgo(snaps[mint].at) + ' (' + snaps[mint].holders.length + ' holders).'
      : 'No snapshot saved for this mint yet.';
  }
  mintEl.addEventListener('input', refreshSnapInfo);
  refreshSnapInfo();

  main.querySelector('#whale-snapshot').addEventListener('click', () => {
    if (!lastHolders || !lastMint) { out.innerHTML = '<div class="error">Load holders first, then save a snapshot.</div>'; return; }
    const snaps = loadSnaps();
    snaps[lastMint] = { at: Date.now(), holders: lastHolders };
    saveSnaps(snaps);
    refreshSnapInfo();
    out.innerHTML = '<div class="notice">Snapshot saved for ' + esc(shortAddr(lastMint)) + ' (' + lastHolders.length + ' holders). Load again later to see what changed.</div>';
  });

  main.querySelector('#whale-load').addEventListener('click', async () => {
    const mint = mintEl.value.trim();
    if (!validSolanaAddress(mint)) {
      out.innerHTML = '<div class="error">That does not look like a Solana mint address (base58, 32–44 characters).</div>';
      return;
    }
    const n = countEl.value;
    out.innerHTML = '<p class="muted">Loading top holders &amp; traders…</p>';
    try {
      const [holdersRes, tradersRes] = await Promise.all([
        cg('/onchain/networks/solana/tokens/' + mint + '/top_holders', { holders: n, include_pnl_details: 'true' }, { ttl: 60000 }),
        cg('/onchain/networks/solana/tokens/' + mint + '/top_traders', { traders: n, sort: 'realized_pnl_usd_desc' }, { ttl: 60000 }),
      ]);
      const holders = holdersRes?.data?.attributes?.holders || [];
      const traders = tradersRes?.data?.attributes?.traders || [];
      const updated = holdersRes?.data?.attributes?.last_updated_at;
      lastHolders = holders;
      lastMint = mint;

      const totalValue = holders.reduce((sum, h) => sum + (parseNum(h.value) || 0), 0);
      let html = '<div class="panel"><h3>Top ' + holders.length + ' holders</h3>';
      if (updated) html += '<p class="hint">Last updated: ' + esc(new Date(updated).toLocaleString()) + ' · Top 10 hold ' + topShare(holders, 10).toFixed(2) + '% of supply · Combined value of shown holders: ' + fmt.usd(totalValue) + '</p>';
      else html += '<p class="hint">Top 10 hold ' + topShare(holders, 10).toFixed(2) + '% of supply · Combined value of shown holders: ' + fmt.usd(totalValue) + '</p>';

      // Ownership changes vs the saved snapshot.
      const snaps = loadSnaps();
      const snap = snaps[mint];
      if (snap) {
        const d = diffHolders(snap.holders, holders);
        html += '<h4>Changes since snapshot (' + fmt.timeAgo(snap.at) + ')</h4>';
        if (!d.added.length && !d.removed.length && !d.changed.length) {
          html += '<p class="muted">No changes in the top holders since the snapshot.</p>';
        } else {
          html += '<table class="tbl"><thead><tr><th>Wallet</th><th>Change</th><th>Δ amount</th><th>Δ % supply</th><th>Δ value</th></tr></thead><tbody>';
          for (const h of d.added) html += '<tr><td>' + esc(shortAddr(h.address)) + '</td><td class="up">New holder</td><td>' + fmt.num(parseNum(h.amount), 0) + '</td><td>+' + (parseNum(h.percentage) ?? 0).toFixed(2) + '%</td><td>' + fmt.usd(parseNum(h.value)) + '</td></tr>';
          for (const h of d.removed) html += '<tr><td>' + esc(shortAddr(h.address)) + '</td><td class="down">Left top ' + holders.length + '</td><td>—</td><td>—</td><td>—</td></tr>';
          for (const h of d.changed) {
            const dir = h.dValue >= 0 ? 'up' : 'down';
            const sign = h.dValue >= 0 ? '+' : '';
            html += '<tr><td>' + esc(shortAddr(h.address)) + '</td><td class="' + dir + '">' + (h.dValue >= 0 ? 'Increased' : 'Decreased') + '</td><td>' + sign + fmt.num(Math.abs(h.dAmount), 0) + '</td><td>' + sign + Math.abs(h.dPercentage).toFixed(2) + ' pp</td><td>' + sign + fmt.usd(Math.abs(h.dValue)) + '</td></tr>';
          }
          html += '</tbody></table>';
        }
      }

      html += '<table class="tbl"><thead><tr><th>#</th><th>Wallet</th><th>Amount</th><th>% supply</th><th>Value</th><th>Unrealized PnL</th><th>Realized PnL</th></tr></thead><tbody>';
      for (const h of holders) {
        html += '<tr><td>' + (h.rank ?? '—') + '</td>' + addrCell(h) +
          '<td>' + fmt.num(parseNum(h.amount), 0) + '</td>' +
          '<td>' + (parseNum(h.percentage) ?? 0).toFixed(2) + '%</td>' +
          '<td>' + fmt.usd(parseNum(h.value)) + '</td>' +
          pnlCell(h.unrealized_pnl_usd) + pnlCell(h.realized_pnl_usd) + '</tr>';
      }
      html += '</tbody></table></div>';

      html += '<div class="panel"><h3>Top ' + traders.length + ' traders (by realized PnL)</h3>';
      html += '<p class="hint">Covers tokens created after 1 Sep 2023 only; stablecoins and wrapped SOL are excluded by the API.</p>';
      html += '<table class="tbl"><thead><tr><th>Wallet</th><th>Realized PnL</th><th>Unrealized PnL</th><th>Balance</th><th>Avg buy</th><th>Avg sell</th><th>Buys / Sells</th><th>Total buy / sell</th></tr></thead><tbody>';
      for (const t of traders) {
        html += '<tr>' + addrCell(t) +
          pnlCell(t.realized_pnl_usd) + pnlCell(t.unrealized_pnl_usd) +
          '<td>' + fmt.num(parseNum(t.token_balance), 0) + '</td>' +
          '<td>' + fmt.price(parseNum(t.average_buy_price_usd)) + '</td>' +
          '<td>' + fmt.price(parseNum(t.average_sell_price_usd)) + '</td>' +
          '<td>' + (t.total_buy_count ?? '—') + ' / ' + (t.total_sell_count ?? '—') + '</td>' +
          '<td>' + fmt.usd(parseNum(t.total_buy_usd)) + ' / ' + fmt.usd(parseNum(t.total_sell_usd)) + '</td></tr>';
      }
      html += '</tbody></table></div>';
      out.innerHTML = html;
      refreshSnapInfo();
    } catch (e) {
      out.innerHTML = '<div class="error">' + esc(friendlyError(e)) + '</div>';
    }
  });

  // Copy buttons + click-to-PnL (event delegation on the results area).
  out.addEventListener('click', async (e) => {
    const copy = e.target.closest('[data-copy]');
    if (copy) {
      try { await navigator.clipboard.writeText(copy.dataset.copy); copy.textContent = '✓'; } catch { /* clipboard unavailable */ }
      return;
    }
    const a = e.target.closest('a[title]');
    if (a && a.title && validSolanaAddress(a.title)) {
      const w = main.querySelector('#whale-wallet');
      if (w) { w.value = a.title; main.querySelector('#whale-pnl').click(); }
    }
  });

  main.querySelector('#whale-pnl').addEventListener('click', async () => {
    const wallet = main.querySelector('#whale-wallet').value.trim();
    const pnlOut = main.querySelector('#whale-pnl-out');
    if (!validSolanaAddress(wallet)) {
      pnlOut.innerHTML = '<div class="error">That does not look like a Solana wallet address (base58, 32–44 characters).</div>';
      return;
    }
    pnlOut.innerHTML = '<p class="muted">Loading wallet PnL…</p>';
    try {
      const res = await cg('/onchain/wallets/' + wallet + '/pnl', { networks: 'solana', sort: 'realized_pnl_usd_desc', per_page: 10 }, { ttl: 60000 });
      const at = res?.data?.attributes;
      if (!at) throw new Error('Unexpected response from CoinGecko API.');
      const stats = (at.token_stats || []).filter(t => t.network === 'solana');
      // Profit vs loss split, from the tokens shown below (API totals above cover all tokens).
      const splitPnl = (key) => {
        let profit = 0, loss = 0, nProfit = 0, nLoss = 0;
        for (const t of stats) {
          const v = parseNum(t[key]);
          if (v === null || v === undefined || Number.isNaN(v)) continue;
          if (v > 0) { profit += v; nProfit++; } else if (v < 0) { loss += Math.abs(v); nLoss++; }
        }
        return { profit, loss, nProfit, nLoss };
      };
      const splitR = splitPnl('realized_pnl_usd');
      const splitU = splitPnl('unrealized_pnl_usd');
      let html = '<div class="panel"><h4>Wallet ' + esc(shortAddr(wallet)) + '</h4>' +
        '<p>Realized PnL: <strong class="' + ((parseNum(at.total_realized_pnl_usd) ?? 0) >= 0 ? 'up' : 'down') + '">' + fmt.usd(parseNum(at.total_realized_pnl_usd)) + '</strong>' +
        ' · Unrealized PnL: <strong class="' + ((parseNum(at.total_unrealized_pnl_usd) ?? 0) >= 0 ? 'up' : 'down') + '">' + fmt.usd(parseNum(at.total_unrealized_pnl_usd)) + '</strong>' +
        ' · Tokens traded (Solana): ' + (at.total_tokens ?? '—') + '</p>';
      if (stats.length) {
        html += '<p>Profit (realized): <strong class="up">' + fmt.usd(splitR.profit) + '</strong> from ' + splitR.nProfit + ' token' + (splitR.nProfit === 1 ? '' : 's') +
          ' · Loss (realized): <strong class="down">' + fmt.usd(splitR.loss) + '</strong> from ' + splitR.nLoss + ' token' + (splitR.nLoss === 1 ? '' : 's') + '<br>' +
          'Profit (unrealized): <strong class="up">' + fmt.usd(splitU.profit) + '</strong> from ' + splitU.nProfit + ' token' + (splitU.nProfit === 1 ? '' : 's') +
          ' · Loss (unrealized): <strong class="down">' + fmt.usd(splitU.loss) + '</strong> from ' + splitU.nLoss + ' token' + (splitU.nLoss === 1 ? '' : 's') +
          ' <span class="muted">(from the ' + stats.length + ' tokens shown below)</span></p>';
        html += '<table class="tbl"><thead><tr><th>Token</th><th>Realized PnL</th><th>Unrealized PnL</th><th>Buys / Sells</th><th>Total buy / sell</th></tr></thead><tbody>';
        for (const t of stats) {
          html += '<tr><td>' + esc(t.symbol || t.name || shortAddr(t.address)) + ' <span class="muted">' + esc(shortAddr(t.address)) + '</span></td>' +
            pnlCell(t.realized_pnl_usd) + pnlCell(t.unrealized_pnl_usd) +
            '<td>' + (t.total_buy_count ?? '—') + ' / ' + (t.total_sell_count ?? '—') + '</td>' +
            '<td>' + fmt.usd(parseNum(t.total_buy_usd)) + ' / ' + fmt.usd(parseNum(t.total_sell_usd)) + '</td></tr>';
        }
        const totR = stats.reduce((s, t) => s + (parseNum(t.realized_pnl_usd) || 0), 0);
        const totU = stats.reduce((s, t) => s + (parseNum(t.unrealized_pnl_usd) || 0), 0);
        html += '<tr><td><strong>Total (' + stats.length + ' tokens shown)</strong></td>' + pnlCell(totR) + pnlCell(totU) + '<td>—</td><td>—</td></tr>';
        html += '</tbody></table>';
      } else {
        html += '<p class="muted">No Solana token PnL returned for this wallet.</p>';
      }
      html += '</div>';
      pnlOut.innerHTML = html;
    } catch (err) {
      pnlOut.innerHTML = '<div class="error">' + esc(friendlyError(err)) + '</div>';
    }
  });
}
