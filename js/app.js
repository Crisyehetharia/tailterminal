// TailTerminal — app shell: tab router, shared selected-token state, settings.
import './xmas.js'; // optional Christmas & New Year theme (self-initialising)
import { getSettings, saveSettings, getSlippagePct, MAX_SLIPPAGE_PCT, refreshIdrRate, getIdrRateInfo, refreshEurRate, getEurRateInfo, DISPLAY_SETTING_KEYS } from './api.js';
import { initHeaderWallet } from './wallet.js'; // global header wallet button (all tabs)
import { renderTerminal } from './terminal.js';
import { renderDiscovery } from './discovery.js';
import { renderToken } from './token.js';
import { renderSizing } from './sizing.js';
import { renderBacktest } from './backtest.js';
import { renderFutures } from './futures.js';
import { renderBot } from './bot.js';
import { renderWhale } from './whale.js';
import { renderLending } from './lending.js';
import { renderStaking } from './staking.js';
import { renderSolana } from './solana.js';
import { renderLiquidity } from './liquidity.js';
import { renderRisk } from './risk.js';
import { renderKyc } from './kyc.js';
import { initSidebar } from './sidebar.js';

// Shared state: the token currently selected anywhere in the app.
// { kind: 'coin' (CoinGecko id) | 'token' (Solana mint address), id, address, symbol, name }
window.TT = window.TT || {};
window.TT.selected = { kind: 'coin', id: 'solana', symbol: 'SOL', name: 'Solana' };
window.TT.select = (t) => {
  window.TT.selected = t;
  document.dispatchEvent(new CustomEvent('tt:select', { detail: t }));
};
window.TT.goTab = (name) => showTab(name);

const RENDERERS = {
  terminal: renderTerminal,
  markets: renderDiscovery,
  token: renderToken,
  sizing: renderSizing,
  backtest: renderBacktest,
  futures: renderFutures,
  bot: renderBot,
  whale: renderWhale,
  lending: renderLending,
  staking: renderStaking,
  solana: renderSolana,
  liquidity: renderLiquidity,
  risk: renderRisk,
  kyc: renderKyc,
};
const done = {};

function showTab(name) {
  const panel = document.getElementById('tab-' + name);
  const renderer = RENDERERS[name];
  if (!panel || typeof renderer !== 'function') {
    // Unknown tab: never blank the page. Stay on the current tab and say so.
    const current = document.querySelector('.tab-panel.active');
    if (current && !current.querySelector('.tab-nav-error')) {
      const err = document.createElement('div');
      err.className = 'error tab-nav-error';
      err.textContent = 'This view is not available: ' + name;
      current.prepend(err);
    }
    return;
  }
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
  if (!done[name]) {
    done[name] = true;
    try {
      renderer(panel);
    } catch (e) {
      panel.innerHTML = '<div class="error">Failed to load this tab: ' + e.message + '</div>';
    }
  }
  window.scrollTo({ top: 0 });
  try { history.replaceState(null, '', '#' + name); } catch { /* non-browser env */ }
}

document.getElementById('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (b) showTab(b.dataset.tab);
});

// ---- settings drawer (slide-over) ----
const drawer = document.getElementById('settings-drawer');
const overlay = document.getElementById('settings-overlay');
const keyTypeEl = document.getElementById('key-type');
const keyInputEl = document.getElementById('key-input');
const slippageEl = document.getElementById('slippage-input');
const hideBalancesEl = document.getElementById('hide-balances-input');
const fontEl = document.getElementById('font-input');
const currencyEl = document.getElementById('currency-input');
const numberFormatEl = document.getElementById('number-format-input');
const dateFormatEl = document.getElementById('date-format-input');
const timeFormatEl = document.getElementById('time-format-input');
const timezoneEl = document.getElementById('timezone-input');
const weekBeginsEl = document.getElementById('week-begins-input');
const idrNoteEl = document.getElementById('idr-rate-note');
const apiStatusEl = document.getElementById('api-status');

function refreshApiStatus() {
  const s = getSettings();
  apiStatusEl.textContent = s.keyType === 'none' ? 'API: keyless' : 'API: ' + s.keyType + ' key';
}

// Monospace font setting: a class on <html> (system stacks only).
function applyFontSetting() {
  document.documentElement.classList.toggle('font-mono', getSettings().font === 'mono');
}

// Honest rate note under the Currency row: the cached rate + its age, or
// the USD fallback when no rate has ever been fetched successfully.
// (Element id stays `idr-rate-note` — it now covers the EUR rate too.)
function updateRateNote() {
  if (!idrNoteEl) return;
  const cur = currencyEl.value;
  if (cur === 'IDR') {
    const info = getIdrRateInfo();
    if (info) {
      const mins = Math.max(0, Math.round((Date.now() - info.at) / 60000));
      idrNoteEl.textContent = 'IDR rate: 1 USDT ≈ Rp' + info.rate.toLocaleString('en-US')
        + (mins < 1 ? ' (just now)' : mins < 60 ? ' (updated ' + mins + ' min ago)' : ' (updated ' + Math.round(mins / 60) + ' h ago)')
        + '. Amounts are converted for display only.';
    } else {
      idrNoteEl.textContent = 'IDR rate unavailable — amounts are shown in USD until the rate loads.';
    }
    return;
  }
  if (cur === 'EUR') {
    const info = getEurRateInfo();
    if (info) {
      const mins = Math.max(0, Math.round((Date.now() - info.at) / 60000));
      idrNoteEl.textContent = 'EUR rate: 1 USDT ≈ €' + info.rate.toLocaleString('en-US')
        + (mins < 1 ? ' (just now)' : mins < 60 ? ' (updated ' + mins + ' min ago)' : ' (updated ' + Math.round(mins / 60) + ' h ago)')
        + '. Amounts are converted for display only.';
    } else {
      idrNoteEl.textContent = 'EUR rate unavailable — amounts are shown in USD until the rate loads.';
    }
    return;
  }
  idrNoteEl.textContent = '';
}

async function maybeRefreshFxRate() {
  const cur = getSettings().currency;
  if (cur === 'IDR') { await refreshIdrRate(); updateRateNote(); return; }
  if (cur === 'EUR') { await refreshEurRate(); updateRateNote(); return; }
}

function closeSettings() {
  drawer.classList.add('hidden');
  overlay.classList.add('hidden');
}

function openSettings() {
  const s = getSettings();
  keyTypeEl.value = s.keyType;
  keyInputEl.value = s.key || '';
  slippageEl.value = String(s.slippagePct);
  hideBalancesEl.checked = s.hideBalances;
  fontEl.value = s.font;
  currencyEl.value = s.currency;
  numberFormatEl.value = s.numberFormat;
  dateFormatEl.value = s.dateFormat;
  timeFormatEl.value = s.timeFormat;
  timezoneEl.value = s.timezone;
  weekBeginsEl.value = s.weekBeginsOn;
  updateRateNote();
  drawer.classList.remove('hidden');
  overlay.classList.remove('hidden');
  // Refresh the FX rate in the background while the drawer is open.
  maybeRefreshFxRate();
}

document.getElementById('settings-btn').addEventListener('click', openSettings);
document.getElementById('settings-close').addEventListener('click', closeSettings);
overlay.addEventListener('click', closeSettings);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !drawer.classList.contains('hidden')) closeSettings();
});
document.getElementById('key-save').addEventListener('click', () => {
  const keyType = keyTypeEl.value;
  const key = keyInputEl.value.trim();
  if (keyType !== 'none' && !key) { alert('Paste your API key, or choose "None — keyless".'); return; }
  const slippagePct = Number(slippageEl.value);
  if (!Number.isFinite(slippagePct) || slippagePct < 0 || slippagePct > MAX_SLIPPAGE_PCT) {
    alert('Paper slippage must be between 0 and ' + MAX_SLIPPAGE_PCT + '%.');
    return;
  }
  const before = getSettings();
  const next = {
    ...before,
    keyType, key: keyType === 'none' ? '' : key, slippagePct,
    hideBalances: hideBalancesEl.checked,
    font: fontEl.value,
    currency: currencyEl.value,
    numberFormat: numberFormatEl.value,
    dateFormat: dateFormatEl.value,
    timeFormat: timeFormatEl.value,
    timezone: timezoneEl.value,
    weekBeginsOn: weekBeginsEl.value,
  };
  saveSettings(next);
  refreshApiStatus();
  applyFontSetting();
  // Display settings only take effect on already-rendered tabs after a
  // reload (tabs render once). Key/slippage-only saves keep the old
  // behaviour: close the drawer, no reload.
  const displayChanged = DISPLAY_SETTING_KEYS.some(k => before[k] !== next[k]);
  if (displayChanged) {
    try { location.reload(); } catch { /* non-browser env */ }
    return;
  }
  closeSettings();
});
document.getElementById('key-clear').addEventListener('click', () => {
  // Clear only the key — every other setting (including slippage) is preserved.
  saveSettings({ ...getSettings(), keyType: 'none', key: '' });
  keyTypeEl.value = 'none';
  keyInputEl.value = '';
  refreshApiStatus();
});

refreshApiStatus();
applyFontSetting();
maybeRefreshFxRate();
initHeaderWallet(); // global wallet button in the header (all tabs)
initSidebar(); // hamburger sidebar drawer (additional navigation)
// Deep-link: index.html#futures (or any tab name) opens that tab directly.
const initialTab = (typeof location !== 'undefined' ? location.hash || '' : '').slice(1);
showTab(RENDERERS[initialTab] ? initialTab : 'terminal');
