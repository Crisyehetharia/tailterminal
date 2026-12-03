// TailTerminal — Token Detail module.
// Live data only, from CoinGecko API via cg(). No mock data.
// Coin kind: /coins/{id} + /coins/{id}/market_chart.
// Token kind (Solana mint): /onchain/networks/solana/tokens/{address}/info
//   + /onchain/networks/solana/tokens/{address}/pools
//   + /onchain/networks/solana/pools/{pool}/ohlcv/day
// NOTE: SOME /onchain endpoints work keyless (trending/new pools,
// /onchain/simple token_price — verified live 2 Dec 2026), but token
// info/pools and pool OHLCV require a CoinGecko API key (Demo or Pro).
// In keyless mode they return 401; the error state explains this and points
// the user at Settings. Coin-kind endpoints work keyless.

import { cg, fmt, el, esc } from './api.js';
import { loadPaperState } from './paper.js';

// Safe rAF: falls back to setTimeout where requestAnimationFrame is unavailable.
const raf = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 0));

// ---- candlestick helpers (pure, unit-tested) ----

// /coins/{id}/ohlc rows: [timestamp_ms, open, high, low, close].
// Docs: timestamp is the CLOSE time of the candle; auto-granularity
// 1–2 days = 30 min, 3–30 days = 4 h, 31+ days = 4 days.
export function toCandlesOhlc(rows) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 5) continue;
    const [t, o, h, l, c] = r.map(Number);
    if (![t, o, h, l, c].every(Number.isFinite)) continue;
    if (h < Math.max(o, c) || l > Math.min(o, c)) continue; // inconsistent candle, drop it
    out.push({ t, o, h, l, c });
  }
  return out;
}

// Pool OHLCV rows: [timestamp_s, open, high, low, close, volume].
export function toCandlesPool(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const r of list) {
    if (!Array.isArray(r) || r.length < 5) continue;
    const [ts, o, h, l, c] = r.map(Number);
    if (![ts, o, h, l, c].every(Number.isFinite)) continue;
    if (h < Math.max(o, c) || l > Math.min(o, c)) continue;
    out.push({ t: ts * 1000, o, h, l, c });
  }
  return out;
}

export function summarizeCandles(candles) {
  if (!candles || !candles.length) return null;
  let up = 0, down = 0, high = -Infinity, low = Infinity;
  for (const c of candles) {
    if (c.c >= c.o) up++; else down++;
    if (c.h > high) high = c.h;
    if (c.l < low) low = c.l;
  }
  return { n: candles.length, up, down, high, low };
}

// Map a price to a canvas y coordinate inside the plot area.
export function candleY(v, min, max, padT, ih) {
  if (max === min) return padT + ih / 2;
  return padT + (1 - (v - min) / (max - min)) * ih;
}

// OHLC legend line for the last candle, e.g. "O $72.47 H $72.66 L $71.67 C $72.16  -0.31 (-0.43%)".
// Returns '—' when there is no candle (the legend element is hidden instead).
export function ohlcLegend(c) {
  if (!c) return '—';
  const change = c.c - c.o;
  const changePct = c.o ? (change / c.o) * 100 : null;
  const sign = change >= 0 ? '+' : '-';
  return `O ${fmt.price(c.o)}  H ${fmt.price(c.h)}  L ${fmt.price(c.l)}  C ${fmt.price(c.c)}  ${sign}${fmt.usd(Math.abs(change))} (${sign}${changePct === null ? '—' : Math.abs(changePct).toFixed(2) + '%'})`;
}

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DEFAULT_TOKEN = { kind: 'coin', id: 'solana', symbol: 'SOL', name: 'Solana' };

function tokenKey(t) {
  return t ? t.kind + ':' + (t.kind === 'token' ? t.address : t.id) : '';
}

function looksLikeMint(s) {
  return BASE58_RE.test(s);
}

// ---- self-drawn charts (shared with the Futures tab) ----
// ---- self-drawn line chart (no library) ----

export function drawChart(canvas, points) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return; // canvas 2d unavailable (e.g. non-browser test env)
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  const h = canvas.clientHeight || 260;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  if (!points || points.length < 2) {
    ctx.fillStyle = '#8b93a7';
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No chart data available for this period.', w / 2, h / 2);
    return;
  }

  const padL = 66, padR = 12, padT = 12, padB = 26;
  const iw = w - padL - padR, ih = h - padT - padB;
  let min = Infinity, max = -Infinity;
  for (const p of points) { if (p.v < min) min = p.v; if (p.v > max) max = p.v; }
  if (min === max) { min *= 0.99; max *= 1.01; }
  const span = max - min;
  min -= span * 0.05; max += span * 0.05;
  const t0 = points[0].t, t1 = points[points.length - 1].t;
  const x = (t) => padL + (t1 === t0 ? 0 : (t - t0) / (t1 - t0)) * iw;
  const y = (v) => padT + (1 - (v - min) / (max - min)) * ih;

  const up = points[points.length - 1].v >= points[0].v;
  const color = up ? '#22c55e' : '#ef4444';

  // grid + price labels
  ctx.font = '11px sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const v = min + (max - min) * i / 4;
    const gy = y(v);
    ctx.strokeStyle = 'rgba(139,147,167,0.18)';
    ctx.beginPath(); ctx.moveTo(padL, gy); ctx.lineTo(w - padR, gy); ctx.stroke();
    ctx.fillStyle = '#8b93a7';
    ctx.fillText(fmt.price(v), padL - 8, gy);
  }
  // time labels
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let i = 0; i <= 4; i++) {
    const t = t0 + (t1 - t0) * i / 4;
    ctx.fillStyle = '#8b93a7';
    ctx.fillText(fmt.date(t), x(t), h - padB + 8);
  }

  // fill under the line
  ctx.beginPath();
  ctx.moveTo(x(points[0].t), y(points[0].v));
  for (const p of points) ctx.lineTo(x(p.t), y(p.v));
  ctx.lineTo(x(points[points.length - 1].t), padT + ih);
  ctx.lineTo(x(points[0].t), padT + ih);
  ctx.closePath();
  ctx.fillStyle = up ? 'rgba(34,197,94,0.10)' : 'rgba(239,68,68,0.10)';
  ctx.fill();

  // line
  ctx.beginPath();
  ctx.moveTo(x(points[0].t), y(points[0].v));
  for (const p of points) ctx.lineTo(x(p.t), y(p.v));
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // last point + last-price line
  const last = points[points.length - 1];
  ctx.beginPath();
  ctx.arc(x(last.t), y(last.v), 3.5, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  drawLastPrice(ctx, w, padR, padT, h, padB, y(last.v), last.v, color);
}

// ---- self-drawn candlestick chart (no library) ----

export function drawCandles(canvas, candles) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return; // canvas 2d unavailable (e.g. non-browser test env)
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  const h = canvas.clientHeight || 260;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  if (!candles || candles.length < 1) {
    ctx.fillStyle = '#8b93a7';
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No candle data available for this period.', w / 2, h / 2);
    return;
  }

  const padL = 66, padR = 12, padT = 12, padB = 26;
  const iw = w - padL - padR, ih = h - padT - padB;
  let min = Infinity, max = -Infinity;
  for (const c of candles) { if (c.l < min) min = c.l; if (c.h > max) max = c.h; }
  if (min === max) { min *= 0.99; max *= 1.01; }
  const span = max - min;
  min -= span * 0.05; max += span * 0.05;
  const t0 = candles[0].t, t1 = candles[candles.length - 1].t;
  const y = (v) => candleY(v, min, max, padT, ih);

  // grid + price labels (same as the line chart)
  ctx.font = '11px sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const v = min + (max - min) * i / 4;
    const gy = y(v);
    ctx.strokeStyle = 'rgba(139,147,167,0.18)';
    ctx.beginPath(); ctx.moveTo(padL, gy); ctx.lineTo(w - padR, gy); ctx.stroke();
    ctx.fillStyle = '#8b93a7';
    ctx.fillText(fmt.price(v), padL - 8, gy);
  }
  // time labels
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let i = 0; i <= 4; i++) {
    const t = t0 + (t1 - t0) * i / 4;
    ctx.fillStyle = '#8b93a7';
    ctx.fillText(fmt.date(t), padL + iw * i / 4, h - padB + 8);
  }

  // candles, evenly spaced by index (a missing candle leaves no gap)
  const n = candles.length;
  const slot = iw / n;
  const bodyW = Math.max(1, Math.min(slot * 0.7, 14));
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const x = padL + slot * (i + 0.5);
    const up = c.c >= c.o;
    const color = up ? '#22c55e' : '#ef4444';
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1;
    // wick: high to low
    ctx.beginPath(); ctx.moveTo(x, y(c.h)); ctx.lineTo(x, y(c.l)); ctx.stroke();
    // body: open to close (a flat candle draws as a 1px line)
    const top = y(Math.max(c.o, c.c));
    const bot = y(Math.min(c.o, c.c));
    if (bot - top < 1) {
      ctx.beginPath(); ctx.moveTo(x - bodyW / 2, top); ctx.lineTo(x + bodyW / 2, top); ctx.stroke();
    } else {
      ctx.fillRect(x - bodyW / 2, top, bodyW, bot - top);
    }
  }

  // last-price line: dashed, with a price pill at the right edge
  const last = candles[candles.length - 1];
  drawLastPrice(ctx, w, padR, padT, h, padB, y(last.c), last.c, last.c >= last.o ? '#22c55e' : '#ef4444');
}

// Dashed horizontal line at the last price + a price pill, like a
// trading terminal's last-traded-price marker.
export function drawLastPrice(ctx, w, padR, padT, h, padB, yPos, price, color) {
  ctx.save();
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, yPos);
  ctx.lineTo(w - padR, yPos);
  ctx.stroke();
  ctx.setLineDash([]);
  const label = fmt.price(price);
  ctx.font = '11px sans-serif';
  const tw = ctx.measureText(label).width;
  const bx = w - padR - tw - 10;
  const by = Math.max(padT, Math.min(yPos - 9, h - padB - 18));
  ctx.fillStyle = color;
  ctx.fillRect(bx, by, tw + 10, 18);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, bx + 5, by + 9);
  ctx.restore();
}

export function renderToken(panel) {
  panel.innerHTML = '';

  const root = el(`<div>
    <button class="btn btn-ghost" id="tt-token-back" type="button">&larr; Back to Markets</button>
    <h1>Token</h1>
    <p class="lead">Live market data, price chart and risk signals for any CoinGecko coin or Solana token.</p>
    <div class="card">
      <label for="tt-token-search">CoinGecko coin id or Solana mint address</label>
      <div class="form-row">
        <div><input id="tt-token-search" type="text" placeholder="e.g. solana, bonk, or a mint address" autocomplete="off" spellcheck="false"></div>
        <div style="flex:0 0 auto"><button class="btn btn-primary" id="tt-token-load">Load</button></div>
      </div>
      <p class="hint">Type a CoinGecko coin id (e.g. <b>solana</b>, <b>bonk</b>) or a Solana mint address (base58, 32&ndash;44 characters). Mint addresses load on-chain pool data, which needs a CoinGecko API key set in Settings.</p>
    </div>
    <div class="token-body"></div>
    <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a></p>
  </div>`);
  panel.appendChild(root);

  root.querySelector('#tt-token-back').addEventListener('click', () => window.TT.goTab('markets'));

  const input = root.querySelector('#tt-token-search');
  const loadBtn = root.querySelector('#tt-token-load');
  const body = root.querySelector('.token-body');

  let current = (window.TT && window.TT.selected) ? { ...window.TT.selected } : { ...DEFAULT_TOKEN };
  let requestId = 0;
  let lastPoints = null; // [{t, v}] for chart redraw on resize + line fallback
  let lastCandles = null; // [{t, o, h, l, c}] or null when OHLC is unavailable
  let lastToken = null;  // resolved token of the current view
  let chartSource = null; // { kind: 'coin', id } | { kind: 'token', pool }
  let chartRange = '7D'; // '1D' | '7D' | '30D'
  let chartErr = '';

  // ---- shared helpers ----

  function showLoading(label) {
    body.innerHTML = '';
    body.appendChild(el(`<div class="card"><p class="muted">Loading ${esc(label)}&hellip;</p></div>`));
  }

  function showError(message, retryToken) {
    body.innerHTML = '';
    const box = el(`<div class="error">
      <p><b>Could not load token data.</b></p>
      <p class="small">${esc(message)}</p>
      <p class="small muted">On-chain (mint address) lookups need a CoinGecko API key: open Settings (top right) and save a Demo or Pro key. Coin-id lookups work without a key.</p>
      <button class="btn">Retry</button>
    </div>`);
    box.querySelector('button').addEventListener('click', () => load(retryToken));
    body.appendChild(box);
  }

  function showEmpty(message) {
    body.innerHTML = '';
    body.appendChild(el(`<div class="card"><p class="muted">${esc(message)}</p></div>`));
  }

  // ---- candlestick chart controller (shared by coin + token views) ----

  const RANGE_DAYS = { '1D': '1', '7D': '7', '30D': '30' };
  const COIN_GRAN = { '1D': '30-minute', '7D': '4-hour', '30D': '4-hour' };
  const POOL_TF = {
    '1D': { tf: 'hour', aggregate: '1', limit: '24' },
    '7D': { tf: 'day', aggregate: '1', limit: '7' },
    '30D': { tf: 'day', aggregate: '1', limit: '30' },
  };
  const POOL_GRAN = { '1D': 'hourly', '7D': 'daily', '30D': 'daily' };

  let chartCanvas = null, chartTitleEl = null, chartSubEl = null, chartNoteEl = null, chartLegendEl = null;
  let chartBtns = [];
  let chartReq = 0;

  function chartTitle() {
    const gran = chartSource && chartSource.kind === 'token' ? POOL_GRAN[chartRange] : COIN_GRAN[chartRange];
    const rangeLabel = chartRange === '1D' ? '24 hours' : chartRange === '7D' ? '7 days' : '30 days';
    return `Candlestick — last ${rangeLabel} · ${gran} candles (USD)`;
  }

  function redrawChart() {
    if (!chartCanvas) return;
    if (chartTitleEl) chartTitleEl.textContent = chartTitle();
    chartBtns.forEach(b => b.classList.toggle('active', b.dataset.range === chartRange));
    if (chartLegendEl) {
      if (lastCandles && lastCandles.length) chartLegendEl.textContent = ohlcLegend(lastCandles[lastCandles.length - 1]);
      else if (lastPoints && lastPoints.length) chartLegendEl.textContent = 'Close ' + fmt.price(lastPoints[lastPoints.length - 1].v);
      else chartLegendEl.textContent = '';
    }
    if (lastCandles && lastCandles.length >= 2) {
      const s = summarizeCandles(lastCandles);
      drawCandles(chartCanvas, lastCandles);
      if (chartSubEl) chartSubEl.textContent = `${s.n} candles · ${s.up} up / ${s.down} down · green = close ≥ open, red = close < open`;
      if (chartNoteEl) chartNoteEl.classList.add('hidden');
    } else if (lastPoints && lastPoints.length >= 2) {
      drawChart(chartCanvas, lastPoints);
      if (chartSubEl) chartSubEl.textContent = 'Line chart of closing prices.';
      if (chartNoteEl) {
        chartNoteEl.textContent = 'Candlestick data is unavailable for this range' + (chartErr ? ' (' + chartErr + ')' : '') + ' — showing a line chart of closing prices instead. No candles are fabricated.';
        chartNoteEl.classList.remove('hidden');
      }
    } else {
      drawChart(chartCanvas, []);
      if (chartSubEl) chartSubEl.textContent = '';
      if (chartNoteEl) {
        chartNoteEl.textContent = 'No chart data is available for this range' + (chartErr ? ' (' + chartErr + ')' : '') + '.';
        chartNoteEl.classList.remove('hidden');
      }
    }
  }

  async function loadRange(range) {
    chartRange = range;
    chartErr = '';
    if (!chartSource) return;
    const myChart = ++chartReq;
    if (chartSubEl) chartSubEl.textContent = 'Loading ' + range + ' candles…';
    chartBtns.forEach(b => { b.disabled = true; });
    try {
      if (chartSource.kind === 'coin') {
        try {
          const rows = await cg(`/coins/${encodeURIComponent(chartSource.id)}/ohlc`, { vs_currency: 'usd', days: RANGE_DAYS[range] });
          if (myChart !== chartReq) return;
          const c = toCandlesOhlc(rows);
          if (c.length >= 2) {
            lastCandles = c;
            lastPoints = c.map(k => ({ t: k.t, v: k.c }));
          } else {
            lastCandles = null;
            chartErr = 'too few candles returned';
          }
        } catch (e) {
          if (myChart !== chartReq) return;
          lastCandles = null;
          chartErr = String(e.message || e).slice(0, 120);
          try {
            const mc = await cg(`/coins/${encodeURIComponent(chartSource.id)}/market_chart`, { vs_currency: 'usd', days: RANGE_DAYS[range] });
            if (myChart !== chartReq) return;
            lastPoints = (mc.prices || []).map(([t, v]) => ({ t, v })).filter(p => p.v != null);
          } catch { /* keep the previous line points */ }
        }
      } else {
        const spec = POOL_TF[range];
        try {
          const res = await cg(`/onchain/networks/solana/pools/${encodeURIComponent(chartSource.pool)}/ohlcv/${spec.tf}`, { aggregate: spec.aggregate, limit: spec.limit });
          if (myChart !== chartReq) return;
          const list = (res && res.data && res.data.attributes && res.data.attributes.ohlcv_list) || [];
          const c = toCandlesPool(list);
          if (c.length >= 2) {
            lastCandles = c;
            lastPoints = c.map(k => ({ t: k.t, v: k.c }));
          } else {
            lastCandles = null;
            lastPoints = [];
            chartErr = 'too few candles returned';
          }
        } catch (e) {
          if (myChart !== chartReq) return;
          lastCandles = null;
          lastPoints = [];
          chartErr = String(e.message || e).slice(0, 120);
        }
      }
    } finally {
      if (myChart === chartReq) {
        chartBtns.forEach(b => { b.disabled = false; });
        redrawChart();
      }
    }
  }

  // Build the chart card (pair strip + Chart/Trades/Depth tabs + timeframe
  // buttons + canvas + note) and wire it.
  // pair = { symbol, price, change24 } for the strip; may be null.
  function setupChartCard(extraAttrib, pair) {
    const card = el(`<div class="card">
      <div class="pair-strip">
        <span class="pair-name">${pair ? esc(pair.symbol + ' / USD') : ''}</span>
        <span class="pair-price">${pair && pair.price != null ? esc(fmt.price(pair.price)) : ''}</span>
        <span class="pair-change ${pair && pair.change24 != null ? (pair.change24 >= 0 ? 'up' : 'down') : ''}">${pair && pair.change24 != null ? esc(fmt.pct(pair.change24)) : ''}</span>
      </div>
      <div class="chart-tabs">
        <button class="ctab active" data-ctab="chart">Chart</button>
        <button class="ctab" data-ctab="trades">Trades</button>
        <button class="ctab" data-ctab="depth">Depth</button>
      </div>
      <div class="chart-head"><h3 style="margin:0">Price chart (USD)</h3>
        <span class="tf-btns">
          <button class="btn btn-ghost tf" data-range="1D">1D</button>
          <button class="btn btn-ghost tf" data-range="7D">7D</button>
          <button class="btn btn-ghost tf" data-range="30D">30D</button>
        </span>
      </div>
      <div class="chart-view">
        <p class="ohlc-legend"></p>
        <p class="hint chart-sub"></p>
        <canvas class="chart"></canvas>
        <p class="hint chart-note hidden"></p>
      </div>
      <div class="chart-trades hidden"></div>
      <div class="chart-depth hidden"></div>
      <p class="attrib">Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a>${extraAttrib || ''}</p>
    </div>`);
    chartCanvas = card.querySelector('canvas');
    chartTitleEl = card.querySelector('h3');
    chartSubEl = card.querySelector('.chart-sub');
    chartNoteEl = card.querySelector('.chart-note');
    chartLegendEl = card.querySelector('.ohlc-legend');
    chartBtns = [...card.querySelectorAll('.tf')];
    chartBtns.forEach(b => b.addEventListener('click', () => {
      if (b.dataset.range !== chartRange) loadRange(b.dataset.range);
    }));

    // Chart / Trades / Depth tabs (structure mirrors a spot trade page;
    // Trades shows YOUR paper trades in this token, Depth is honestly empty
    // for AMM pools — there is no order book to show).
    const ctabBtns = [...card.querySelectorAll('.ctab')];
    const chartView = card.querySelector('.chart-view');
    const tradesView = card.querySelector('.chart-trades');
    const depthView = card.querySelector('.chart-depth');
    const tfWrap = card.querySelector('.tf-btns');
    function renderTradesPane() {
      let rows = [];
      try {
        const st = loadPaperState();
        const sym = (lastToken && lastToken.symbol ? lastToken.symbol : '').toUpperCase();
        rows = (st.trades || []).filter(t => String(t.symbol || '').toUpperCase() === sym).slice(-10).reverse();
      } catch { rows = []; }
      if (!rows.length) {
        tradesView.innerHTML = '<p class="muted">No paper trades yet for this token. Place one from the Trade Ticket — your simulated trades in this token will appear here.</p>';
        return;
      }
      tradesView.innerHTML = '<p class="hint">Your paper trades in this token (simulated, stored locally only).</p>'
        + '<table><thead><tr><th>Time</th><th>Side</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Total</th></tr></thead><tbody>'
        + rows.map(t => '<tr><td>' + esc(new Date(t.ts).toLocaleString('en-US')) + '</td>'
          + '<td>' + (t.side === 'BUY' ? '<span class="badge buy">BUY</span>' : '<span class="badge" style="color:var(--danger);border-color:var(--danger)">SELL</span>') + '</td>'
          + '<td class="num">' + fmt.num(t.qty, 6) + '</td>'
          + '<td class="num">' + fmt.price(t.price) + '</td>'
          + '<td class="num">' + fmt.usd(t.qty * t.price) + '</td></tr>').join('')
        + '</tbody></table>';
    }
    function renderDepthPane() {
      const tokenKind = chartSource && chartSource.kind === 'token';
      depthView.innerHTML = '<p class="muted">'
        + (tokenKind
          ? 'No order book or depth chart for this token: long-tail Solana tokens trade against AMM liquidity pools, not a central limit order book — there is no bid/ask ladder to show. See Pool activity (right) for live pool volume, liquidity and 24h buy/sell counts.'
          : 'No depth data for this coin: the CoinGecko API does not publish an order book, so TailTerminal shows no fabricated depth chart.')
        + '</p>';
    }
    function showCTab(name) {
      ctabBtns.forEach(b => b.classList.toggle('active', b.dataset.ctab === name));
      chartView.classList.toggle('hidden', name !== 'chart');
      tradesView.classList.toggle('hidden', name !== 'trades');
      depthView.classList.toggle('hidden', name !== 'depth');
      tfWrap.classList.toggle('hidden', name !== 'chart');
      if (name === 'trades') renderTradesPane();
      if (name === 'depth') renderDepthPane();
    }
    ctabBtns.forEach(b => b.addEventListener('click', () => showCTab(b.dataset.ctab)));

    raf(() => redrawChart());
    return card;
  }

  // ---- view builders ----

  function statCard(label, value, cls) {
    return `<div class="card"><div class="muted small">${esc(label)}</div><div class="${cls || ''}" style="font-size:20px;font-weight:700">${value}</div></div>`;
  }

  function riskRow(label, value, note, cls) {
    return `<div class="kv"><span class="k">${esc(label)}</span><span class="v ${cls || ''}">${value}${note ? `<br><span class="muted small">${esc(note)}</span>` : ''}</span></div>`;
  }

  function actionsCard(token) {
    const card = el(`<div class="card">
      <div class="form-row">
        <button class="btn btn-primary" data-act="sizing">Use in Sizing</button>
        <button class="btn" data-act="paper">Trade (paper)</button>
      </div>
      <p class="hint">Use in Sizing fills the entry price in the Position Sizing tab. Trade (paper) opens Paper Trading with this token selected.</p>
    </div>`);
    card.querySelector('[data-act="sizing"]').addEventListener('click', () => {
      window.TT.select(token);
      window.TT.goTab('sizing');
    });
    card.querySelector('[data-act="paper"]').addEventListener('click', () => {
      window.TT.select(token);
      window.TT.goTab('paper');
    });
    return card;
  }

  function renderCoinView(coin, chartData, ohlcRows, ohlcErr) {
    const md = coin.market_data || {};
    const price = md.current_price ? md.current_price.usd : null;
    const change24 = md.price_change_percentage_24h;
    const change7 = md.price_change_percentage_7d_in_currency ? md.price_change_percentage_7d_in_currency.usd : null;
    const ath = md.ath ? md.ath.usd : null;
    const athChange = md.ath_change_percentage ? md.ath_change_percentage.usd : null;
    const fdv = md.fully_diluted_valuation ? md.fully_diluted_valuation.usd : null;
    const mcap = md.market_cap ? md.market_cap.usd : null;
    const fdvMcap = (fdv != null && mcap) ? fdv / mcap : null;
    const desc = coin.description && coin.description.en
      ? coin.description.en.replace(/<[^>]*>/g, '').slice(0, 320) : '';
    const homepage = coin.links && coin.links.homepage ? coin.links.homepage.find(u => u) : null;

    const points = (chartData && chartData.prices ? chartData.prices : [])
      .map(([t, v]) => ({ t, v }))
      .filter(p => p.v != null);
    lastPoints = points;
    const candles = toCandlesOhlc(ohlcRows);
    lastCandles = candles.length >= 2 ? candles : null;
    chartErr = lastCandles ? '' : (ohlcErr || 'OHLC endpoint returned no usable candles');
    chartSource = { kind: 'coin', id: coin.id };
    chartRange = '7D';

    body.innerHTML = '';
    const head = el(`<div class="card">
      <h2 style="margin-top:0">${esc(coin.name || '')} <span class="muted">${esc((coin.symbol || '').toUpperCase())}</span></h2>
      <p class="muted small">CoinGecko id: ${esc(coin.id || '')}${homepage ? ` &middot; <a href="${esc(homepage)}" target="_blank" rel="noopener">Website</a>` : ''}</p>
      ${desc ? `<p class="small">${esc(desc)}${coin.description.en.length > 320 ? '&hellip;' : ''}</p>` : ''}
    </div>`);
    body.appendChild(head);

    const stats = el(`<div class="grid cols-3">
      ${statCard('Price (USD)', esc(fmt.price(price)))}
      ${statCard('24h change', esc(fmt.pct(change24)), change24 >= 0 ? 'up' : 'down')}
      ${statCard('7d change', esc(fmt.pct(change7)), change7 >= 0 ? 'up' : 'down')}
      ${statCard('Market cap', esc(fmt.usd(mcap)))}
      ${statCard('24h volume', esc(fmt.usd(md.total_volume ? md.total_volume.usd : null)))}
      ${statCard('Fully diluted valuation', esc(fmt.usd(fdv)))}
      ${statCard('All-time high', esc(fmt.price(ath)))}
      ${statCard('Circulating supply', esc(fmt.num(md.circulating_supply, 0)))}
      ${statCard('Max supply', md.max_supply != null ? esc(fmt.num(md.max_supply, 0)) : '—')}
    </div>`);
    body.appendChild(stats);

    body.appendChild(setupChartCard('', { symbol: (coin.symbol || '').toUpperCase(), price, change24 }));

    const risk = el(`<div class="card"><h3 style="margin-top:0">Risk signals &mdash; computed by TailTerminal from CoinGecko data, not investment advice</h3>
      ${riskRow('Liquidity (USD)', '—', 'Pool liquidity is not reported by the /coins endpoint; 24h volume above is the closest trading-activity figure.')}
      ${riskRow('FDV / market cap', fdvMcap != null ? esc(fmt.num(fdvMcap, 2)) + '&times;' : '—', fdvMcap != null && fdvMcap > 2 ? 'FDV is well above market cap — most supply is not yet circulating.' : '')}
      ${riskRow('24h change', esc(fmt.pct(change24)), '', change24 >= 0 ? 'up' : 'down')}
      ${riskRow('Drawdown from ATH', athChange != null ? esc(fmt.pct(athChange)) : '—', ath != null && md.ath_date && md.ath_date.usd ? 'ATH ' + esc(fmt.price(ath)) + ' on ' + esc(new Date(md.ath_date.usd).toLocaleDateString('en-US')) + '.' : '', 'down')}
      ${riskRow('Pool age', 'n/a', 'Not a pool token — this is a CoinGecko coin listing.')}
      ${riskRow('Mint / freeze authority', 'n/a', 'Not a pool token — mint/freeze authority is a Solana token attribute, not reported for coin listings.')}
    </div>`);
    body.appendChild(risk);
    body.appendChild(actionsCard(lastToken));
  }

  function renderTokenView(info, pools, ohlcv, ohlcvErr) {
    const attr = (info && info.data && info.data.attributes) || {};
    const pool = pools && pools.length ? pools[0] : null;
    const pa = pool ? pool.attributes || {} : {};
    const price = pa.base_token_price_usd != null ? Number(pa.base_token_price_usd) : null;
    const change24 = pa.price_change_percentage ? pa.price_change_percentage.h24 : null;
    const fdv = pa.fdv_usd != null ? Number(pa.fdv_usd) : null;
    const mcap = pa.market_cap_usd != null ? Number(pa.market_cap_usd) : null;
    const fdvMcap = (fdv != null && mcap) ? fdv / mcap : null;
    const liquidity = pa.reserve_in_usd != null ? Number(pa.reserve_in_usd) : null;
    const volume24 = pa.volume_usd ? Number(pa.volume_usd.h24) : null;
    const poolCreated = pa.pool_created_at || null;
    const dexId = pool && pool.relationships && pool.relationships.dex && pool.relationships.dex.data
      ? pool.relationships.dex.data.id : null;

    const list = (ohlcv && ohlcv.data && ohlcv.data.attributes && ohlcv.data.attributes.ohlcv_list) || [];
    const candles = toCandlesPool(list);
    const points = candles.map(k => ({ t: k.t, v: k.c }));
    lastCandles = candles.length >= 2 ? candles : null;
    lastPoints = points;
    chartErr = lastCandles ? '' : (ohlcvErr || 'pool OHLCV returned no usable candles');
    chartSource = pool ? { kind: 'token', pool: pool.attributes.address } : null;
    chartRange = '30D';

    const high30 = points.length ? Math.max(...points.map(p => p.v)) : null;
    const lastClose = points.length ? points[points.length - 1].v : price;
    const dd30 = (high30 && lastClose != null) ? (lastClose - high30) / high30 * 100 : null;

    const mintAuth = attr.mint_authority ?? attr.mintAuthority ?? null;
    const freezeAuth = attr.freeze_authority ?? attr.freezeAuthority ?? null;
    const authorityText = (mintAuth || freezeAuth)
      ? `Mint: ${mintAuth || '—'} · Freeze: ${freezeAuth || '—'}`
      : 'not disclosed by this endpoint';

    const websites = Array.isArray(attr.websites) ? attr.websites.filter(u => u) : [];

    body.innerHTML = '';
    const head = el(`<div class="card">
      <h2 style="margin-top:0">${esc(attr.name || lastToken.name || '')} <span class="muted">${esc((attr.symbol || lastToken.symbol || '').toUpperCase())}</span></h2>
      <p class="muted small">Mint: ${esc(lastToken.address || '')}</p>
      <p class="muted small">Top pool: ${esc(pa.name || '—')}${dexId ? ' on ' + esc(dexId) : ''}${poolCreated ? ' &middot; created ' + esc(fmt.timeAgo(new Date(poolCreated).getTime())) : ''}</p>
      ${attr.description ? `<p class="small">${esc(String(attr.description).slice(0, 320))}</p>` : ''}
      ${websites.length ? `<p class="small">${websites.slice(0, 3).map(u => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a>`).join(' &middot; ')}</p>` : ''}
    </div>`);
    body.appendChild(head);

    if (!pool) {
      body.appendChild(el(`<div class="card"><p class="muted">This token was found, but CoinGecko reports no Solana pools for it yet — no price, liquidity or chart is available.</p></div>`));
      body.appendChild(actionsCard(lastToken));
      return;
    }

    const stats = el(`<div class="grid cols-3">
      ${statCard('Price (USD)', esc(fmt.price(price)))}
      ${statCard('24h change', esc(fmt.pct(change24)), change24 >= 0 ? 'up' : 'down')}
      ${statCard('Liquidity (USD)', esc(fmt.usd(liquidity)))}
      ${statCard('FDV', esc(fmt.usd(fdv)))}
      ${statCard('Market cap', esc(fmt.usd(mcap)))}
      ${statCard('24h volume', esc(fmt.usd(volume24)))}
    </div>`);
    body.appendChild(stats);

    body.appendChild(setupChartCard(' · On-chain data provided by <a href="https://www.geckoterminal.com" target="_blank" rel="noopener">GeckoTerminal</a>', { symbol: (attr.symbol || lastToken.symbol || '').toUpperCase(), price, change24 }));

    const risk = el(`<div class="card"><h3 style="margin-top:0">Risk signals &mdash; computed by TailTerminal from CoinGecko data, not investment advice</h3>
      ${riskRow('Liquidity (USD)', esc(fmt.usd(liquidity)), liquidity != null && liquidity < 50000 ? 'Low liquidity — thin pools can move fast on small orders.' : '')}
      ${riskRow('FDV / market cap', fdvMcap != null ? esc(fmt.num(fdvMcap, 2)) + '&times;' : '—', fdvMcap != null && fdvMcap > 2 ? 'FDV is well above market cap — most supply is not yet circulating.' : '')}
      ${riskRow('24h change', esc(fmt.pct(change24)), '', change24 >= 0 ? 'up' : 'down')}
      ${riskRow('Drawdown from 30d high', dd30 != null ? esc(fmt.pct(dd30)) : '—', 'Based on the 30-day daily-close OHLCV from this pool; no all-time-high figure is reported for on-chain pools.', 'down')}
      ${riskRow('Pool age', poolCreated ? esc(fmt.timeAgo(new Date(poolCreated).getTime())) + ' (' + esc(new Date(poolCreated).toLocaleDateString('en-US')) + ')' : '—', poolCreated && (Date.now() - new Date(poolCreated).getTime() < 7 * 864e5) ? 'Pool is less than a week old.' : '')}
      ${riskRow('Mint / freeze authority', esc(authorityText), 'Reported only if the endpoint discloses it.')}
    </div>`);
    body.appendChild(risk);
    body.appendChild(actionsCard(lastToken));
  }

  // ---- loading ----

  async function load(token) {
    current = { ...token };
    lastToken = { ...token };
    input.value = token.kind === 'token' ? token.address : token.id;
    const myReq = ++requestId;
    const label = token.kind === 'token'
      ? (token.name || token.address)
      : (token.name || token.id);
    showLoading(label);
    loadBtn.disabled = true;
    try {
      if (token.kind === 'coin') {
        let ohlcErr = '';
        const [coin, chart, ohlcRows] = await Promise.all([
          cg(`/coins/${encodeURIComponent(token.id)}`, { localization: 'false', tickers: 'false', market_data: 'true', community_data: 'false', developer_data: 'false', sparkline: 'false' }),
          cg(`/coins/${encodeURIComponent(token.id)}/market_chart`, { vs_currency: 'usd', days: '7' }),
          // OHLC must not fail the whole view: on error the line chart is the fallback.
          cg(`/coins/${encodeURIComponent(token.id)}/ohlc`, { vs_currency: 'usd', days: '7' })
            .catch((e) => { ohlcErr = String(e.message || e).slice(0, 120); return null; }),
        ]);
        if (myReq !== requestId) return;
        lastToken = { kind: 'coin', id: coin.id, symbol: (coin.symbol || '').toUpperCase(), name: coin.name };
        window.TT.select(lastToken); // sync shared state; same key, so no reload loop
        renderCoinView(coin, chart, ohlcRows, ohlcErr);
      } else {
        const [info, poolsRes] = await Promise.all([
          cg(`/onchain/networks/solana/tokens/${encodeURIComponent(token.address)}/info`),
          cg(`/onchain/networks/solana/tokens/${encodeURIComponent(token.address)}/pools`, { page: '1' }),
        ]);
        if (myReq !== requestId) return;
        const pools = (poolsRes && poolsRes.data) || [];
        let ohlcv = null;
        let ohlcvErr = '';
        if (pools.length && pools[0].attributes && pools[0].attributes.address) {
          try {
            ohlcv = await cg(`/onchain/networks/solana/pools/${encodeURIComponent(pools[0].attributes.address)}/ohlcv/day`, { aggregate: '1', limit: '30' });
          } catch (e) {
            // Chart data is optional: the view still renders without candles.
            ohlcvErr = String(e.message || e).slice(0, 120);
          }
          if (myReq !== requestId) return;
        }
        const attr = (info && info.data && info.data.attributes) || {};
        lastToken = { kind: 'token', address: token.address, id: token.address, symbol: (attr.symbol || '').toUpperCase(), name: attr.name || token.name };
        window.TT.select(lastToken);
        renderTokenView(info, pools, ohlcv, ohlcvErr);
      }
    } catch (e) {
      if (myReq !== requestId) return;
      showError(e.message || String(e), token);
    } finally {
      if (myReq === requestId) loadBtn.disabled = false;
    }
  }

  // ---- search ----

  function doSearch() {
    const raw = input.value.trim();
    if (!raw) {
      showEmpty('Enter a CoinGecko coin id (e.g. solana) or a Solana mint address to load a token.');
      return;
    }
    if (looksLikeMint(raw)) {
      load({ kind: 'token', address: raw, symbol: '', name: raw.slice(0, 4) + '…' + raw.slice(-4) });
    } else {
      load({ kind: 'coin', id: raw.toLowerCase(), symbol: '', name: raw });
    }
  }

  loadBtn.addEventListener('click', doSearch);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });

  // ---- refresh when another tab selects a token ----

  document.addEventListener('tt:select', (e) => {
    const t = e.detail;
    if (!t || tokenKey(t) === tokenKey(current)) return;
    load(t);
  });

  // ---- chart redraw on resize ----

  window.addEventListener('resize', () => {
    redrawChart();
  });

  load(current);
}
