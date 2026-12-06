// Real Wallet — read-only on-chain holdings of the connected Phantom wallet.
//
// This panel ONLY reads. It never signs, sends, swaps or moves anything:
// it calls Solana RPC `getBalance` + `getTokenAccountsByOwner` (jsonParsed)
// and CoinGecko for USD prices, then displays the result. No private key,
// seed, signing call or transaction exists anywhere in this module.
//
// The connected wallet is the shared walletState from wallet.js (same
// source as the header button), so this panel stays in sync with every
// other wallet display in the app. It is deliberately separate from paper
// trading: paper trading is virtual $10,000 in localStorage; this panel
// shows real mainnet balances.
//
// HONEST LIMIT: the public Solana RPC (api.mainnet-beta.solana.com) is
// known to refuse browser requests with HTTP 403 "Access forbidden" on
// the Origin header (same root cause as the SOL balance lookup in
// wallet.js / solana.js). A second public RPC that accepts browser
// requests (solana-rpc.publicnode.com) is tried as a fallback — but its
// free tier BLOCKS getTokenAccountsByOwner (JSON-RPC -32602 "Request
// blocked", verified 6 Dec 2026), while getBalance works. So the three
// lookups are independent: a blocked token list must never hide the SOL
// balance. If the token list cannot load, the panel shows the SOL balance
// plus an honest note instead of failing entirely.
//
// USD prices come from CoinGecko, the same source the rest of the app
// uses: /simple/price for SOL and /simple/token_price/solana (one mint
// per call — the keyless plan allows at most 1 contract address per
// request) for SPL tokens. Prices load progressively: balances render
// first, USD values fill in as each price arrives (keyless mode queues
// CoinGecko requests ~12s apart, so a wallet with many tokens takes a
// while; with a Demo/Pro key in Settings it is fast). Tokens without a
// CoinGecko price show "—" for value and are excluded from the total,
// which is labelled honestly.
import { cg, fmt, esc, balancesHidden } from './api.js';
import { walletState, subscribeWallet, truncAddr } from './wallet.js';

const RPC_URLS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com', // fallback: accepts browser requests
];
const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const KNOWN_SYMBOLS = {
  [SOL_MINT]: 'SOL',
  [USDC_MINT]: 'USDC',
  [USDT_MINT]: 'USDT',
};
// Upper bound on priced tokens per load: each price is one queued
// CoinGecko request, so an unbounded wallet would take minutes keyless.
const MAX_PRICED_TOKENS = 20;

function symbolFor(mint) {
  return KNOWN_SYMBOLS[mint] || (mint.slice(0, 4) + '…' + mint.slice(-4));
}

// One JSON-RPC call, trying each public RPC in order. Returns the
// `result` field, or throws the last error when every endpoint fails.
async function rpcCall(method, params) {
  let lastErr = null;
  for (const url of RPC_URLS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      if (!res.ok) throw new Error('Solana RPC error ' + res.status + ' (' + new URL(url).hostname + ')');
      const j = await res.json();
      if (j.error) throw new Error('Solana RPC: ' + (j.error.message || 'unknown error'));
      return j.result;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Solana RPC request failed');
}

// Pure: one getTokenAccountsByOwner value entry -> { mint, uiAmount,
// decimals }, or null when the entry is unusable or the balance is zero.
// Exported for testing (node can import this module: top-level code here
// touches no window / document / localStorage).
export function parseTokenAccount(entry) {
  try {
    const info = entry && entry.account && entry.account.data && entry.account.data.parsed
      && entry.account.data.parsed.info;
    if (!info || typeof info.mint !== 'string') return null;
    const ta = info.tokenAmount || {};
    const uiAmount = typeof ta.uiAmount === 'number' ? ta.uiAmount : Number(ta.uiAmountString);
    if (!Number.isFinite(uiAmount) || uiAmount <= 0) return null;
    return {
      mint: info.mint,
      uiAmount,
      decimals: typeof ta.decimals === 'number' ? ta.decimals : null,
    };
  } catch {
    return null;
  }
}

// Read-only load: native SOL balance + SPL token accounts from both the
// classic Token program and Token-2022. The three RPC calls are
// independent (Promise.allSettled): the free public RPC blocks
// getTokenAccountsByOwner, so a blocked token list must not hide the SOL
// balance. Returns { solLamports, tokens, tokensBlocked } — tokensBlocked
// is true when both token-account lookups failed. solLamports is null
// only when the balance lookup itself failed.
export async function loadHoldings(address) {
  const [bal, spl, t22] = await Promise.allSettled([
    rpcCall('getBalance', [address]),
    rpcCall('getTokenAccountsByOwner', [address, { programId: TOKEN_PROGRAM_ID }, { encoding: 'jsonParsed' }]),
    rpcCall('getTokenAccountsByOwner', [address, { programId: TOKEN_2022_PROGRAM_ID }, { encoding: 'jsonParsed' }]),
  ]);
  const balRes = bal.status === 'fulfilled' ? bal.value : null;
  const solLamports = balRes && typeof balRes.value === 'number' ? balRes.value : null;
  const splRes = spl.status === 'fulfilled' ? spl.value : null;
  const t22Res = t22.status === 'fulfilled' ? t22.value : null;
  const tokensBlocked = spl.status !== 'fulfilled' && t22.status !== 'fulfilled';
  const tokens = []
    .concat((splRes && Array.isArray(splRes.value)) ? splRes.value : [])
    .concat((t22Res && Array.isArray(t22Res.value)) ? t22Res.value : [])
    .map(parseTokenAccount)
    .filter(Boolean);
  return { solLamports, tokens, tokensBlocked };
}

async function priceSol() {
  try {
    const d = await cg('/simple/price', { ids: 'solana', vs_currencies: 'usd' }, { ttl: 60000 });
    const p = Number(d && d.solana && d.solana.usd);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

async function priceToken(mint) {
  try {
    const d = await cg('/simple/token_price/solana', { contract_addresses: mint, vs_currencies: 'usd' }, { ttl: 60000 });
    const p = Number(d && (d[mint] || d[mint.toLowerCase()]) && (d[mint] || d[mint.toLowerCase()]).usd);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

export function renderRealWallet(container) {
  if (!container) return;
  container.innerHTML = `
    <h2 style="margin-top:0">Real Wallet <span class="badge">On-chain · read-only</span></h2>
    <p class="hint">Your real on-chain balances from the connected wallet, read live from Solana mainnet. This panel only reads — nothing here can move funds. It is separate from paper trading (virtual $10,000).</p>
    <div id="rw-body"></div>`;

  const body = container.querySelector('#rw-body');
  let loadSeq = 0; // guards against a disconnect / account change mid-load
  let rows = [];   // [{ key, mint, symbol, amount, amountText, price, value }]
  let totalUsd = 0;
  let totalCount = 0;
  let updatedAt = null;
  let loadingPrices = false;
  let tokenListBlocked = false; // free RPC blocks token-account lookups — SOL balance still shown

  function renderTable() {
    if (!rows.length) {
      body.innerHTML = '<p class="muted">No on-chain holdings found for this wallet — no SOL and no SPL tokens with a balance above zero.</p>';
      return;
    }
    const sorted = [...rows].sort((a, b) => {
      const av = typeof a.value === 'number' ? a.value : -1;
      const bv = typeof b.value === 'number' ? b.value : -1;
      return bv - av;
    });
    const priced = rows.filter((r) => typeof r.value === 'number').length;
    body.innerHTML = `
      <table>
        <thead><tr><th>Token</th><th class="num">Balance</th><th class="num">Price (USD)</th><th class="num">Value (USD)</th></tr></thead>
        <tbody>
          ${sorted.map((r) => `
            <tr>
              <td title="${esc(r.mint)}">${esc(r.symbol)}</td>
              <td class="num">${esc(r.amountText)}</td>
              <td class="num">${r.price === null ? '—' : fmt.price(r.price)}</td>
              <td class="num">${r.value === null ? '—' : fmt.bal(r.value)}</td>
            </tr>`).join('')}
        </tbody>
        <tfoot>
          <tr>
            <td><strong>Total value</strong></td>
            <td></td><td></td>
            <td class="num"><strong>${fmt.bal(totalUsd)}</strong></td>
          </tr>
        </tfoot>
      </table>
      <p class="hint">${updatedAt ? 'Updated ' + esc(fmt.date(updatedAt)) + ' · ' : ''}${priced} of ${totalCount} token${totalCount === 1 ? '' : 's'} priced${loadingPrices ? ' — more prices loading…' : ''}${totalCount > MAX_PRICED_TOKENS ? ' (prices loaded for the first ' + MAX_PRICED_TOKENS + ' tokens only)' : ''}${priced < totalCount && !loadingPrices ? ' · unpriced tokens are excluded from the total' : ''} · Prices: ${'Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a>'}</p>
      <p class="hint"><a href="https://solscan.io/account/${esc(walletState.address || '')}" target="_blank" rel="noopener">View this wallet on Solscan</a></p>
      ${tokenListBlocked ? '<p class="hint">SPL token list unavailable: the free public RPC blocks token-account lookups, so only the SOL balance is shown here. See the full holdings on Solscan (link above).</p>' : ''}
      <div style="display:flex; gap:10px; margin-top:12px; flex-wrap:wrap">
        <button class="btn" id="rw-refresh" type="button">Refresh holdings</button>
      </div>`;
    const refreshBtn = body.querySelector('#rw-refresh');
    if (refreshBtn) refreshBtn.addEventListener('click', () => load(walletState.address));
  }

  function renderError(message) {
    body.innerHTML = `
      <div class="error">Could not load on-chain holdings: ${esc(message)}.</div>
      <p class="hint">Your wallet is still connected — only the balance lookup failed. ${walletState.address ? 'You can check the same address on <a href="https://solscan.io/account/' + esc(walletState.address) + '" target="_blank" rel="noopener">Solscan</a>.' : ''}</p>
      <div style="display:flex; gap:10px; margin-top:12px; flex-wrap:wrap">
        <button class="btn" id="rw-retry" type="button">Retry</button>
      </div>`;
    const retryBtn = body.querySelector('#rw-retry');
    if (retryBtn) retryBtn.addEventListener('click', () => load(walletState.address));
  }

  function renderPrompt() {
    body.innerHTML = '<p class="muted">Connect your Phantom wallet (header button above, or the Solana tab) to see your real on-chain holdings here. Paper trading works without a wallet — this panel is the only part that needs one.</p>';
  }

  // Progressive pricing: balances render first; each USD price is fetched
  // through the shared CoinGecko queue and fills its row in as it arrives.
  async function priceRows(seq, address) {
    loadingPrices = true;
    const pricedRows = rows.slice(0, MAX_PRICED_TOKENS);
    for (const r of pricedRows) {
      if (seq !== loadSeq || walletState.address !== address) return; // stale load
      const p = r.mint === SOL_MINT ? await priceSol() : await priceToken(r.mint);
      if (seq !== loadSeq || walletState.address !== address) return;
      r.price = p;
      r.value = p === null ? null : p * r.amount;
      totalUsd = rows.reduce((s, x) => s + (typeof x.value === 'number' ? x.value : 0), 0);
      renderTable();
    }
    loadingPrices = false;
    if (seq === loadSeq && walletState.address === address) renderTable();
  }

  async function load(address) {
    const seq = ++loadSeq;
    if (!address) {
      rows = [];
      totalUsd = 0;
      totalCount = 0;
      updatedAt = null;
      loadingPrices = false;
      tokenListBlocked = false;
      renderPrompt();
      return;
    }
    body.innerHTML = '<p class="muted">Loading on-chain holdings for ' + esc(truncAddr(address)) + '…</p>';
    try {
      const { solLamports, tokens, tokensBlocked } = await loadHoldings(address);
      if (seq !== loadSeq || walletState.address !== address) return; // stale load
      if (solLamports === null && tokens.length === 0) {
        throw new Error('Solana RPC request failed');
      }
      rows = [];
      // Hide Balances masks balance figures as ••• (same rule as the
      // header wallet); a zero SOL balance has nothing to hide.
      const hide = balancesHidden();
      if (solLamports !== null && solLamports > 0) {
        rows.push({
          key: SOL_MINT, mint: SOL_MINT, symbol: 'SOL',
          amount: solLamports / 1e9,
          amountText: hide ? '••• SOL' : fmt.num(solLamports / 1e9, 6) + ' SOL',
          price: null, value: null,
        });
      } else if (solLamports === 0) {
        rows.push({
          key: SOL_MINT, mint: SOL_MINT, symbol: 'SOL',
          amount: 0, amountText: '0 SOL', price: null, value: null,
        });
      }
      for (const t of tokens) {
        rows.push({
          key: t.mint, mint: t.mint, symbol: symbolFor(t.mint),
          amount: t.uiAmount,
          amountText: hide ? '•••' : fmt.num(t.uiAmount, t.decimals === null ? 6 : Math.min(t.decimals, 6)),
          price: null, value: null,
        });
      }
      totalCount = rows.length;
      totalUsd = 0;
      updatedAt = Date.now();
      tokenListBlocked = tokensBlocked;
      renderTable();
      priceRows(seq, address);
    } catch (e) {
      if (seq !== loadSeq || walletState.address !== address) return;
      const msg = /403|Access forbidden/i.test(e.message || '')
        ? 'the public Solana RPC refuses browser requests (Access forbidden) — both the main endpoint and the fallback'
        : (e.message || 'unknown error');
      renderError(msg);
    }
  }

  subscribeWallet(() => {
    load(walletState.address);
  });
  load(walletState.address);
}
