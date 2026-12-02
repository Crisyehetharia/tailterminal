// TailTerminal — Discovery tab: trending coins, trending/new Solana pools,
// top Solana gainers & losers (long-tail only, market cap < $100M).
// All data is live from the CoinGecko API via cg(). No mock data.
// 4 API calls per render, no auto-polling (keyless Demo API is ~5 req/min).

import { cg, fmt, el, esc } from './api.js';

const LONG_TAIL_CAP_USD = 100_000_000;

function pctCell(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '<td class="num">—</td>';
  const cls = n > 0 ? 'up' : n < 0 ? 'down' : '';
  return `<td class="num ${cls}">${esc(fmt.pct(n))}</td>`;
}

function loadingHtml() {
  return '<p class="muted">Loading live data from CoinGecko…</p>';
}

function errorHtml(msg) {
  return `<div class="error">Could not load live data from CoinGecko: ${esc(msg)}<br>` +
    `<span class="small muted">No prices are shown because the live request failed — nothing here is estimated or cached from another source beyond the API cache.</span></div>` +
    '<button class="btn" data-retry>Retry</button>';
}

function emptyHtml(text) {
  return `<p class="muted">${esc(text)}</p>`;
}

function goToToken(selection) {
  window.TT.select(selection);
  window.TT.goTab('token');
}

function wireRows(tbody, onPick) {
  tbody.querySelectorAll('tr[data-pick]').forEach((tr) => {
    tr.addEventListener('click', () => onPick(JSON.parse(tr.dataset.pick)));
  });
}

// ---- Section 1: Trending coins — GET /search/trending ----
async function loadTrending(body) {
  body.innerHTML = loadingHtml();
  try {
    const data = await cg('/search/trending', {}, { ttl: 120000 });
    const coins = (data?.coins || []).map((c) => c.item).filter(Boolean);
    if (!coins.length) { body.innerHTML = emptyHtml('No trending coins right now.'); return; }
    const rows = coins.map((c, i) => {
      const price = c.data?.price;
      const chg = c.data?.price_change_percentage_24h?.usd;
      const pick = { kind: 'coin', id: c.id, symbol: (c.symbol || '').toUpperCase(), name: c.name };
      return `<tr class="clickable" data-pick='${esc(JSON.stringify(pick))}'>
        <td class="num">${i + 1}</td>
        <td><strong>${esc(c.name)}</strong> <span class="muted">${esc((c.symbol || '').toUpperCase())}</span></td>
        <td class="num">${esc(fmt.price(price))}</td>
        ${pctCell(chg)}
      </tr>`;
    }).join('');
    body.innerHTML = `<table><thead><tr><th>#</th><th>Coin</th><th class="num">Price (USD)</th><th class="num">24h</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a> · Click a row to open the token.</p>`;
    wireRows(body.querySelector('tbody'), (pick) => goToToken(pick));
  } catch (e) {
    body.innerHTML = errorHtml(e.message);
  }
}

// ---- Sections 2 & 3: Solana pools (trending / new) ----
function poolRows(pools) {
  return pools.map((p) => {
    const a = p.attributes || {};
    const mint = (p.relationships?.base_token?.data?.id || '').replace(/^solana_/, '');
    const baseSymbol = (a.name || '').split('/')[0].trim();
    const pick = { kind: 'token', id: mint, address: mint, symbol: baseSymbol, name: a.name || baseSymbol };
    const chg = a.price_change_percentage?.h24 !== undefined && a.price_change_percentage?.h24 !== null
      ? parseFloat(a.price_change_percentage.h24) : null;
    return `<tr class="clickable" data-pick='${esc(JSON.stringify(pick))}'>
      <td><strong>${esc(a.name || '—')}</strong></td>
      <td class="num">${esc(fmt.price(parseFloat(a.base_token_price_usd)))}</td>
      ${pctCell(chg)}
      <td class="num">${esc(fmt.usd(parseFloat(a.reserve_in_usd)))}</td>
      <td class="num">${esc(fmt.usd(parseFloat(a.volume_usd?.h24)))}</td>
    </tr>`;
  }).join('');
}

function poolTableHtml(rows, withAge) {
  return `<table><thead><tr><th>Pool / Token</th><th class="num">Price (USD)</th><th class="num">24h</th>` +
    `<th class="num">Liquidity (USD)</th><th class="num">Volume 24h</th>${withAge ? '<th class="num">Age</th>' : ''}</tr></thead>` +
    `<tbody>${rows}</tbody></table>
    <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a> · On-chain data provided by <a href="https://www.geckoterminal.com" target="_blank" rel="noopener">GeckoTerminal</a> · Click a row to open the token.</p>`;
}

async function loadPools(body, path, { withAge = false, emptyText }) {
  body.innerHTML = loadingHtml();
  try {
    const data = await cg(path, {}, { ttl: 120000 });
    const pools = (data?.data || []).filter((p) => p?.attributes);
    if (!pools.length) { body.innerHTML = emptyHtml(emptyText); return; }
    let rows = poolRows(pools);
    if (withAge) {
      // Rebuild rows with an Age column (pool_created_at).
      rows = pools.map((p) => {
        const a = p.attributes || {};
        const mint = (p.relationships?.base_token?.data?.id || '').replace(/^solana_/, '');
        const baseSymbol = (a.name || '').split('/')[0].trim();
        const pick = { kind: 'token', id: mint, address: mint, symbol: baseSymbol, name: a.name || baseSymbol };
        const chg = a.price_change_percentage?.h24 !== undefined && a.price_change_percentage?.h24 !== null
          ? parseFloat(a.price_change_percentage.h24) : null;
        const age = a.pool_created_at ? fmt.timeAgo(new Date(a.pool_created_at).getTime()) : '—';
        return `<tr class="clickable" data-pick='${esc(JSON.stringify(pick))}'>
          <td><strong>${esc(a.name || '—')}</strong></td>
          <td class="num">${esc(fmt.price(parseFloat(a.base_token_price_usd)))}</td>
          ${pctCell(chg)}
          <td class="num">${esc(fmt.usd(parseFloat(a.reserve_in_usd)))}</td>
          <td class="num">${esc(fmt.usd(parseFloat(a.volume_usd?.h24)))}</td>
          <td class="num muted">${esc(age)}</td>
        </tr>`;
      }).join('');
    }
    body.innerHTML = poolTableHtml(rows, withAge);
    wireRows(body.querySelector('tbody'), (pick) => goToToken(pick));
  } catch (e) {
    // /onchain pools answer 401 to browser-origin requests without a key
    // (verified 3 Dec 2026) — point at Settings, like the terminal tab's
    // pool activity does, instead of showing the bare API message alone.
    const m = String(e.message || e);
    body.innerHTML = errorHtml(m.includes('401')
      ? 'These pools need a CoinGecko API key — set one in Settings (top right). ' + m
      : m);
  }
}

// ---- Section 4: Top Solana gainers & losers (long-tail, market cap < $100M) ----
// /coins/top_gainers_losers is not available on the free plan, so fetch the
// Solana-ecosystem markets list and rank client-side by 24h change.
async function loadGainersLosers(gainersBody, losersBody) {
  gainersBody.innerHTML = loadingHtml();
  losersBody.innerHTML = loadingHtml();
  try {
    const coins = await cg('/coins/markets', {
      vs_currency: 'usd',
      category: 'solana-ecosystem',
      order: 'market_cap_desc',
      per_page: 100,
    }, { ttl: 120000 });
    const list = (Array.isArray(coins) ? coins : [])
      .filter((c) => typeof c.market_cap === 'number' && c.market_cap < LONG_TAIL_CAP_USD
        && typeof c.price_change_percentage_24h === 'number');
    if (!list.length) {
      const msg = 'No Solana-ecosystem coins under $100M market cap right now.';
      gainersBody.innerHTML = emptyHtml(msg);
      losersBody.innerHTML = emptyHtml(msg);
      return;
    }
    const sorted = [...list].sort((a, b) => b.price_change_percentage_24h - a.price_change_percentage_24h);
    const gainers = sorted.slice(0, 10);
    const losers = sorted.slice(-10).reverse();

    const renderList = (items, emptyText) => {
      if (!items.length) return emptyHtml(emptyText);
      const rows = items.map((c, i) => {
        const pick = { kind: 'coin', id: c.id, symbol: (c.symbol || '').toUpperCase(), name: c.name };
        return `<tr class="clickable" data-pick='${esc(JSON.stringify(pick))}'>
          <td class="num">${i + 1}</td>
          <td><strong>${esc(c.name)}</strong> <span class="muted">${esc((c.symbol || '').toUpperCase())}</span>
            <span class="badge">long-tail</span></td>
          <td class="num">${esc(fmt.price(c.current_price))}</td>
          ${pctCell(c.price_change_percentage_24h)}
          <td class="num">${esc(fmt.usd(c.market_cap))}</td>
        </tr>`;
      }).join('');
      return `<table><thead><tr><th>#</th><th>Coin</th><th class="num">Price (USD)</th><th class="num">24h</th>` +
        `<th class="num">Market cap</th></tr></thead><tbody>${rows}</tbody></table>
        <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a> · Long-tail = market cap under $100M · Click a row to open the token.</p>`;
    };

    gainersBody.innerHTML = renderList(gainers, 'No gainers in the long-tail set right now.');
    losersBody.innerHTML = renderList(losers, 'No losers in the long-tail set right now.');
    wireRows(gainersBody.querySelector('tbody'), (pick) => goToToken(pick));
    wireRows(losersBody.querySelector('tbody'), (pick) => goToToken(pick));
  } catch (e) {
    gainersBody.innerHTML = errorHtml(e.message);
    losersBody.innerHTML = errorHtml(e.message);
  }
}

// ---- Main renderer ----
export function renderDiscovery(panel) {
  panel.innerHTML = `
    <h1>Discovery</h1>
    <p class="lead">What's moving on Solana right now — trending coins, new pools, and the biggest long-tail movers.</p>
    <p class="notice">Live data from CoinGecko. Keyless Demo API is about 5 requests/min, so the first load takes a while (requests are queued) and data is cached for 2 minutes. Use Refresh to reload manually — there is no auto-refresh.</p>
    <button class="btn btn-primary" id="disc-refresh-all">⟳ Refresh all</button>

    <section class="card" id="disc-trending">
      <h2>Trending coins <button class="btn btn-ghost" data-refresh="trending">Refresh</button></h2>
      <div class="disc-body"></div>
    </section>

    <section class="card" id="disc-trending-pools">
      <h2>Trending Solana pools <button class="btn btn-ghost" data-refresh="trending-pools">Refresh</button></h2>
      <div class="disc-body"></div>
    </section>

    <section class="card" id="disc-new-pools">
      <h2>New Solana pools <button class="btn btn-ghost" data-refresh="new-pools">Refresh</button></h2>
      <div class="disc-body"></div>
    </section>

    <section class="card" id="disc-movers">
      <h2>Top Solana gainers &amp; losers — long-tail (market cap &lt; $100M)
        <button class="btn btn-ghost" data-refresh="movers">Refresh</button></h2>
      <h3 class="up">▲ Top gainers</h3>
      <div class="disc-body" data-movers="gainers"></div>
      <h3 class="down">▼ Top losers</h3>
      <div class="disc-body" data-movers="losers"></div>
    </section>
    <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a></p>`;

  const q = (sel) => panel.querySelector(sel);
  const bodies = {
    trending: q('#disc-trending .disc-body'),
    'trending-pools': q('#disc-trending-pools .disc-body'),
    'new-pools': q('#disc-new-pools .disc-body'),
    gainers: q('[data-movers="gainers"]'),
    losers: q('[data-movers="losers"]'),
  };

  const loaders = {
    trending: () => loadTrending(bodies.trending),
    'trending-pools': () => loadPools(bodies['trending-pools'], '/onchain/networks/solana/trending_pools', { emptyText: 'No trending Solana pools right now.' }),
    'new-pools': () => loadPools(bodies['new-pools'], '/onchain/networks/solana/new_pools', { withAge: true, emptyText: 'No new Solana pools right now.' }),
    movers: () => loadGainersLosers(bodies.gainers, bodies.losers),
  };

  // Retry buttons (event delegation: error states are rendered dynamically).
  panel.addEventListener('click', (e) => {
    const retry = e.target.closest('[data-retry]');
    if (retry) {
      const section = retry.closest('section');
      if (section?.id === 'disc-trending') loaders.trending();
      else if (section?.id === 'disc-trending-pools') loaders['trending-pools']();
      else if (section?.id === 'disc-new-pools') loaders['new-pools']();
      else if (section?.id === 'disc-movers') loaders.movers();
      return;
    }
    const refresh = e.target.closest('[data-refresh]');
    if (refresh) loaders[refresh.dataset.refresh]();
  });

  q('#disc-refresh-all').addEventListener('click', () => {
    Object.values(loaders).forEach((fn) => fn());
  });

  // Initial load: 4 API calls, each section loads independently so one
  // failure never blocks the others.
  Object.values(loaders).forEach((fn) => fn());
}
