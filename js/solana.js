// Solana tab — Phantom wallet, live Jupiter quotes, real-swap guardrails,
// and paper-trade simulation. Plain fetch only; no external libraries.
//
// HONEST LIMIT: direct on-chain execution is NOT possible from this page.
// Jupiter returns the swap as a base64-encoded VersionedTransaction, and
// signing/sending it needs a VersionedTransaction object from
// @solana/web3.js — which TailTerminal does not bundle (no CDN / external
// libraries by design), and a plain browser has no Buffer. Phantom's
// signAndSendTransaction() only accepts a Transaction / VersionedTransaction
// object, not raw bytes. So the Swap flow builds the real Jupiter swap
// transaction and offers it for copy / manual submission, and the same quote
// can be simulated in Paper Trading with no real funds.
import { cg, fmt, el, esc, ATTRIB_HTML } from './api.js';
import { renderRealWallet } from './realwallet.js';

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const RPC_URL = 'https://api.mainnet-beta.solana.com';
const JUP_QUOTE_URL = 'https://quote-api.jup.ag/v6/quote';
const JUP_SWAP_URL = 'https://quote-api.jup.ag/v6/swap';
// Fallback: the v6 host returns an empty reply from some networks (verified
// from this VM: TLS handshake completes, then the server closes the
// connection). lite-api.jup.ag returns the same quote/swap response shape.
const JUP_QUOTE_URL_FALLBACK = 'https://lite-api.jup.ag/swap/v1/quote';
const JUP_SWAP_URL_FALLBACK = 'https://lite-api.jup.ag/swap/v1/swap';
const PAPER_KEY = 'tt_paper_v1';
const PAPER_STARTING_CASH_USD = 10000; // used only when no paper state exists yet

const KNOWN_DECIMALS = { [SOL_MINT]: 9, [USDC_MINT]: 6, [USDT_MINT]: 6 };
const KNOWN_SYMBOLS = { [SOL_MINT]: 'SOL', [USDC_MINT]: 'USDC', [USDT_MINT]: 'USDT' };

// Unknown mints are assumed to have 6 decimals; the assumption is shown in
// the UI next to the quote so it is never silent.
function decimalsFor(mint) {
  return KNOWN_DECIMALS[mint] ?? 6;
}
function isKnownMint(mint) {
  return Object.prototype.hasOwnProperty.call(KNOWN_DECIMALS, mint);
}

function symbolFor(mint) {
  if (KNOWN_SYMBOLS[mint]) return KNOWN_SYMBOLS[mint];
  const sel = window.TT && window.TT.selected;
  if (sel && sel.kind === 'token' && sel.address === mint && sel.symbol) return sel.symbol;
  return mint.slice(0, 4) + '…' + mint.slice(-4);
}

function trunc(addr) {
  return addr.slice(0, 4) + '...' + addr.slice(-4);
}

function loadPaper() {
  try {
    const s = JSON.parse(localStorage.getItem(PAPER_KEY) || 'null');
    if (s && Array.isArray(s.positions) && Array.isArray(s.trades) && typeof s.cash === 'number') return s;
  } catch { /* corrupted state -> start fresh below */ }
  return { cash: PAPER_STARTING_CASH_USD, positions: [], trades: [] };
}

export function renderSolana(root) {
  const S = {
    address: null,       // connected wallet address (base58) or null
    balanceLamports: null,
    lastQuote: null,     // last Jupiter quoteResponse
    decIn: 9,
    decOut: 6,
    lastSwapTx: null,    // base64 swapTransaction from Jupiter
    lastQuoteError: null,
    quoteSource: null,   // 'v6' | 'lite' — which Jupiter host answered
  };

  // Try each Jupiter host in order; returns { data, source }.
  // The v6 and lite hosts share the quote/swap response shapes used here.
  async function jupFetch(urls, options) {
    let lastErr = null;
    for (let i = 0; i < urls.length; i++) {
      try {
        const res = await fetch(urls[i], options);
        if (!res.ok) {
          let detail = '';
          try { const j = await res.json(); detail = j.error || j.message || ''; } catch { /* ignore */ }
          throw new Error('Jupiter error ' + res.status + (detail ? ': ' + detail : ''));
        }
        return { data: await res.json(), source: i === 0 ? 'v6' : 'lite' };
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('Jupiter request failed');
  }

  root.appendChild(el(`
    <div>
      <h1>Solana</h1>
      <p class="lead">Connect Phantom, see your real on-chain holdings, get a live Jupiter quote, and swap — or simulate the same trade in Paper Trading with no real funds.</p>

      <div class="card">
        <h2 style="margin-top:0">Wallet</h2>
        <div id="sol-wallet"></div>
      </div>

      <div class="card" id="sol-realwallet"></div>

      <div class="card">
        <h2 style="margin-top:0">Jupiter quote</h2>
        <div class="form-row">
          <div>
            <label for="sol-in-mint">Input mint</label>
            <input id="sol-in-mint" value="${SOL_MINT}" spellcheck="false">
          </div>
          <div>
            <label for="sol-out-mint">Output mint</label>
            <input id="sol-out-mint" value="${USDC_MINT}" spellcheck="false">
          </div>
        </div>
        <div class="form-row">
          <div>
            <label for="sol-amount">Amount (input token units)</label>
            <input id="sol-amount" type="number" min="0" step="any" value="0.1">
          </div>
          <div>
            <label for="sol-slippage">Slippage (bps)</label>
            <input id="sol-slippage" type="number" min="0" max="10000" step="1" value="50">
          </div>
        </div>
        <p class="hint" id="sol-decimals-note"></p>
        <p class="hint" id="sol-selected-note"></p>
        <div style="display:flex; gap:10px; margin-top:12px; flex-wrap:wrap">
          <button id="sol-quote-btn" class="btn btn-primary">Get quote</button>
          <span id="sol-live-price" class="muted small" style="align-self:center"></span>
        </div>
        <div id="sol-quote-out"></div>
      </div>

      <div class="card">
        <h2 style="margin-top:0">Swap (real funds)</h2>
        <label style="display:flex; gap:8px; align-items:flex-start; color:var(--text); cursor:pointer">
          <input id="sol-confirm" type="checkbox" style="width:auto; margin-top:3px">
          <span>I understand this uses real funds and I confirm in my wallet.</span>
        </label>
        <div style="display:flex; gap:10px; margin-top:12px; flex-wrap:wrap">
          <button id="sol-swap-btn" class="btn btn-danger" disabled>Swap (real)</button>
          <button id="sol-paper-btn" class="btn" disabled>Simulate in Paper Trading</button>
        </div>
        <p class="hint" id="sol-swap-hint">Connect a wallet, get a quote, and check the box above to enable a real swap.</p>
        <div id="sol-swap-out"></div>
        <div id="sol-paper-out"></div>
        <p class="hint">Direct on-chain signing is not available in this tab: Jupiter returns the swap as a base64 VersionedTransaction, and signing it needs a VersionedTransaction object from @solana/web3.js, which TailTerminal does not bundle (no external libraries by design) — a plain browser has no Buffer either, and Phantom's signAndSendTransaction only accepts a Transaction object, not raw bytes. The swap below is therefore built for real by Jupiter and offered for copy / manual submission; nothing is claimed to execute on-chain from here.</p>
      </div>

      <p class="attrib">Quotes by Jupiter Aggregator · Live prices: Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a> · Paper trades are stored only in this browser (localStorage).</p>
    </div>
  `));

  const $ = (id) => root.querySelector('#' + id);
  const walletBox = $('sol-wallet');
  const inMintEl = $('sol-in-mint');
  const outMintEl = $('sol-out-mint');
  const amountEl = $('sol-amount');
  const slippageEl = $('sol-slippage');
  const decimalsNote = $('sol-decimals-note');
  const selectedNote = $('sol-selected-note');
  const quoteBtn = $('sol-quote-btn');
  const quoteOut = $('sol-quote-out');
  const livePriceEl = $('sol-live-price');
  const confirmEl = $('sol-confirm');
  const swapBtn = $('sol-swap-btn');
  const paperBtn = $('sol-paper-btn');
  const swapHint = $('sol-swap-hint');
  const swapOut = $('sol-swap-out');
  const paperOut = $('sol-paper-out');

  function hasPhantom() {
    return typeof window !== 'undefined' && window.solana && window.solana.isPhantom;
  }

  function refreshDecimalsNote() {
    const inMint = inMintEl.value.trim();
    const outMint = outMintEl.value.trim();
    const parts = [];
    parts.push('Input decimals: ' + decimalsFor(inMint) + (isKnownMint(inMint) ? '' : ' (assumed — unknown mint, verify before swapping)'));
    parts.push('Output decimals: ' + decimalsFor(outMint) + (isKnownMint(outMint) ? '' : ' (assumed — unknown mint, verify before swapping)'));
    decimalsNote.textContent = parts.join(' · ') + '. Amounts are converted to smallest units using these decimals.';
  }

  function refreshSelectedNote() {
    const sel = window.TT && window.TT.selected;
    if (sel && sel.kind === 'token') {
      selectedNote.textContent = 'Selected token: ' + (sel.symbol || '') + ' ' + (sel.name || '') + ' — output mint prefilled from your selection.';
    } else if (sel) {
      selectedNote.textContent = 'Selected: ' + (sel.symbol || sel.id || '') + ' (CoinGecko coin — pick a Solana token in Discovery to prefill the output mint).';
    } else {
      selectedNote.textContent = '';
    }
  }

  function updateSwapState() {
    const ready = !!S.address && !!S.lastQuote;
    paperBtn.disabled = !S.lastQuote;
    const ok = ready && confirmEl.checked;
    swapBtn.disabled = !ok;
    if (!S.address) swapHint.textContent = 'Connect a wallet, get a quote, and check the box above to enable a real swap.';
    else if (!S.lastQuote) swapHint.textContent = 'Get a quote first, then check the box above to enable a real swap.';
    else if (!confirmEl.checked) swapHint.textContent = 'Check the box above to confirm you understand this uses real funds.';
    else swapHint.textContent = 'Ready. This builds a real Jupiter swap transaction for your wallet address — see the note below about signing.';
  }

  // ---------- wallet ----------

  function renderWallet() {
    if (!hasPhantom()) {
      walletBox.innerHTML = `
        <p>Phantom wallet not detected in this browser.</p>
        <div style="display:flex; gap:10px; flex-wrap:wrap">
          <a class="btn btn-primary" href="https://phantom.app/" target="_blank" rel="noopener">Install Phantom</a>
          <button class="btn" id="sol-recheck">Check again</button>
        </div>`;
      walletBox.querySelector('#sol-recheck').addEventListener('click', () => {
        renderWallet();
        updateSwapState();
      });
      return;
    }
    if (!S.address) {
      walletBox.innerHTML = `
        <p>Phantom detected. Connect to show your address and SOL balance.</p>
        <button class="btn btn-primary" id="sol-connect">Connect Phantom</button>
        <span class="muted small" id="sol-connect-msg" style="margin-left:8px"></span>`;
      walletBox.querySelector('#sol-connect').addEventListener('click', connectWallet);
      return;
    }
    walletBox.innerHTML = `
      <div class="kv"><span class="k">Wallet</span><span class="v">${esc(trunc(S.address))}</span></div>
      <div class="kv"><span class="k">Address</span><span class="v small" style="word-break:break-all">${esc(S.address)}</span></div>
      <div class="kv"><span class="k">SOL balance</span><span class="v" id="sol-balance">${S.balanceLamports === null ? 'Loading…' : fmt.num(S.balanceLamports / 1e9, 6) + ' SOL'}</span></div>
      <div style="display:flex; gap:10px; margin-top:12px; flex-wrap:wrap">
        <button class="btn" id="sol-refresh-bal">Refresh balance</button>
        <button class="btn btn-danger" id="sol-disconnect">Disconnect</button>
        <a class="btn btn-ghost" href="https://solscan.io/account/${esc(S.address)}" target="_blank" rel="noopener">View on Solscan</a>
      </div>
      <p class="hint" id="sol-bal-msg"></p>`;
    walletBox.querySelector('#sol-disconnect').addEventListener('click', disconnectWallet);
    walletBox.querySelector('#sol-refresh-bal').addEventListener('click', refreshBalance);
  }

  async function fetchBalance() {
    const res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [S.address] }),
    });
    if (!res.ok) throw new Error('Solana RPC error ' + res.status);
    const j = await res.json();
    if (j.error) throw new Error('Solana RPC: ' + (j.error.message || 'unknown error'));
    if (!j.result || typeof j.result.value !== 'number') throw new Error('Solana RPC: unexpected response');
    return j.result.value; // lamports
  }

  async function refreshBalance() {
    const msg = walletBox.querySelector('#sol-bal-msg');
    const balEl = walletBox.querySelector('#sol-balance');
    try {
      if (msg) msg.textContent = '';
      const lamports = await fetchBalance();
      S.balanceLamports = lamports;
      if (balEl) balEl.textContent = fmt.num(lamports / 1e9, 6) + ' SOL (' + fmt.num(lamports, 0) + ' lamports)';
    } catch (e) {
      // Same root cause as staking.js: the public Solana RPC refuses
      // browser requests (JSON-RPC 403 "Access forbidden"). The wallet
      // connection itself does not need the RPC; only the balance lookup
      // fails, and it says so instead of showing a made-up balance.
      const m = (e.message || '').includes('Access forbidden')
        ? 'the public Solana RPC refuses browser requests (Access forbidden)'
        : e.message;
      if (msg) msg.textContent = 'Could not load balance: ' + m;
      if (balEl) balEl.textContent = 'Unavailable — retry below.';
    }
  }

  async function connectWallet() {
    const msg = walletBox.querySelector('#sol-connect-msg');
    try {
      if (msg) msg.textContent = 'Waiting for Phantom…';
      const resp = await window.solana.connect();
      S.address = resp.publicKey.toString();
      S.balanceLamports = null;
      renderWallet();
      updateSwapState();
      await refreshBalance();
    } catch (e) {
      if (msg) msg.textContent = 'Connect failed: ' + (e && e.message ? e.message : 'rejected in wallet');
    }
  }

  async function disconnectWallet() {
    try { await window.solana.disconnect(); } catch { /* already disconnected */ }
    S.address = null;
    S.balanceLamports = null;
    S.lastSwapTx = null;
    swapOut.innerHTML = '';
    renderWallet();
    updateSwapState();
  }

  // Restore a trusted session and follow wallet-side changes.
  if (hasPhantom()) {
    try {
      if (window.solana.isConnected && window.solana.publicKey) {
        S.address = window.solana.publicKey.toString();
      }
    } catch { /* ignore */ }
    window.solana.on('connect', () => {
      try { S.address = window.solana.publicKey.toString(); } catch { /* ignore */ }
      S.balanceLamports = null;
      renderWallet();
      updateSwapState();
      refreshBalance();
    });
    window.solana.on('disconnect', () => {
      S.address = null;
      S.balanceLamports = null;
      renderWallet();
      updateSwapState();
    });
    window.solana.on('accountChanged', (pk) => {
      S.address = pk ? pk.toString() : null;
      S.balanceLamports = null;
      renderWallet();
      updateSwapState();
      if (S.address) refreshBalance();
    });
    // Trusted apps only: silently restores a previous session, never prompts.
    if (!S.address) {
      window.solana.connect({ onlyIfTrusted: true }).then((resp) => {
        S.address = resp.publicKey.toString();
        renderWallet();
        updateSwapState();
        refreshBalance();
      }).catch(() => { /* no trusted session — user connects manually */ });
    }
  }

  // ---------- live CoinGecko price (best effort; never blocks the tab) ----------

  async function refreshLivePrices() {
    const sel = window.TT && window.TT.selected;
    try {
      const sol = await cg('/simple/price', { ids: 'solana', vs_currencies: 'usd' }, { ttl: 60000 });
      const solUsd = sol && sol.solana && sol.solana.usd;
      let extra = '';
      if (sel && sel.kind === 'token' && sel.address && sel.address !== SOL_MINT) {
        try {
          const tp = await cg('/simple/token_price/solana', { contract_addresses: sel.address, vs_currencies: 'usd' }, { ttl: 60000 });
          const p = tp && tp[sel.address.toLowerCase()] && tp[sel.address.toLowerCase()].usd;
          if (typeof p === 'number') extra = ' · ' + esc(sel.symbol || 'Token') + ' ' + fmt.price(p);
        } catch { /* token price unavailable — SOL price still shown */ }
      }
      livePriceEl.innerHTML = (typeof solUsd === 'number' ? 'Live: SOL ' + fmt.price(solUsd) : 'Live SOL price unavailable') + extra + ' — ' + ATTRIB_HTML;
    } catch {
      livePriceEl.textContent = 'Live price unavailable (CoinGecko) — quotes below are still live from Jupiter.';
    }
  }

  // ---------- Jupiter quote ----------

  function readQuoteInputs() {
    const inputMint = inMintEl.value.trim();
    const outputMint = outMintEl.value.trim();
    const amount = parseFloat(amountEl.value);
    const slippageBps = parseInt(slippageEl.value, 10);
    if (!inputMint) throw new Error('Enter an input mint.');
    if (!outputMint) throw new Error('Enter an output mint.');
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('Enter an amount greater than 0.');
    if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > 10000) throw new Error('Slippage must be 0–10000 bps.');
    S.decIn = decimalsFor(inputMint);
    S.decOut = decimalsFor(outputMint);
    const amountRaw = Math.round(amount * 10 ** S.decIn);
    if (!Number.isSafeInteger(amountRaw) || amountRaw <= 0) throw new Error('Amount is too large or too small to express in smallest units.');
    return { inputMint, outputMint, amount, amountRaw, slippageBps };
  }

  async function fetchQuote() {
    let q;
    try {
      q = readQuoteInputs();
    } catch (e) {
      S.lastQuoteError = e.message;
      renderQuoteError(e.message);
      return;
    }
    quoteBtn.disabled = true;
    quoteBtn.textContent = 'Getting quote…';
    quoteOut.innerHTML = '<p class="muted">Fetching live quote from Jupiter…</p>';
    try {
      const url = new URL(JUP_QUOTE_URL);
      url.searchParams.set('inputMint', q.inputMint);
      url.searchParams.set('outputMint', q.outputMint);
      url.searchParams.set('amount', String(q.amountRaw));
      url.searchParams.set('slippageBps', String(q.slippageBps));
      const fb = new URL(JUP_QUOTE_URL_FALLBACK);
      fb.searchParams.set('inputMint', q.inputMint);
      fb.searchParams.set('outputMint', q.outputMint);
      fb.searchParams.set('amount', String(q.amountRaw));
      fb.searchParams.set('slippageBps', String(q.slippageBps));
      const { data, source } = await jupFetch([url.toString(), fb.toString()]);
      if (!data || typeof data.outAmount === 'undefined') throw new Error('Jupiter returned an unexpected quote response.');
      S.lastQuote = data;
      S.lastQuoteError = null;
      S.quoteSource = source;
      S.lastSwapTx = null;
      swapOut.innerHTML = '';
      renderQuoteResult(data, q);
    } catch (e) {
      S.lastQuote = null;
      S.lastQuoteError = e.message;
      renderQuoteError(e.message);
    } finally {
      quoteBtn.disabled = false;
      quoteBtn.textContent = 'Get quote';
      updateSwapState();
    }
  }

  function renderQuoteResult(data, q) {
    const outHuman = Number(data.outAmount) / 10 ** S.decOut;
    const inHuman = Number(data.inAmount) / 10 ** S.decIn;
    const rate = inHuman > 0 ? outHuman / inHuman : NaN; // output per unit input
    const impact = data.priceImpactPct === undefined || data.priceImpactPct === null
      ? '—' : fmt.num(Number(data.priceImpactPct) * 100, 2) + '%';
    const route = Array.isArray(data.routePlan) && data.routePlan.length
      ? data.routePlan.map((s) => {
          const label = (s && s.swapInfo && s.swapInfo.label) || 'Unknown AMM';
          const pct = s && typeof s.percent === 'number' ? ' (' + s.percent + '%)' : '';
          return label + pct;
        }).join(' → ')
      : '—';
    const outSym = symbolFor(q.outputMint);
    const inSym = symbolFor(q.inputMint);
    const assumed = (!isKnownMint(q.inputMint) || !isKnownMint(q.outputMint))
      ? '<p class="hint">Decimals assumed 6 for an unknown mint — verify the mint\u2019s real decimals before swapping.</p>' : '';
    const sourceNote = S.quoteSource === 'lite'
      ? '<p class="hint">Quote served by Jupiter Lite API — the v6 host was unreachable from this network.</p>' : '';
    quoteOut.innerHTML = `
      <div style="margin-top:12px">
        <div class="kv"><span class="k">You receive (est.)</span><span class="v">${esc(fmt.num(outHuman, 6))} ${esc(outSym)}</span></div>
        <div class="kv"><span class="k">Raw outAmount</span><span class="v">${esc(String(data.outAmount))}</span></div>
        <div class="kv"><span class="k">Implied price</span><span class="v">1 ${esc(inSym)} ≈ ${esc(fmt.num(rate, 6))} ${esc(outSym)}</span></div>
        <div class="kv"><span class="k">Price impact</span><span class="v">${esc(impact)}</span></div>
        <div class="kv"><span class="k">Route</span><span class="v">${esc(route)}</span></div>
        <div class="kv"><span class="k">Slippage</span><span class="v">${esc(String(data.slippageBps))} bps</span></div>
      </div>
      ${assumed}${sourceNote}`;
  }

  function renderQuoteError(message) {
    quoteOut.innerHTML = '';
    const box = el(`
      <div class="error">
        <div>Quote failed: ${esc(message)}</div>
        <button class="btn" style="margin-top:8px">Retry quote</button>
      </div>`);
    box.querySelector('button').addEventListener('click', fetchQuote);
    quoteOut.appendChild(box);
  }

  // ---------- real swap (build only — see header note) ----------

  async function requestSwap() {
    if (!S.address || !S.lastQuote) return;
    swapBtn.disabled = true;
    swapBtn.textContent = 'Building swap…';
    swapOut.innerHTML = '<p class="muted">Asking Jupiter to build the swap transaction…</p>';
    try {
      const { data, source } = await jupFetch([JUP_SWAP_URL, JUP_SWAP_URL_FALLBACK], {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quoteResponse: S.lastQuote,
          userPublicKey: S.address,
          wrapAndUnwrapSol: true,
        }),
      });
      if (!data || !data.swapTransaction) throw new Error('Jupiter did not return a swap transaction.');
      S.lastSwapTx = data.swapTransaction;
      renderSwapResult(data.swapTransaction, source);
    } catch (e) {
      swapOut.innerHTML = '';
      const box = el(`
        <div class="error">
          <div>Swap build failed: ${esc(e.message)}</div>
          <button class="btn" style="margin-top:8px">Retry swap</button>
        </div>`);
      box.querySelector('button').addEventListener('click', requestSwap);
      swapOut.appendChild(box);
    } finally {
      swapBtn.disabled = false;
      swapBtn.textContent = 'Swap (real)';
      updateSwapState();
    }
  }

  function renderSwapResult(base64, source) {
    swapOut.innerHTML = '';
    const shown = base64.length > 80 ? base64.slice(0, 80) + '…' : base64;
    const box = el(`
      <div class="notice" style="margin-top:12px">
        <div><strong>Swap transaction built by Jupiter${source === 'lite' ? ' (Lite API)' : ''}.</strong> It was NOT sent on-chain from this page — see why below.</div>
        <div class="small" style="word-break:break-all; margin-top:8px">Base64: ${esc(shown)}</div>
        <div style="display:flex; gap:10px; margin-top:10px; flex-wrap:wrap">
          <button class="btn btn-primary" id="sol-copy-tx">Copy swap transaction (base64)</button>
          <a class="btn" href="https://solscan.io/account/${esc(S.address)}" target="_blank" rel="noopener">Open wallet in Solscan</a>
        </div>
        <p class="hint" id="sol-copy-msg">Paste the copied transaction into a wallet or CLI that accepts a base64 VersionedTransaction to sign and send it yourself. Verify the details there before confirming — this page cannot sign it: that needs @solana/web3.js, which TailTerminal does not bundle.</p>
      </div>`);
    box.querySelector('#sol-copy-tx').addEventListener('click', async () => {
      const msg = box.querySelector('#sol-copy-msg');
      try {
        await navigator.clipboard.writeText(base64);
        msg.textContent = 'Copied — ' + base64.length + ' characters. Paste it into a wallet/CLI that accepts a base64 VersionedTransaction.';
      } catch {
        // Fallback for browsers without clipboard permission.
        const ta = document.createElement('textarea');
        ta.value = base64;
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand('copy');
          msg.textContent = 'Copied — ' + base64.length + ' characters.';
        } catch {
          msg.textContent = 'Copy failed — select the base64 text above manually.';
        }
        document.body.removeChild(ta);
      }
    });
    swapOut.appendChild(box);
  }

  // ---------- paper simulation (same localStorage shape as the Paper tab) ----------

  function simulatePaper() {
    const q = S.lastQuote;
    if (!q) return;
    const inHuman = Number(q.inAmount) / 10 ** S.decIn;
    const outHuman = Number(q.outAmount) / 10 ** S.decOut;
    if (!(inHuman > 0) || !(outHuman > 0)) {
      paperOut.innerHTML = '<div class="error">Cannot simulate: quote amounts are not usable numbers.</div>';
      return;
    }
    const price = outHuman / inHuman; // quote rate: output per unit input
    const outMint = q.outputMint;
    const symbol = symbolFor(outMint);
    const sel = window.TT && window.TT.selected;
    const key = (outMint === SOL_MINT && sel && sel.kind === 'coin')
      ? 'coin:' + sel.id
      : 'token:' + outMint;
    const st = loadPaper();
    st.trades.push({ ts: Date.now(), side: 'buy', symbol, qty: outHuman, price });
    const pos = st.positions.find((p) => p.key === key);
    if (pos) {
      const nq = pos.qty + outHuman;
      pos.avgPrice = nq > 0 ? (pos.qty * pos.avgPrice + outHuman * price) / nq : price;
      pos.qty = nq;
      pos.symbol = symbol;
    } else {
      st.positions.push({ key, symbol, qty: outHuman, avgPrice: price });
    }
    try {
      localStorage.setItem(PAPER_KEY, JSON.stringify(st));
    } catch (e) {
      paperOut.innerHTML = '<div class="error">Could not save paper trade: ' + esc(e.message) + '</div>';
      return;
    }
    paperOut.innerHTML = '';
    const box = el(`
      <div class="notice" style="margin-top:12px">
        <div>Simulated buy recorded: ${esc(fmt.num(outHuman, 6))} ${esc(symbol)} @ ${esc(fmt.num(price, 6))} (quote rate, output per unit input). No real funds moved.</div>
        <div style="margin-top:10px"><button class="btn">View in Paper Trading</button></div>
      </div>`);
    box.querySelector('button').addEventListener('click', () => {
      if (window.TT && window.TT.goTab) window.TT.goTab('paper');
    });
    paperOut.appendChild(box);
  }

  // ---------- wiring ----------

  quoteBtn.addEventListener('click', fetchQuote);
  swapBtn.addEventListener('click', requestSwap);
  paperBtn.addEventListener('click', simulatePaper);
  confirmEl.addEventListener('change', updateSwapState);
  inMintEl.addEventListener('input', () => { refreshDecimalsNote(); });
  outMintEl.addEventListener('input', () => { refreshDecimalsNote(); });

  // Prefill the output mint when a token is selected elsewhere in the app.
  document.addEventListener('tt:select', (e) => {
    const t = e.detail;
    if (t && t.kind === 'token' && t.address) {
      outMintEl.value = t.address;
      refreshDecimalsNote();
      refreshSelectedNote();
      // The previous quote no longer matches the new output mint.
      if (S.lastQuote) {
        S.lastQuote = null;
        S.lastSwapTx = null;
        quoteOut.innerHTML = '<p class="muted">Output token changed — get a new quote.</p>';
        swapOut.innerHTML = '';
        paperOut.innerHTML = '';
        updateSwapState();
      }
      refreshLivePrices();
    } else {
      refreshSelectedNote();
    }
  });

  // Prefill from the current selection on first render.
  const sel0 = window.TT && window.TT.selected;
  if (sel0 && sel0.kind === 'token' && sel0.address) outMintEl.value = sel0.address;
  refreshDecimalsNote();
  refreshSelectedNote();
  renderWallet();
  renderRealWallet($('sol-realwallet'));
  updateSwapState();
  if (S.address) refreshBalance();
  refreshLivePrices();
}
