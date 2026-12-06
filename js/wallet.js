// TailTerminal — shared Phantom wallet state (single source of truth).
// Used by the global header button (visible on every tab) and by the
// Futures tab, which only *displays* the wallet status — it has no
// connect button of its own. solana.js keeps its own tab-local logic and
// stays in sync through the same window.solana events.
//
// Paper trading stays a simulation: the connected wallet is only the
// paper-account identity — no real funds move, nothing executes on-chain.
// Same Phantom pattern as solana.js, kept local so this module is
// self-contained. The public Solana RPC is known to refuse browser
// requests (403 "Access forbidden"), so the balance lookup tries the
// main endpoint first and the PublicNode fallback next (same list as
// realwallet.js) — a failed lookup is shown honestly instead of a
// made-up balance.

import { fmt, esc, balancesHidden } from './api.js';

const WALLET_RPC_URLS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com', // fallback: accepts browser requests
];

export const walletState = {
  address: null, // base58 string, or null when not connected
  balanceLamports: null, // null = not loaded yet
  balanceError: null, // human-readable reason when the lookup failed
};

const subscribers = new Set();
let wired = false;

export function truncAddr(addr) { return addr.slice(0, 4) + '...' + addr.slice(-4); }

// ---------- shared deposit address + withdraw destination ----------
// One source of truth for both the header Deposit/Withdraw menu and the
// Futures panel. The deposit address is always the CONNECTED wallet's real
// address (never a fake/demo address), and the withdraw destination is a
// Solana base58 address the user types, persisted across re-renders.
export const WITHDRAW_DEST_KEY = 'tt_withdraw_dest_v1';

export function isSolAddress(addr) {
  return typeof addr === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr);
}

// '' when the destination is valid, otherwise the exact error shown in the UI.
export function withdrawDestError(dest) {
  return isSolAddress((dest || '').trim()) ? '' : 'Enter a valid Solana wallet address to withdraw to.';
}

export function loadWithdrawDest() {
  try { return localStorage.getItem(WITHDRAW_DEST_KEY) || ''; } catch { return ''; }
}
export function saveWithdrawDest(v) {
  try { localStorage.setItem(WITHDRAW_DEST_KEY, v || ''); } catch { /* ignore */ }
}

// Deposit address row (HTML only). Connected: truncated address (full
// address in title) + Copy button. Not connected: a connect prompt and
// NO address — never a fake one.
export function depositAddressHtml() {
  const d = describeWallet();
  if (!d.connected) {
    return `<div class="kv"><span class="k">Deposit address</span><span class="v muted small">Connect wallet to see your deposit address</span></div>`;
  }
  return `<div class="kv"><span class="k">Deposit address</span><span class="v small" style="word-break:break-all" title="${esc(d.address)}">${esc(d.truncated)}</span></div>
    <div class="row"><button class="btn tt-depaddr-copy" type="button">Copy deposit address</button><span class="muted small tt-depaddr-copy-msg"></span></div>`;
}

export function wireDepositAddressCopy(scopeEl) {
  const btn = scopeEl.querySelector('.tt-depaddr-copy');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const msg = scopeEl.querySelector('.tt-depaddr-copy-msg');
    try {
      await navigator.clipboard.writeText(walletState.address);
      if (msg) msg.textContent = 'Address copied.';
    } catch {
      if (msg) msg.textContent = 'Copy failed — select the address above manually.';
    }
  });
}

// Destination wallet address input (HTML only). Value is restored from
// localStorage so it survives panel re-renders.
export function withdrawDestHtml(inputId) {
  return `<div><label class="small" for="${inputId}">Destination wallet address</label><input id="${inputId}" type="text" placeholder="Destination Solana address" value="${esc(loadWithdrawDest())}" autocomplete="off" spellcheck="false"></div>`;
}

export function wireWithdrawDestInput(scopeEl, inputId) {
  const input = scopeEl.querySelector('#' + inputId);
  if (!input) return;
  input.addEventListener('input', () => saveWithdrawDest(input.value));
}

export function hasPhantom() {
  return typeof window !== 'undefined' && window.solana && window.solana.isPhantom;
}

export function getWalletAddress() { return walletState.address; }

// Pure display snapshot, shared by the header menu and the Futures status
// so both show the same address and balance text.
export function describeWallet(s = walletState) {
  if (!s.address) return { connected: false };
  return {
    connected: true,
    address: s.address,
    truncated: truncAddr(s.address),
    balanceText: s.balanceLamports == null
      ? (s.balanceError ? 'Unavailable' : 'Loading…')
      // Hide Balances masks the actual figure only — Loading/Unavailable
      // states stay honest (there is nothing to hide in them).
      : (balancesHidden() ? '•••' : fmt.num(s.balanceLamports / 1e9, 6)) + ' SOL',
  };
}

export function subscribeWallet(cb) {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}

function notify() {
  const snap = { ...walletState };
  subscribers.forEach((cb) => { try { cb(snap); } catch { /* ignore */ } });
}

async function fetchBalance() {
  let lastErr = null;
  for (const url of WALLET_RPC_URLS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [walletState.address] }),
      });
      if (!res.ok) throw new Error('Solana RPC error ' + res.status);
      const j = await res.json();
      if (j.error) throw new Error('Solana RPC: ' + (j.error.message || 'unknown error'));
      if (!j.result || typeof j.result.value !== 'number') throw new Error('Solana RPC: unexpected response');
      return j.result.value; // lamports
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Solana RPC request failed');
}

export async function refreshWalletBalance() {
  if (!walletState.address) return;
  walletState.balanceError = null;
  try {
    walletState.balanceLamports = await fetchBalance();
  } catch (e) {
    walletState.balanceLamports = null;
    walletState.balanceError = /403|Access forbidden/i.test(e.message || '')
      ? 'the public Solana RPC refuses browser requests (main endpoint and fallback both tried)'
      : (e.message || 'unknown error');
  }
  notify();
}

export async function connectWallet() {
  const resp = await window.solana.connect();
  walletState.address = resp.publicKey.toString();
  walletState.balanceLamports = null;
  walletState.balanceError = null;
  notify();
  await refreshWalletBalance();
  return walletState.address;
}

export async function disconnectWallet() {
  try { await window.solana.disconnect(); } catch { /* already disconnected */ }
  walletState.address = null;
  walletState.balanceLamports = null;
  walletState.balanceError = null;
  notify();
}

// Wire Phantom events once and silently restore a trusted session.
// Safe to call again when Phantom was absent: wiring only happens once
// Phantom is actually present.
export function initWallet() {
  if (wired || !hasPhantom()) return;
  wired = true;
  try {
    if (window.solana.isConnected && window.solana.publicKey) {
      walletState.address = window.solana.publicKey.toString();
    }
  } catch { /* ignore */ }
  window.solana.on('connect', () => {
    try { walletState.address = window.solana.publicKey.toString(); } catch { /* ignore */ }
    walletState.balanceLamports = null;
    walletState.balanceError = null;
    notify();
    refreshWalletBalance();
  });
  window.solana.on('disconnect', () => {
    walletState.address = null;
    walletState.balanceLamports = null;
    walletState.balanceError = null;
    notify();
  });
  window.solana.on('accountChanged', (pk) => {
    walletState.address = pk ? pk.toString() : null;
    walletState.balanceLamports = null;
    walletState.balanceError = null;
    notify();
    if (walletState.address) refreshWalletBalance();
  });
  // Trusted apps only: silently restores a previous session, never prompts.
  if (!walletState.address) {
    window.solana.connect({ onlyIfTrusted: true }).then((resp) => {
      walletState.address = resp.publicKey.toString();
      notify();
      refreshWalletBalance();
    }).catch(() => { /* no trusted session — user connects manually */ });
  }
}

// QR code for the Receive section — rendered fully offline from the
// vendored qrcode-generator (js/qrcode.js, MIT, loaded as a classic
// script in index.html so window.qrcode exists before this module runs).
// Returns an SVG string, or '' when the library is unavailable — the
// menu still shows the address and copy button in that case.
function receiveQrSvg(address) {
  try {
    const lib = typeof window !== 'undefined' ? window.qrcode : null;
    if (!lib || !address) return '';
    const qr = lib(0, 'M'); // auto version, medium error correction
    qr.addData(address);
    qr.make();
    return qr.createSvgTag(4, 4);
  } catch {
    return '';
  }
}

// ---------- global header button ----------

function setMenuOpen(menu, open) {
  if (menu) menu.classList.toggle('hidden', !open);
}

// Closers shared between the two header dropdowns so opening one closes
// the other. Assigned inside each init function (the closures hold the
// open state).
let closeWalletMenuFn = () => {};
let closeDepwdMenuFn = () => {};

export function initHeaderWallet() {
  const btn = document.getElementById('wallet-btn');
  const menu = document.getElementById('wallet-menu');
  if (!btn || !menu) return;
  let menuOpen = false;
  let connecting = false;

  function closeMenu() { setMenuOpen(menu, false); menuOpen = false; }
  closeWalletMenuFn = closeMenu;

  function renderMenu() {
    const d = describeWallet();
    if (!d.connected && !hasPhantom()) {
      menu.innerHTML = `
        <p>Phantom wallet not detected in this browser.</p>
        <div class="row">
          <a class="btn btn-primary" href="https://phantom.app/" target="_blank" rel="noopener">Install Phantom</a>
          <button class="btn" id="tt-wallet-recheck">Check again</button>
        </div>
        <p class="hint">Paper trading works without a wallet — the wallet is only your paper-account identity, never real funds.</p>`;
      menu.querySelector('#tt-wallet-recheck').addEventListener('click', () => {
        initWallet();
        renderButton();
        renderMenu();
      });
      return;
    }
    if (!d.connected) {
      menu.innerHTML = `
        <p>Phantom detected. Connect your wallet to play with your connected wallet identity.</p>
        <button class="btn btn-primary" id="tt-wallet-connect">Connect Wallet</button>
        <span class="muted small" id="tt-wallet-msg" style="margin-left:8px"></span>
        <p class="hint">Paper trading is a simulation — no real funds move and nothing executes on-chain.</p>`;
      menu.querySelector('#tt-wallet-connect').addEventListener('click', () => doConnect());
      return;
    }
    const qrSvg = receiveQrSvg(d.address);
    menu.innerHTML = `
      <div class="kv"><span class="k">Wallet</span><span class="v">${d.truncated}</span></div>
      <div class="kv"><span class="k">Address</span><span class="v small" style="word-break:break-all">${d.address}</span></div>
      <div class="kv"><span class="k">SOL balance</span><span class="v" id="tt-wallet-balance">${d.balanceText}</span></div>
      ${walletState.balanceError ? `<p class="hint">Could not load balance: ${walletState.balanceError}.</p>` : ''}
      <div class="row">
        <button class="btn" id="tt-wallet-copy">Copy address</button>
        <button class="btn btn-danger" id="tt-wallet-disconnect">Disconnect</button>
      </div>
      <div class="receive-sec">
        <p class="receive-title">Receive</p>
        ${qrSvg ? `<div class="receive-qr" role="img" aria-label="QR code for wallet address">${qrSvg}</div>` : ''}
        <p class="hint">Send SOL or SPL tokens to this address. Only send Solana-network assets to this address.</p>
        <p><a href="https://solscan.io/account/${d.address}" target="_blank" rel="noopener">View on Solscan</a></p>
      </div>
      <p class="hint" id="tt-wallet-menu-msg"></p>
      <p class="hint">Paper trading is a simulation — no real funds move and nothing executes on-chain. The connected wallet is only your paper-account identity.</p>`;
    menu.querySelector('#tt-wallet-disconnect').addEventListener('click', async () => {
      await disconnectWallet();
      setMenuOpen(menu, false);
      menuOpen = false;
    });
    menu.querySelector('#tt-wallet-copy').addEventListener('click', async () => {
      const msg = menu.querySelector('#tt-wallet-menu-msg');
      try {
        await navigator.clipboard.writeText(walletState.address);
        if (msg) msg.textContent = 'Address copied.';
      } catch {
        if (msg) msg.textContent = 'Copy failed — select the address above manually.';
      }
    });
  }

  function renderButton() {
    const d = describeWallet();
    if (d.connected) {
      btn.textContent = d.truncated;
      btn.classList.remove('btn-primary');
      btn.title = 'Connected wallet ' + d.address + ' — click for details';
    } else {
      btn.textContent = connecting ? 'Connecting…' : 'Connect Wallet';
      btn.classList.add('btn-primary');
      btn.title = 'Connect your Phantom wallet';
    }
    btn.disabled = connecting;
  }

  function render() {
    renderButton();
    if (menuOpen) renderMenu();
  }

  async function doConnect() {
    if (connecting) return;
    // Open the menu first so the waiting / error message has somewhere to go.
    menuOpen = true;
    closeDepwdMenuFn();
    renderMenu();
    setMenuOpen(menu, true);
    const msg = menu.querySelector('#tt-wallet-msg');
    connecting = true;
    renderButton();
    try {
      if (msg) msg.textContent = 'Waiting for Phantom…';
      await connectWallet();
      renderMenu();
    } catch (e) {
      if (msg) msg.textContent = 'Connect failed: ' + (e && e.message ? e.message : 'rejected in wallet');
    } finally {
      connecting = false;
      renderButton();
    }
  }

  btn.addEventListener('click', () => {
    if (connecting) return;
    if (describeWallet().connected) {
      menuOpen = !menuOpen;
      if (menuOpen) { closeDepwdMenuFn(); renderMenu(); }
      setMenuOpen(menu, menuOpen);
      return;
    }
    if (!hasPhantom()) {
      menuOpen = true;
      closeDepwdMenuFn();
      renderMenu();
      setMenuOpen(menu, true);
      return;
    }
    doConnect();
  });

  document.addEventListener('click', (e) => {
    if (!menuOpen) return;
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('.wallet-wrap')) return;
    setMenuOpen(menu, false);
    menuOpen = false;
  });

  initWallet();
  subscribeWallet(render);
  renderButton();
  if (walletState.address) refreshWalletBalance();
  initHeaderDepWd();
}

// ---------- header Deposit / Withdraw (simulated paper USD) ----------
// Same paper balance the Futures tab shows: both read/write the same
// localStorage key (tt_futures_wallet_v1). The Futures panel reads the
// stored balance when it renders, so a header change shows up there with
// no change to futures.js. The pure helpers below mirror futures.js
// (applyPaperDeposit / applyPaperWithdraw — same validation and messages);
// they are duplicated here instead of imported because futures.js imports
// wallet.js, so importing back would create a module cycle.

const PAPER_WALLET_KEY = 'tt_futures_wallet_v1';
const PAPER_START_BALANCE = 10000;

function loadPaperWallet() {
  try {
    const w = JSON.parse(localStorage.getItem(PAPER_WALLET_KEY) || 'null');
    if (w && typeof w.balance === 'number') return w;
  } catch { /* fall through */ }
  return { balance: PAPER_START_BALANCE };
}

function savePaperWallet(w) { localStorage.setItem(PAPER_WALLET_KEY, JSON.stringify(w)); }

// Virtual USD only — no real money moves, no on-chain call, no Phantom
// interaction. Returns { wallet } on success or { error } on bad input.
function applyPaperDeposit(wallet, amount) {
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Enter an amount greater than 0.' };
  return { wallet: { ...wallet, balance: wallet.balance + amount } };
}

function applyPaperWithdraw(wallet, amount) {
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Enter an amount greater than 0.' };
  if (amount > wallet.balance) return { error: 'Insufficient paper balance — withdraw cannot exceed the available balance.' };
  return { wallet: { ...wallet, balance: wallet.balance - amount } };
}

// Header "Deposit / Withdraw" button (visible on every tab) + dropdown.
// Works with or without a connected wallet — the paper wallet needs no
// wallet, exactly like the Futures panel. Never calls window.solana.
export function initHeaderDepWd() {
  const btn = document.getElementById('depwd-btn');
  const menu = document.getElementById('depwd-menu');
  if (!btn || !menu) return;
  let menuOpen = false;
  // Deposit/withdraw success re-renders the menu (innerHTML), which detaches
  // the clicked button mid-bubble; the document outside-click closer would
  // then see a detached target and close the menu, hiding the confirmation.
  // Set by depWithdraw on success; consumed by the same bubbling click.
  let suppressOutsideClose = false;

  function closeMenu() { setMenuOpen(menu, false); menuOpen = false; }
  closeDepwdMenuFn = closeMenu;

  function renderMenu() {
    const w = loadPaperWallet();
    menu.innerHTML = `
      <p><b>Deposit / Withdraw (Simulated)</b></p>
      <div class="kv"><span class="k">Paper balance</span><span class="v">${fmt.bal(w.balance)}</span></div>
      <div id="tt-depwd-addr">${depositAddressHtml()}</div>
      <div class="form-row" style="margin-top:10px">
        <div><input id="tt-depwd-amt" type="number" min="0" step="any" inputmode="decimal" placeholder="Amount (USD)" value="100"></div>
        <div style="flex:0 0 auto"><button class="btn" id="tt-depwd-deposit" type="button">Deposit</button></div>
        <div style="flex:0 0 auto"><button class="btn" id="tt-depwd-withdraw" type="button">Withdraw</button></div>
      </div>
      ${withdrawDestHtml('tt-depwd-dest')}
      <p class="hint" id="tt-depwd-msg" role="status"></p>
      <p class="hint">Simulated — virtual funds only, no real money moves. The same paper balance is shown in the Futures tab.</p>
      <p class="hint">For real funds, use Receive in the wallet menu — it shows your address QR and a Solscan link. Only send Solana-network assets to that address.</p>`;
    wireDepositAddressCopy(menu);
    wireWithdrawDestInput(menu, 'tt-depwd-dest');
    // Simulated deposit / withdraw: virtual USD in/out of the paper wallet.
    // Never touches the real SOL balance and never calls Phantom.
    function depWithdraw(kind) {
      const amount = Number(menu.querySelector('#tt-depwd-amt').value);
      let dest = '';
      if (kind === 'withdraw') {
        dest = (menu.querySelector('#tt-depwd-dest').value || '').trim();
        const err = withdrawDestError(dest);
        if (err) {
          const m = menu.querySelector('#tt-depwd-msg');
          if (m) m.textContent = err;
          return;
        }
      }
      const res = kind === 'deposit' ? applyPaperDeposit(loadPaperWallet(), amount) : applyPaperWithdraw(loadPaperWallet(), amount);
      if (res.error) {
        const m = menu.querySelector('#tt-depwd-msg');
        if (m) m.textContent = res.error;
        return;
      }
      savePaperWallet(res.wallet);
      suppressOutsideClose = true;
      renderMenu();
      const m2 = menu.querySelector('#tt-depwd-msg');
      if (m2) m2.textContent = (kind === 'deposit' ? 'Deposited ' : 'Withdrew ')
        + fmt.usd(amount) + ' (simulated)' + (kind === 'withdraw' ? ' to ' + truncAddr(dest) : '')
        + '. New balance: ' + fmt.bal(res.wallet.balance) + '.';
    }
    menu.querySelector('#tt-depwd-deposit').addEventListener('click', () => depWithdraw('deposit'));
    menu.querySelector('#tt-depwd-withdraw').addEventListener('click', () => depWithdraw('withdraw'));
  }

  btn.addEventListener('click', () => {
    menuOpen = !menuOpen;
    if (menuOpen) {
      closeWalletMenuFn();
      renderMenu();
    }
    setMenuOpen(menu, menuOpen);
  });

  document.addEventListener('click', (e) => {
    if (!menuOpen) return;
    if (suppressOutsideClose) { suppressOutsideClose = false; return; }
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('.wallet-wrap')) return;
    closeMenu();
  });

  // Keep the deposit address row live: if the wallet connects or
  // disconnects while this menu is open, refresh just that row (the
  // amount / destination inputs are left untouched).
  subscribeWallet(() => {
    if (!menuOpen) return;
    const box = menu.querySelector('#tt-depwd-addr');
    if (box) { box.innerHTML = depositAddressHtml(); wireDepositAddressCopy(menu); }
  });
}
