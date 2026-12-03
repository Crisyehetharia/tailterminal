// CoinGecko API client — keyless Demo by default, optional user key in localStorage.
// Keyless mode is ~5 req/min per IP, so responses are cached aggressively and
// requests are serialized through a queue with a minimum interval.
// A user key is NEVER sent anywhere except api.coingecko.com / pro-api.coingecko.com.

const API_BASE = 'https://api.coingecko.com/api/v3';
const PRO_BASE = 'https://pro-api.coingecko.com/api/v3';

const CACHE = new Map(); // key -> { at, data }
let queue = Promise.resolve();

export const DEFAULT_SLIPPAGE_PCT = 0.1; // simulated execution slippage, %
export const MAX_SLIPPAGE_PCT = 5;         // settings UI caps the value here

// Display / localization settings (all stored in the same `tt_settings`
// object as the API key + slippage). Every value is validated against an
// allowlist on read — anything missing or invalid falls back to the
// default, never a guessed value.
export const NUMBER_FORMATS = {
  us: { group: ',', dec: '.', label: '1,234,567.89' },
  eu: { group: '.', dec: ',', label: '1.234.567,89' },
  fr: { group: ' ', dec: ',', label: '1 234 567,89' },
};
export const NUMBER_FORMAT_KEYS = Object.keys(NUMBER_FORMATS);
export const DATE_FORMAT_KEYS = ['mdy', 'dmy', 'ymd']; // MM/DD/YYYY, DD/MM/YYYY, YYYY-MM-DD
export const TIME_FORMAT_KEYS = ['12h', '24h'];
export const TIMEZONES = ['Asia/Jakarta', 'Asia/Singapore', 'UTC', 'America/New_York', 'America/Los_Angeles', 'Europe/London'];
export const CURRENCY_KEYS = ['USD', 'IDR', 'EUR'];
export const FONT_KEYS = ['system', 'mono'];
export const WEEK_BEGIN_KEYS = ['monday', 'sunday'];

export function getSettings() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem('tt_settings') || '{}') || {}; } catch { s = {}; }
  return {
    keyType: s.keyType || 'none',
    key: s.key || '',
    slippagePct: getSlippagePct(s.slippagePct),
    hideBalances: s.hideBalances === true,
    numberFormat: NUMBER_FORMAT_KEYS.includes(s.numberFormat) ? s.numberFormat : 'us',
    dateFormat: DATE_FORMAT_KEYS.includes(s.dateFormat) ? s.dateFormat : 'mdy',
    timeFormat: TIME_FORMAT_KEYS.includes(s.timeFormat) ? s.timeFormat : '12h',
    timezone: TIMEZONES.includes(s.timezone) ? s.timezone : 'Asia/Jakarta',
    currency: CURRENCY_KEYS.includes(s.currency) ? s.currency : 'USD',
    font: FONT_KEYS.includes(s.font) ? s.font : 'system',
    weekBeginsOn: WEEK_BEGIN_KEYS.includes(s.weekBeginsOn) ? s.weekBeginsOn : 'monday',
  };
}

// The display settings (everything except key/keyType/slippagePct).
// Used to decide whether saving settings must reload the page so the new
// display takes effect on already-rendered tabs.
export const DISPLAY_SETTING_KEYS = ['hideBalances', 'numberFormat', 'dateFormat', 'timeFormat', 'timezone', 'currency', 'font', 'weekBeginsOn'];

// Shared simulated-execution slippage for spot, futures and backtester
// market fills (one setting, default 0.1%). Accepts an explicit raw value
// for testing; otherwise reads tt_settings. Anything missing, non-numeric
// or outside 0–5% falls back to the default — never a guessed value.
export function getSlippagePct(raw) {
  const v = raw !== undefined ? Number(raw) : (() => {
    try { return Number(JSON.parse(localStorage.getItem('tt_settings') || '{}').slippagePct); } catch { return NaN; }
  })();
  return Number.isFinite(v) && v >= 0 && v <= MAX_SLIPPAGE_PCT ? v : DEFAULT_SLIPPAGE_PCT;
}

// Pure: execution price shifted by the FULL slippage tolerance, adverse to
// the trader (worst-case, deterministic — no randomness, no hidden cost).
// worse = +1: the buyer pays more (spot BUY, futures long open, close short).
// worse = -1: the seller gets less (spot SELL, futures short open, close long).
export function slipPrice(price, pct, worse) {
  if (!Number.isFinite(price) || price <= 0) return null;
  const s = (Number.isFinite(pct) ? pct : DEFAULT_SLIPPAGE_PCT) / 100;
  return worse > 0 ? price * (1 + s) : price * (1 - s);
}

export function saveSettings(s) {
  localStorage.setItem('tt_settings', JSON.stringify(s));
  CACHE.clear();
}

// ---- USDT -> IDR / EUR rates (display currency only) ----
// Each cached in localStorage as { rate, at }; refreshed at most once an
// hour. fmt is synchronous, so it only ever reads this cache — when no
// rate is cached, amounts fall back to USD and the Settings drawer says
// so. Both rates come from ONE /simple/price call (vs_currencies=idr,eur)
// so a refresh never costs two queued requests.
const IDR_RATE_KEY = 'tt_idr_rate';
const EUR_RATE_KEY = 'tt_eur_rate';
const FX_RATE_TTL_MS = 3600e3;

export function getIdrRateInfo() {
  try {
    const v = JSON.parse(localStorage.getItem(IDR_RATE_KEY) || 'null');
    if (v && Number.isFinite(v.rate) && v.rate > 0 && Number.isFinite(v.at)) return v;
  } catch { /* fall through */ }
  return null;
}

export function getEurRateInfo() {
  try {
    const v = JSON.parse(localStorage.getItem(EUR_RATE_KEY) || 'null');
    if (v && Number.isFinite(v.rate) && v.rate > 0 && Number.isFinite(v.at)) return v;
  } catch { /* fall through */ }
  return null;
}

// One fetch for both rates; writes whichever rates came back, each with
// a fresh timestamp. Returns { idr, eur } (either may be missing).
async function refreshFxRates() {
  const out = {};
  try {
    const data = await cg('/simple/price', { ids: 'tether', vs_currencies: 'idr,eur' }, { ttl: FX_RATE_TTL_MS });
    const now = Date.now();
    const idr = Number(data?.tether?.idr);
    if (Number.isFinite(idr) && idr > 0) {
      const info = { rate: idr, at: now };
      try { localStorage.setItem(IDR_RATE_KEY, JSON.stringify(info)); } catch { /* ignore */ }
      out.idr = info;
    }
    const eur = Number(data?.tether?.eur);
    if (Number.isFinite(eur) && eur > 0) {
      const info = { rate: eur, at: now };
      try { localStorage.setItem(EUR_RATE_KEY, JSON.stringify(info)); } catch { /* ignore */ }
      out.eur = info;
    }
  } catch { /* keep the old cache (or null) — the UI falls back to USD */ }
  return out;
}

export async function refreshIdrRate() {
  const cached = getIdrRateInfo();
  if (cached && Date.now() - cached.at < FX_RATE_TTL_MS) return cached;
  const out = await refreshFxRates();
  return out.idr || cached;
}

export async function refreshEurRate() {
  const cached = getEurRateInfo();
  if (cached && Date.now() - cached.at < FX_RATE_TTL_MS) return cached;
  const out = await refreshFxRates();
  return out.eur || cached;
}

// Display currency: USD always works; IDR/EUR only when a cached rate exists.
function getCurrency() {
  const s = getSettings();
  if (s.currency === 'IDR') {
    const info = getIdrRateInfo();
    if (info) return { code: 'IDR', rate: info.rate };
  }
  if (s.currency === 'EUR') {
    const info = getEurRateInfo();
    if (info) return { code: 'EUR', rate: info.rate };
  }
  return { code: 'USD', rate: 1 };
}

export function balancesHidden() {
  try { return getSettings().hideBalances === true; } catch { return false; }
}

function minIntervalMs() {
  const { keyType } = getSettings();
  if (keyType === 'pro') return 200;   // 500 req/min
  if (keyType === 'demo') return 700;  // 100 req/min
  return 12000;                        // keyless ~5 req/min
}

function buildUrl(path, params) {
  const { keyType } = getSettings();
  const base = keyType === 'pro' ? PRO_BASE : API_BASE;
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  }
  return url.toString();
}

function headers() {
  const { keyType, key } = getSettings();
  if (keyType === 'demo' && key) return { 'x-cg-demo-api-key': key };
  if (keyType === 'pro' && key) return { 'x-cg-pro-api-key': key };
  return {};
}

export async function cg(path, params = {}, opts = {}) {
  const ttl = opts.ttl ?? 60000;
  const key = path + '?' + new URLSearchParams(params || {}).toString();
  const hit = CACHE.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.data;

  const run = async () => {
    const url = buildUrl(path, params);
    let res;
    try {
      res = await fetch(url, { headers: headers() });
    } catch (e) {
      throw new Error('Network error reaching CoinGecko API: ' + e.message);
    }
    if (res.status === 429) {
      const wait = getSettings().keyType === 'none' ? 65000 : 11000;
      await new Promise(r => setTimeout(r, wait));
      res = await fetch(url, { headers: headers() });
    }
    if (!res.ok) {
      let msg = 'CoinGecko API error ' + res.status;
      try { const j = await res.json(); if (j?.status?.error_message) msg += ': ' + j.status.error_message; } catch {}
      throw new Error(msg);
    }
    const data = await res.json();
    CACHE.set(key, { at: Date.now(), data });
    return data;
  };

  // Serialize through the queue so keyless mode never bursts past ~5 req/min.
  const task = queue.then(() => run());
  queue = task.then(
    () => new Promise(r => setTimeout(r, minIntervalMs())),
    () => new Promise(r => setTimeout(r, minIntervalMs())),
  );
  return task;
}

// ---- formatting helpers ----
// Number grouping / decimal separator follow the Number format setting;
// money follows the Currency setting (USD $, IDR Rp at the cached
// USDT->IDR rate, EUR € at the cached USDT->EUR rate — USD fallback when
// no rate is cached). All of these read the settings live on every call,
// so a changed setting takes effect on the next render (the app reloads
// on Save when a display setting changed).
const CURRENCY_SYMBOLS = { USD: '$', IDR: 'Rp', EUR: '€' };
function fmtParts(n, digits) {
  const f = NUMBER_FORMATS[getSettings().numberFormat] || NUMBER_FORMATS.us;
  const fixed = Math.abs(n).toFixed(digits);
  const [i, frac] = fixed.split('.');
  return {
    sign: n < 0 ? '-' : '',
    int: i.replace(/\B(?=(\d{3})+(?!\d))/g, f.group),
    frac: frac || '',
    dec: f.dec,
  };
}

// Fixed digits, grouping + decimal separator per the Number format setting.
function grouped(n, digits) {
  const p = fmtParts(n, digits);
  return p.sign + p.int + (digits > 0 ? p.dec + p.frac : '');
}

// Like toLocaleString maximumFractionDigits: up to `maxDigits` decimals,
// trailing zeros trimmed, grouping + decimal separator per the setting.
function groupedMax(n, maxDigits) {
  let fixed = Math.abs(n).toFixed(maxDigits);
  if (fixed.includes('.')) fixed = fixed.replace(/0+$/, '').replace(/\.$/, '');
  const [i, frac] = fixed.split('.');
  const f = NUMBER_FORMATS[getSettings().numberFormat] || NUMBER_FORMATS.us;
  return (n < 0 ? '-' : '') + i.replace(/\B(?=(\d{3})+(?!\d))/g, f.group) + (frac ? f.dec + frac : '');
}

export const fmt = {
  usd(n, digits = 2) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    const cur = getCurrency();
    const v = n * cur.rate;
    const sym = CURRENCY_SYMBOLS[cur.code] || '$';
    if (Math.abs(v) >= 1e9) return sym + grouped(v / 1e9, 2) + 'B';
    if (Math.abs(v) >= 1e6) return sym + grouped(v / 1e6, 2) + 'M';
    if (Math.abs(v) >= 1e3) return sym + grouped(v / 1e3, 2) + 'K';
    return sym + grouped(v, digits);
  },
  // Balance figure: masked as ••• when Hide Balances is on, otherwise fmt.usd.
  // Prices and trade amounts must use fmt.price / fmt.usd, never this.
  bal(n, digits = 2) {
    return balancesHidden() ? '•••' : fmt.usd(n, digits);
  },
  num(n, digits = 2) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    return groupedMax(Number(n), digits);
  },
  pct(n, digits = 1) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    const sign = n > 0 ? '+' : '';
    return sign + Number(n).toFixed(digits) + '%';
  },
  price(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    const cur = getCurrency();
    const v = n * cur.rate;
    const sym = CURRENCY_SYMBOLS[cur.code] || '$';
    if (v === 0) return sym + '0';
    // Precision tiers follow the CONVERTED value, so an IDR price never
    // shows 8 decimals of rupiah for a sub-cent token.
    if (Math.abs(v) < 0.0001) return sym + grouped(v, 8);
    if (Math.abs(v) < 0.01) return sym + grouped(v, 6);
    if (Math.abs(v) < 1) return sym + grouped(v, 4);
    return sym + groupedMax(v, 2);
  },
  timeAgo(ts) {
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  },
  // Date + time, all three parts driven by settings:
  // Date format (MM/DD/YYYY, DD/MM/YYYY, YYYY-MM-DD), Time format
  // (12/24 hour) and Timezone (via Intl; invalid zones fall back to UTC).
  date(ts) {
    const s = getSettings();
    const tz = TIMEZONES.includes(s.timezone) ? s.timezone : 'Asia/Jakarta';
    const hour12 = s.timeFormat !== '24h';
    let p;
    try {
      const dtf = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12,
      });
      p = {};
      for (const part of dtf.formatToParts(new Date(ts))) p[part.type] = part.value;
    } catch {
      const d = new Date(ts);
      const h24 = d.getUTCHours();
      p = {
        year: String(d.getUTCFullYear()),
        month: String(d.getUTCMonth() + 1).padStart(2, '0'),
        day: String(d.getUTCDate()).padStart(2, '0'),
        hour: String(hour12 ? ((h24 % 12) || 12) : h24).padStart(2, '0'),
        minute: String(d.getUTCMinutes()).padStart(2, '0'),
        dayPeriod: h24 < 12 ? 'AM' : 'PM',
      };
    }
    let hour = p.hour;
    if (hour === '24') hour = '00'; // some engines report midnight as 24 with hour12:false
    const dateStr = s.dateFormat === 'dmy' ? `${p.day}/${p.month}/${p.year}`
      : s.dateFormat === 'ymd' ? `${p.year}-${p.month}-${p.day}`
      : `${p.month}/${p.day}/${p.year}`;
    const timeStr = hour12 ? `${hour}:${p.minute} ${(p.dayPeriod || '').trim()}`.trim() : `${hour}:${p.minute}`;
    return dateStr + ', ' + timeStr;
  },
};

export function el(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// CoinGecko attribution (API Terms §3 + attribution guide, approved form #4):
// "Powered by CoinGecko API" with a hyperlink to the API page, font >= 10px
// (see .attrib / .footer / .hint in css/style.css). Use ATTRIB_HTML wherever
// an attribution is rendered as HTML; the plain text "Powered by CoinGecko
// API" alone is NOT the approved form, so never render it without the link.
export const ATTRIB_LINK = '<a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a>';
export const ATTRIB_HTML = 'Powered by ' + ATTRIB_LINK;
// On-chain panels (GeckoTerminal-sourced /onchain data) may add this too.
export const GECKO_TERMINAL_HTML = 'On-chain data provided by <a href="https://www.geckoterminal.com" target="_blank" rel="noopener">GeckoTerminal</a>';
