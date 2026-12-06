// Minimal Solana transaction module — no dependencies, no @solana/web3.js.
//
// Why this exists: Jupiter returns a swap as a base64 VersionedTransaction,
// and Phantom's signTransaction() needs a VersionedTransaction object.
// TailTerminal bundles no external libraries by design, and a plain
// browser has no Buffer — so this module implements just enough of the
// Solana wire format to (a) parse a Jupiter swap transaction, (b) hand a
// duck-typed VersionedTransaction to Phantom for signing, and (c) build a
// plain SOL transfer for devnet pipeline testing.
//
// HONEST LIMIT: the duck-typed object is NOT a real web3.js
// VersionedTransaction. It exposes the same surface Phantom reads
// (version, signatures, message with serialize(), and serialize() on the
// transaction itself). It has been verified in Node against a real Jupiter
// swap transaction (parse + serialize round-trip byte-identical), but
// whether Phantom's provider accepts it can only be confirmed by signing
// in a real Phantom wallet — that step is still untested (see the report
// in ~/workspace/long-tail/real-swap-build-REPORT.md). If Phantom rejects
// it, the single seam to replace is versionedTxFromBase64() — swap its
// return value for a real web3.js VersionedTransaction.deserialize() and
// nothing else in the app changes.
//
// Nothing in this module holds keys, signs, or sends on its own: signing
// happens only inside the user's Phantom wallet; sending happens only
// through the RPC helpers below, called with an already-signed
// transaction.

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function b58encode(bytes) {
  if (!bytes || bytes.length === 0) return '';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  // Base58 conversion on a big-integer byte array (base256 -> base58).
  const digits = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '';
  for (let i = 0; i < zeros; i++) out += '1';
  // When the value itself is zero (all input bytes were zero), digits is
  // still [0] — that single zero digit must not add an extra '1'.
  if (!(digits.length === 1 && digits[0] === 0)) {
    for (let i = digits.length - 1; i >= 0; i--) out += B58_ALPHABET[digits[i]];
  }
  return out;
}

export function b58decode(str) {
  if (!str) return new Uint8Array(0);
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  const bytes = [];
  for (let i = zeros; i < str.length; i++) {
    const v = B58_ALPHABET.indexOf(str[i]);
    if (v < 0) throw new Error('Invalid base58 character');
    let carry = v;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[zeros + i] = bytes[bytes.length - 1 - i];
  return out;
}

// Base64 without Buffer (browsers have no Buffer; atob/btoa are universal).
export function b64ToBytes(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// Solana compact-u16 (shortvec): 7 bits per byte, little-endian groups.
function readCompactU16(bytes, offset) {
  let value = 0;
  let shift = 0;
  let i = offset;
  for (;;) {
    if (i >= bytes.length) throw new Error('Truncated compact-u16');
    const b = bytes[i++];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift > 14) throw new Error('compact-u16 too long');
  }
  return { value, next: i };
}

function writeCompactU16(value) {
  const out = [];
  let v = value;
  for (;;) {
    let b = v & 0x7f;
    v >>= 7;
    if (v === 0) { out.push(b); break; }
    out.push(b | 0x80);
  }
  return new Uint8Array(out);
}

function concatBytes(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// Parse one versioned or legacy message. Returns a message object with
// the fields wallets read, plus serialize() returning the exact bytes.
export function parseMessage(messageBytes) {
  const bytes = messageBytes;
  let at = 0;
  let version;
  if (bytes.length === 0) throw new Error('Empty transaction message');
  if ((bytes[0] & 0x80) !== 0) {
    version = bytes[0] & 0x7f;
    at = 1;
  }
  if (bytes.length < at + 3) throw new Error('Truncated message header');
  const header = {
    numRequiredSignatures: bytes[at],
    numReadonlySignedAccounts: bytes[at + 1],
    numReadonlyUnsignedAccounts: bytes[at + 2],
  };
  at += 3;
  const keys = readCompactU16(bytes, at);
  at = keys.next;
  const accountKeys = [];
  for (let i = 0; i < keys.value; i++) {
    if (at + 32 > bytes.length) throw new Error('Truncated account key');
    accountKeys.push(b58encode(bytes.subarray(at, at + 32)));
    at += 32;
  }
  if (at + 32 > bytes.length) throw new Error('Truncated blockhash');
  const recentBlockhash = b58encode(bytes.subarray(at, at + 32));
  at += 32;
  const nIx = readCompactU16(bytes, at);
  at = nIx.next;
  const instructions = [];
  for (let i = 0; i < nIx.value; i++) {
    if (at >= bytes.length) throw new Error('Truncated instruction');
    const programIdIndex = bytes[at++];
    const acc = readCompactU16(bytes, at);
    at = acc.next;
    const accounts = [];
    for (let j = 0; j < acc.value; j++) {
      if (at >= bytes.length) throw new Error('Truncated instruction accounts');
      accounts.push(bytes[at++]);
    }
    const dat = readCompactU16(bytes, at);
    at = dat.next;
    if (at + dat.value > bytes.length) throw new Error('Truncated instruction data');
    const data = bytes.slice(at, at + dat.value);
    at += dat.value;
    instructions.push({
      programIdIndex,
      programId: accountKeys[programIdIndex] || null,
      accounts,
      data,
    });
  }
  const addressTableLookups = [];
  if (version !== undefined) {
    const nLut = readCompactU16(bytes, at);
    at = nLut.next;
    for (let i = 0; i < nLut.value; i++) {
      if (at + 32 > bytes.length) throw new Error('Truncated address table lookup');
      const accountKey = b58encode(bytes.subarray(at, at + 32));
      at += 32;
      const w = readCompactU16(bytes, at);
      at = w.next;
      const writableIndexes = Array.from(bytes.subarray(at, at + w.value));
      at += w.value;
      const r = readCompactU16(bytes, at);
      at = r.next;
      const readonlyIndexes = Array.from(bytes.subarray(at, at + r.value));
      at += r.value;
      addressTableLookups.push({ accountKey, writableIndexes, readonlyIndexes });
    }
  }
  return {
    version,
    header,
    accountKeys,
    recentBlockhash,
    instructions,
    addressTableLookups,
    serialize() { return bytes.slice(); },
  };
}

// Parse a full wire transaction (signatures + message) into a duck-typed
// VersionedTransaction: the shape Phantom's signTransaction() reads.
// serialize() returns the exact original wire bytes (options ignored).
export function versionedTxFromBase64(b64) {
  const wire = b64ToBytes(b64);
  const sigs = readCompactU16(wire, 0);
  const signatures = [];
  let at = sigs.next;
  for (let i = 0; i < sigs.value; i++) {
    if (at + 64 > wire.length) throw new Error('Truncated signature');
    signatures.push(wire.slice(at, at + 64));
    at += 64;
  }
  const messageBytes = wire.slice(at);
  const message = parseMessage(messageBytes);
  return {
    version: message.version,
    signatures,
    message,
    serialize() { return wire.slice(); },
  };
}

// Serialize a parsed transaction after its signatures were replaced
// (e.g. with the signatures Phantom returned). Pure byte assembly.
export function serializeParsedTx(tx) {
  const sigBytes = concatBytes(tx.signatures.map((s) => {
    if (s.length !== 64) throw new Error('Signature must be 64 bytes');
    return s;
  }));
  return concatBytes([writeCompactU16(tx.signatures.length), sigBytes, tx.message.serialize()]);
}

// First signature of a signed transaction, as base58. Accepts: a
// web3.js-style object with serialize(), a duck-typed object with a
// signatures array, or a base64 wire string. Throws honestly otherwise.
export function signatureFromSignedTx(signed) {
  if (typeof signed === 'string') {
    const tx = versionedTxFromBase64(signed);
    if (!tx.signatures.length) throw new Error('Signed transaction has no signatures');
    return b58encode(tx.signatures[0]);
  }
  if (signed && Array.isArray(signed.signatures) && signed.signatures.length) {
    const s0 = signed.signatures[0];
    if (s0 instanceof Uint8Array && s0.length === 64) return b58encode(s0);
    if (typeof s0 === 'string') return s0;
  }
  if (signed && typeof signed.serialize === 'function') {
    const bytes = signed.serialize();
    const tx = versionedTxFromBase64(bytesToB64(bytes));
    if (!tx.signatures.length) throw new Error('Signed transaction has no signatures');
    return b58encode(tx.signatures[0]);
  }
  throw new Error('Could not read a signature from the signed transaction');
}

// Build a v0 SOL transfer transaction (SystemProgram transfer) for the
// devnet pipeline test: from -> to, lamports, fresh blockhash. Returns a
// duck-typed transaction ready for Phantom signing. No Jupiter, no
// liquidity needed — it only proves sign -> send -> confirm works.
const SYSTEM_PROGRAM = '11111111111111111111111111111111';

export function buildTransferTx({ from, to, lamports, blockhash }) {
  if (!from || !to || !blockhash) throw new Error('buildTransferTx needs from, to and blockhash');
  if (!Number.isSafeInteger(lamports) || lamports <= 0) throw new Error('lamports must be a positive integer');
  const fromBytes = b58decode(from);
  const toBytes = b58decode(to);
  const programBytes = b58decode(SYSTEM_PROGRAM);
  const blockhashBytes = b58decode(blockhash);
  if (fromBytes.length !== 32 || toBytes.length !== 32 || programBytes.length !== 32 || blockhashBytes.length !== 32) {
    throw new Error('Invalid address or blockhash');
  }
  // Instruction data: u32 LE 2 (transfer) + u64 LE lamports.
  const data = new Uint8Array(12);
  const dv = new DataView(data.buffer);
  dv.setUint32(0, 2, true);
  dv.setBigUint64(4, BigInt(lamports), true);
  const message = concatBytes([
    new Uint8Array([0x80]), // version 0
    new Uint8Array([1, 0, 1]), // header: 1 required sig, 0 readonly signed, 1 readonly unsigned
    writeCompactU16(3),
    fromBytes, toBytes, programBytes,
    blockhashBytes,
    writeCompactU16(1), // 1 instruction
    new Uint8Array([2]), // programIdIndex = 2 (System Program)
    writeCompactU16(2), new Uint8Array([0, 1]), // accounts [from, to]
    writeCompactU16(data.length), data,
    writeCompactU16(0), // no address table lookups
  ]);
  const signatures = [new Uint8Array(64)];
  const tx = {
    version: 0,
    signatures,
    message: parseMessage(message),
    serialize() { return serializeParsedTx(this); },
  };
  return tx;
}

// ---------- RPC helpers (same fallback pattern as realwallet.js) ----------

async function rpcCall(urls, method, params) {
  let lastErr = null;
  for (const url of urls) {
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

export async function getLatestBlockhash(urls) {
  const r = await rpcCall(urls, 'getLatestBlockhash', [{ commitment: 'finalized' }]);
  if (!r || !r.value || typeof r.value.blockhash !== 'string') throw new Error('Solana RPC: no blockhash returned');
  return r.value.blockhash;
}

export async function sendRawTransaction(urls, base64Tx, opts = {}) {
  const r = await rpcCall(urls, 'sendTransaction', [
    base64Tx,
    { encoding: 'base64', skipPreflight: !!opts.skipPreflight, preflightCommitment: 'confirmed', maxRetries: 3 },
  ]);
  if (typeof r !== 'string' || !r) throw new Error('Solana RPC: no signature returned');
  return r; // base58 signature
}

// Poll getSignatureStatuses until the signature is confirmed/finalized
// or the timeout elapses. Returns { status, err } — err is the real
// on-chain error when the transaction failed, never a made-up success.
export async function confirmSignature(urls, signature, { timeoutMs = 60000, commitment = 'confirmed' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = null;
  while (Date.now() < deadline) {
    const r = await rpcCall(urls, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]);
    const st = r && Array.isArray(r.value) ? r.value[0] : null;
    if (st) {
      lastStatus = st;
      if (st.err) return { status: st, err: st.err };
      if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') {
        return { status: st, err: null };
      }
    }
    await new Promise((res) => setTimeout(res, 2000));
  }
  return { status: lastStatus, err: null, timedOut: true };
}
