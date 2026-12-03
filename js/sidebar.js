// TailTerminal — Polyester-style hamburger sidebar drawer (left slide-over).
// Additional navigation only: the top tab bar stays as-is. Every item works;
// items with no TailTerminal equivalent (Listings, Community, Platform,
// Press, Changelog, Brand Kit, Scan, Zipper, API Keys, Gateway) are absent
// by design — no dead buttons.
//
// Social links: Telegram and Discord have not been provided by the owner
// yet. They live in SOCIAL_LINKS with empty values and their rows stay
// hidden until a link is set — when the links arrive, only the config
// below changes.
import { HACKATHON_DATES } from './calendar.js';
import { esc } from './api.js';

export const SOCIAL_LINKS = {
  x: 'https://x.com/CrisyeHet93',
  github: 'https://github.com/Crisyehetharia',
  youtube: 'https://www.youtube.com/@crisyehet93',
  telegram: 'https://t.me/CrisyeHet93',
  discord: 'https://discord.com/users/589838800272752641',
};

const SOCIAL_LABELS = {
  x: 'X / Twitter',
  github: 'GitHub',
  youtube: 'YouTube',
  telegram: 'Telegram',
  discord: 'Discord',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtAnnDate(key) {
  const parts = key.split('-').map(Number);
  return parts[2] + ' ' + MONTHS[parts[1] - 1] + ' ' + parts[0];
}

// Announcements derived from the same constants as the calendar widget.
export const ANNOUNCEMENTS = Object.entries(HACKATHON_DATES).map(([key, v]) => ({
  date: fmtAnnDate(key),
  title: v.title,
}));

export const PRIVACY_TEXT = 'TailTerminal is a paper-trading demo. No real funds move and there are no accounts: your settings, paper balances and trade history live only in this browser (localStorage). If you enter a CoinGecko key, it is stored only in this browser and is never sent to any server of ours. The demo identity check never uploads or saves your photo.';
export const TERMS_TEXT = 'Use TailTerminal at your own risk. Paper trades are simulations against live prices — nothing here moves real funds and nothing here is financial advice. Live prices come from CoinGecko; scores, labels and signals are computed by TailTerminal. The identity check is a demo prototype, not a real verification.';

// Only rows with a configured link are rendered — never a dead button.
export function visibleSocials(links = SOCIAL_LINKS) {
  return Object.entries(links)
    .filter(([, url]) => typeof url === 'string' && url.trim() !== '')
    .map(([key, url]) => ({ key, label: SOCIAL_LABELS[key] || key, url: url.trim() }));
}

export function renderSocials(container) {
  if (!container) return;
  container.innerHTML = visibleSocials().map((s) =>
    `<a class="side-item" href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.label)}</a>`).join('');
}

export function renderAnnouncements(container) {
  if (!container) return;
  container.innerHTML = ANNOUNCEMENTS.map((a) =>
    `<div class="side-ann"><b>${esc(a.date)}</b><span>${esc(a.title)}</span></div>`).join('');
}

function goTab(name) {
  if (typeof window !== 'undefined' && window.TT && typeof window.TT.goTab === 'function') {
    window.TT.goTab(name);
  }
}

// Open the header Deposit/Withdraw dropdown (idempotent: the header button
// toggles, so only click it when the menu is closed) and focus the field
// that matches the requested mode.
function openDepwd(mode) {
  const btn = document.getElementById('depwd-btn');
  const menu = document.getElementById('depwd-menu');
  if (!btn || !menu) return;
  if (menu.classList.contains('hidden')) btn.click();
  const targetId = mode === 'withdraw' ? 'tt-depwd-dest'
    : mode === 'address' ? 'tt-depwd-addr' : 'tt-depwd-amt';
  const el = document.getElementById(targetId);
  if (!el) return;
  if (mode === 'address') {
    try { if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' }); } catch { /* non-browser env */ }
    el.classList.add('addr-flash');
    setTimeout(() => el.classList.remove('addr-flash'), 1500);
    return;
  }
  try { el.focus(); } catch { /* non-browser env */ }
}

export function navigate(action) {
  switch (action) {
    case 'markets': goTab('markets'); break;
    case 'spot': goTab('terminal'); break;
    case 'swap': goTab('solana'); break;
    case 'dashboard': goTab('terminal'); break;
    case 'orders': goTab('futures'); break;
    case 'trades': {
      goTab('terminal');
      const hist = document.getElementById('tt-btab-history');
      if (hist) hist.click();
      break;
    }
    case 'deposit': openDepwd('deposit'); break;
    case 'withdraw': openDepwd('withdraw'); break;
    case 'addressbook': openDepwd('address'); break;
    case 'settings': {
      const b = document.getElementById('settings-btn');
      if (b) b.click();
      break;
    }
    default: break;
  }
}

export function initSidebar() {
  const drawer = document.getElementById('sidebar-drawer');
  const overlay = document.getElementById('sidebar-overlay');
  const menuBtn = document.getElementById('menu-btn');
  if (!drawer || !overlay || !menuBtn) return;

  renderSocials(document.getElementById('sidebar-socials'));
  renderAnnouncements(document.getElementById('sidebar-announcements'));

  const menuView = document.getElementById('sidebar-menu');
  const legalView = document.getElementById('sidebar-legal');
  const legalTitle = document.getElementById('sidebar-legal-title');
  const legalBody = document.getElementById('sidebar-legal-body');

  function showMenu() {
    if (menuView) menuView.classList.remove('hidden');
    if (legalView) legalView.classList.add('hidden');
  }
  function openSidebar() {
    showMenu();
    drawer.classList.remove('hidden');
    overlay.classList.remove('hidden');
  }
  function closeSidebar() {
    drawer.classList.add('hidden');
    overlay.classList.add('hidden');
  }
  function showLegal(kind) {
    if (kind === 'privacy') {
      if (legalTitle) legalTitle.textContent = 'Privacy Policy';
      if (legalBody) legalBody.textContent = PRIVACY_TEXT;
    } else {
      if (legalTitle) legalTitle.textContent = 'Terms of Service';
      if (legalBody) legalBody.textContent = TERMS_TEXT;
    }
    if (menuView) menuView.classList.add('hidden');
    if (legalView) legalView.classList.remove('hidden');
  }

  menuBtn.addEventListener('click', openSidebar);
  const closeBtn = document.getElementById('sidebar-close');
  if (closeBtn) closeBtn.addEventListener('click', closeSidebar);
  overlay.addEventListener('click', closeSidebar);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !drawer.classList.contains('hidden')) closeSidebar();
  });

  drawer.addEventListener('click', (e) => {
    if (e.target.closest('#sidebar-legal-back')) { showMenu(); return; }
    const legal = e.target.closest('[data-legal]');
    if (legal) { showLegal(legal.dataset.legal); return; }
    const nav = e.target.closest('[data-nav]');
    if (!nav) return;
    // Stop the click reaching the document-level dropdown closers (the
    // Deposit/Withdraw menu would otherwise close the moment it opens).
    e.stopPropagation();
    closeSidebar();
    navigate(nav.dataset.nav);
  });
}
