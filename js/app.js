// TailTerminal — app shell: tab router, shared selected-token state, settings.
import './xmas.js'; // optional Christmas & New Year theme (self-initialising)
import { getSettings, saveSettings } from './api.js';
import { initHeaderWallet } from './wallet.js'; // global header wallet button (all tabs)
import { renderTerminal } from './terminal.js';
import { renderDiscovery } from './discovery.js';
import { renderSizing } from './sizing.js';
import { renderBacktest } from './backtest.js';
import { renderFutures } from './futures.js';
import { renderBot } from './bot.js';
import { renderWhale } from './whale.js';
import { renderLending } from './lending.js';
import { renderStaking } from './staking.js';
import { renderSolana } from './solana.js';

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
  sizing: renderSizing,
  backtest: renderBacktest,
  futures: renderFutures,
  bot: renderBot,
  whale: renderWhale,
  lending: renderLending,
  staking: renderStaking,
  solana: renderSolana,
};
const done = {};

function showTab(name) {
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
  const panel = document.getElementById('tab-' + name);
  if (!done[name]) {
    done[name] = true;
    try {
      RENDERERS[name](panel);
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

// ---- settings modal ----
const modal = document.getElementById('settings-modal');
const keyTypeEl = document.getElementById('key-type');
const keyInputEl = document.getElementById('key-input');
const apiStatusEl = document.getElementById('api-status');

function refreshApiStatus() {
  const s = getSettings();
  apiStatusEl.textContent = s.keyType === 'none' ? 'API: keyless' : 'API: ' + s.keyType + ' key';
}

function openSettings() {
  const s = getSettings();
  keyTypeEl.value = s.keyType;
  keyInputEl.value = s.key || '';
  modal.classList.remove('hidden');
}

document.getElementById('settings-btn').addEventListener('click', openSettings);
document.getElementById('settings-close').addEventListener('click', () => modal.classList.add('hidden'));
modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.add('hidden'); });
document.getElementById('key-save').addEventListener('click', () => {
  const keyType = keyTypeEl.value;
  const key = keyInputEl.value.trim();
  if (keyType !== 'none' && !key) { alert('Paste your API key, or choose "None — keyless".'); return; }
  saveSettings({ keyType, key: keyType === 'none' ? '' : key });
  refreshApiStatus();
  modal.classList.add('hidden');
});
document.getElementById('key-clear').addEventListener('click', () => {
  saveSettings({ keyType: 'none', key: '' });
  keyTypeEl.value = 'none';
  keyInputEl.value = '';
  refreshApiStatus();
});

refreshApiStatus();
initHeaderWallet(); // global wallet button in the header (all tabs)
// Deep-link: index.html#futures (or any tab name) opens that tab directly.
const initialTab = (typeof location !== 'undefined' ? location.hash || '' : '').slice(1);
showTab(RENDERERS[initialTab] ? initialTab : 'terminal');
