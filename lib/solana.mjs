// Solana mainnet wallet reader with dual-RPC failover, on-chain .sol SNS PDA resolution,
// versioned transaction (v0/v1 ALT) balance-delta parsing, and consumer protocol venue identification.

import crypto from 'node:crypto';
import { SOL_MINT } from './coingecko.mjs';

export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
export const STAKE_PROGRAM_ID = 'Stake11111111111111111111111111111111111111';
export const SNS_NAME_PROGRAM_ID = 'namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX';
export const SNS_SOL_TLD_AUTHORITY = '58PwtjSDuFHuUkYjH9BYnnQKHfwo9reZhC2zMJv9JPkx';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOL_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.sol$/i;

// Ordered by consumer-facing specificity (aggregators before underlying AMMs; System Program only for pure SOL transfers)
export const VENUE_PROGRAM_RULES = [
  {
    label: 'Jupiter',
    programIds: [
      'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
      'JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB',
      'DCA265Vj8a9CEuX1eb1LWRnDT7uK6q1xMipnNyatn23M',
      'j1o2qRpjcyUwEvwtcfhEQefh773ZgjxcVRry7LDqg5X',
    ],
  },
  {
    label: 'Pump.fun',
    programIds: [
      '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
    ],
  },
  {
    label: 'Raydium',
    programIds: [
      '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',
      'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
      'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
      'routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS',
    ],
  },
  {
    label: 'Orca',
    programIds: [
      'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
      '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP',
    ],
  },
  {
    label: 'Meteora',
    programIds: [
      'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
      'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB',
      'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
    ],
  },
  {
    label: 'Stake Program',
    programIds: [STAKE_PROGRAM_ID],
  },
];

export const CURATED_WALLETS = [
  {
    id: 'swapper',
    label: 'Everyday Swapper',
    shortNote: 'Live SOL / SPL swaps on mainnet',
    address: 'wgmixMf9HcAgxePAN8BFYrxBHEQAyZxyvj8neEnagxp',
    domain: null,
  },
  {
    id: 'toly',
    label: 'toly.sol',
    shortNote: 'Public wallet with 1,000+ dust & spam tokens filtered',
    address: '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY',
    domain: 'toly.sol',
  },
  {
    id: 'defi',
    label: 'DeFi Wallet',
    shortNote: 'Recent Solana DEX swaps & transfers',
    address: 'FYJhrFW4mBnMk8BcrpsR8sgXhDcFV2wtWoyENcZBjVq8',
    domain: null,
  },
];

// --- Pure Base58 & Ed25519 PDA helpers for zero-dependency on-chain .sol SNS resolution ---

function base58Decode(str) {
  let num = 0n;
  for (const ch of str) {
    const idx = BASE58_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('Invalid Base58 character');
    num = num * 58n + BigInt(idx);
  }
  const bytes = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  for (const ch of str) {
    if (ch === '1') bytes.push(0);
    else break;
  }
  return Buffer.from(bytes.reverse());
}

function base58Encode(buf) {
  let num = 0n;
  for (const b of buf) num = (num << 8n) + BigInt(b);
  let out = '';
  while (num > 0n) {
    out = BASE58_ALPHABET[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of buf) {
    if (b === 0) out = `1${out}`;
    else break;
  }
  return out || '1';
}

const ED25519_P = (1n << 255n) - 19n;
const ED25519_D =
  37095705934669439343138083508754565189542113879843219016388785533085940283555n;

function modPow(base, exp, mod) {
  let res = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = (res * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return res;
}

function isOnEd25519Curve(buf32) {
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) {
    const b = i === 31 ? buf32[i] & 0x7f : buf32[i];
    y = (y << 8n) | BigInt(b);
  }
  if (y >= ED25519_P) return false;
  const y2 = (y * y) % ED25519_P;
  const u = (y2 - 1n + ED25519_P) % ED25519_P;
  const v = (ED25519_D * y2 + 1n) % ED25519_P;
  const vInv = modPow(v, ED25519_P - 2n, ED25519_P);
  const x2 = (u * vInv) % ED25519_P;
  if (x2 === 0n) {
    return (buf32[31] & 0x80) === 0;
  }
  return modPow(x2, (ED25519_P - 1n) >> 1n, ED25519_P) === 1n;
}

const SNS_NAME_PROGRAM_BYTES = base58Decode(SNS_NAME_PROGRAM_ID);
const SNS_SOL_TLD_BYTES = base58Decode(SNS_SOL_TLD_AUTHORITY);
const PDA_MARKER = Buffer.from('ProgramDerivedAddress');
const ZERO_32 = Buffer.alloc(32);

export function isValidSolanaAddress(address) {
  return typeof address === 'string' && BASE58_RE.test(address.trim());
}

export function isValidSolDomain(raw) {
  return typeof raw === 'string' && SOL_DOMAIN_RE.test(raw.trim());
}

export function getKnownDomainForAddress(address) {
  const match = CURATED_WALLETS.find((w) => w.address === address && w.domain);
  return match?.domain || null;
}

export function deriveSnsDomainKey(domain) {
  const cleaned = String(domain || '').trim().toLowerCase();
  if (!SOL_DOMAIN_RE.test(cleaned)) {
    throw new Error('Invalid .sol domain syntax.');
  }
  const label = cleaned.slice(0, -4);
  const hashed = crypto.createHash('sha256').update(`SPL Name Service${label}`).digest();
  for (let bump = 255; bump >= 0; bump -= 1) {
    const candidate = crypto
      .createHash('sha256')
      .update(hashed)
      .update(ZERO_32)
      .update(SNS_SOL_TLD_BYTES)
      .update(Buffer.from([bump]))
      .update(SNS_NAME_PROGRAM_BYTES)
      .update(PDA_MARKER)
      .digest();
    if (!isOnEd25519Curve(candidate)) {
      return base58Encode(candidate);
    }
  }
  throw new Error(`Unable to derive SNS registry address for ${cleaned}`);
}

const snsCache = new Map();
const SNS_CACHE_TTL_MS = 600_000;

export function clearSnsCacheForTests() {
  snsCache.clear();
}

function getRpcUrls() {
  const raw = (
    process.env.SOLANA_RPC_URLS ||
    process.env.SOLANA_RPC_URL ||
    'https://solana-rpc.publicnode.com,https://api.mainnet-beta.solana.com'
  ).trim();
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function solanaRpcCall(method, params, { timeoutMs = 10_000 } = {}) {
  const urls = getRpcUrls();
  let lastErr = null;

  for (const url of urls) {
    const started = Date.now();
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - started;
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`RPC HTTP ${res.status} on ${new URL(url).hostname}`);
        continue;
      }
      const json = await res.json();
      if (json?.error) {
        const code = json.error.code;
        if (code === 429 || code === -32015 || code === -32005) {
          lastErr = new Error(`RPC ${code}: ${json.error.message}`);
          continue;
        }
        throw new Error(`RPC error ${code}: ${json.error.message}`);
      }
      const host = new URL(url).hostname;
      return {
        result: json?.result,
        rpcHost: host,
        proof: {
          provider: `Solana RPC (${host})`,
          endpoint: method,
          status: res.status,
          latencyMs,
          cached: false,
          fetchedAt: new Date().toISOString(),
        },
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`All Solana RPC endpoints failed for ${method}`);
}

export async function resolveSolDomain(domain, { rpcFn = solanaRpcCall } = {}) {
  const normalized = String(domain || '').trim().toLowerCase();
  if (!isValidSolDomain(normalized)) {
    const err = new Error(
      'Invalid .sol domain name. Use letters, numbers, and hyphens before .sol (e.g. toly.sol).',
    );
    err.status = 400;
    throw err;
  }

  const now = Date.now();
  const cached = snsCache.get(normalized);
  if (cached && cached.expiresAt > now) {
    return {
      domain: normalized,
      address: cached.address,
      pda: cached.pda,
      proof: {
        provider: 'Solana SNS (cached)',
        endpoint: `getAccountInfo (${normalized})`,
        status: 200,
        latencyMs: 0,
        cached: true,
        fetchedAt: cached.fetchedAt,
      },
    };
  }

  const pda = deriveSnsDomainKey(normalized);
  const { result, proof } = await rpcFn('getAccountInfo', [pda, { encoding: 'base64' }]);
  const account = result?.value;
  const b64 = Array.isArray(account?.data) ? account.data[0] : null;
  if (!account || !b64 || account.owner !== SNS_NAME_PROGRAM_ID) {
    const err = new Error(
      `Could not find "${normalized}" on Solana Name Service. Check the spelling or paste the Base58 wallet address directly.`,
    );
    err.status = 404;
    throw err;
  }

  const raw = Buffer.from(b64, 'base64');
  if (raw.length < 96) {
    const err = new Error(`SNS account data for "${normalized}" is incomplete.`);
    err.status = 404;
    throw err;
  }

  // SPL Name Service header layout: parentName [0..32], owner [32..64], class [64..96]
  const owner = base58Encode(raw.subarray(32, 64));
  if (!isValidSolanaAddress(owner) || owner === SYSTEM_PROGRAM_ID) {
    const err = new Error(`"${normalized}" does not point to an active Solana wallet address.`);
    err.status = 404;
    throw err;
  }

  const fetchedAt = new Date().toISOString();
  if (snsCache.size > 200) snsCache.clear();
  snsCache.set(normalized, { address: owner, pda, fetchedAt, expiresAt: now + SNS_CACHE_TTL_MS });

  return {
    domain: normalized,
    address: owner,
    pda,
    proof: {
      ...proof,
      endpoint: `getAccountInfo (SNS ${normalized})`,
    },
  };
}

export async function resolveWalletIdentifier(rawInput, { rpcFn = solanaRpcCall } = {}) {
  const cleaned = String(rawInput || '').trim();
  if (isValidSolanaAddress(cleaned)) {
    return {
      address: cleaned,
      resolvedDomain: getKnownDomainForAddress(cleaned),
      proof: null,
    };
  }
  if (cleaned.toLowerCase().endsWith('.sol')) {
    const resolved = await resolveSolDomain(cleaned, { rpcFn });
    return {
      address: resolved.address,
      resolvedDomain: resolved.domain,
      proof: resolved.proof,
    };
  }
  const err = new Error(
    'Please enter a valid Solana address (32–44 Base58 characters) or .sol domain (e.g. toly.sol).',
  );
  err.status = 400;
  throw err;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Supports Legacy and Versioned (v0 / v1 ALT) Solana transactions by appending meta.loadedAddresses
export function extractWalletAccountKeyStrings(tx) {
  const staticKeys = (tx?.transaction?.message?.accountKeys || []).map((k) =>
    typeof k === 'string' ? k : k?.pubkey || '',
  );
  const writable = (tx?.meta?.loadedAddresses?.writable || []).map((k) =>
    typeof k === 'string' ? k : k?.pubkey || '',
  );
  const readonly = (tx?.meta?.loadedAddresses?.readonly || []).map((k) =>
    typeof k === 'string' ? k : k?.pubkey || '',
  );
  return [...staticKeys, ...writable, ...readonly];
}

export function detectTransactionVenue(tx, accountKeys = [], kind = 'CONTRACT', mintsTouched = []) {
  const seenPrograms = new Set(accountKeys.filter(Boolean));
  for (const ix of tx?.transaction?.message?.instructions || []) {
    if (ix?.programId) seenPrograms.add(ix.programId);
  }
  for (const inner of tx?.meta?.innerInstructions || []) {
    for (const ix of inner?.instructions || []) {
      if (ix?.programId) seenPrograms.add(ix.programId);
    }
  }

  for (const rule of VENUE_PROGRAM_RULES) {
    if (rule.programIds.some((pid) => seenPrograms.has(pid))) {
      return rule.label;
    }
  }

  // Only label System Program when it is a plain native SOL transfer with no token program involved
  const isPureSolTransfer =
    (kind === 'SEND' || kind === 'RECEIVE') &&
    mintsTouched.length === 1 &&
    mintsTouched[0] === SOL_MINT &&
    seenPrograms.has(SYSTEM_PROGRAM_ID) &&
    !seenPrograms.has(SPL_TOKEN_PROGRAM_ID) &&
    !seenPrograms.has(TOKEN_2022_PROGRAM_ID);

  if (isPureSolTransfer) {
    return 'System Program';
  }

  return null;
}

// Pure parser: converts a raw Solana jsonParsed transaction into exact per-mint balance changes for `walletAddress`.
export function parseWalletTransaction(tx, walletAddress, signatureHint = '') {
  if (!tx || !tx.meta) return null;
  const sig = signatureHint || tx.transaction?.signatures?.[0] || '';
  const blockTime = Number(tx.blockTime || 0);
  const failed = Boolean(tx.meta.err);
  const accountKeys = extractWalletAccountKeyStrings(tx);
  const walletIdx = accountKeys.indexOf(walletAddress);
  const isFeePayer = walletIdx === 0;
  const feeLamports = isFeePayer ? Number(tx.meta.fee || 0) : 0;
  const feeSol = feeLamports / 1e9;

  const movements = new Map();

  // 1. Native SOL balance delta (excluding network fee so transfer amount is exact)
  if (!failed && walletIdx >= 0) {
    const preLamports = Number(tx.meta.preBalances?.[walletIdx] ?? 0);
    const postLamports = Number(tx.meta.postBalances?.[walletIdx] ?? 0);
    const rawDeltaSol = (postLamports - preLamports) / 1e9;
    const netTransferSol = rawDeltaSol + feeSol;
    // Ignore tiny rent/rounding noise below 0.00001 SOL (~$0.0006)
    if (Math.abs(netTransferSol) >= 0.00001) {
      movements.set(SOL_MINT, (movements.get(SOL_MINT) || 0) + netTransferSol);
    }
  }

  // 2. SPL & Token-2022 balance deltas owned by walletAddress
  if (!failed) {
    const preByMint = new Map();
    const postByMint = new Map();

    for (const tb of tx.meta.preTokenBalances || []) {
      if (tb?.owner !== walletAddress || !tb?.mint) continue;
      const amt = Number(tb.uiTokenAmount?.uiAmountString ?? tb.uiTokenAmount?.uiAmount ?? 0);
      if (Number.isFinite(amt)) {
        preByMint.set(tb.mint, (preByMint.get(tb.mint) || 0) + amt);
      }
    }
    for (const tb of tx.meta.postTokenBalances || []) {
      if (tb?.owner !== walletAddress || !tb?.mint) continue;
      const amt = Number(tb.uiTokenAmount?.uiAmountString ?? tb.uiTokenAmount?.uiAmount ?? 0);
      if (Number.isFinite(amt)) {
        postByMint.set(tb.mint, (postByMint.get(tb.mint) || 0) + amt);
      }
    }

    const allMints = new Set([...preByMint.keys(), ...postByMint.keys()]);
    for (const mint of allMints) {
      const delta = (postByMint.get(mint) || 0) - (preByMint.get(mint) || 0);
      if (Math.abs(delta) > 1e-9) {
        movements.set(mint, (movements.get(mint) || 0) + delta);
      }
    }
  }

  const inflows = [];
  const outflows = [];
  for (const [mint, delta] of movements.entries()) {
    if (delta > 0) inflows.push({ mint, amount: delta });
    else if (delta < 0) outflows.push({ mint, amount: Math.abs(delta) });
  }

  let kind = 'CONTRACT';
  if (failed) kind = 'FAILED';
  else if (inflows.length > 0 && outflows.length > 0) kind = 'SWAP';
  else if (inflows.length > 0) kind = 'RECEIVE';
  else if (outflows.length > 0) kind = 'SEND';

  const venueLabel = detectTransactionVenue(tx, accountKeys, kind, [...movements.keys()]);

  return {
    signature: sig,
    blockTime,
    timestampIso: blockTime > 0 ? new Date(blockTime * 1000).toISOString() : null,
    slot: tx.slot || null,
    failed,
    isFeePayer,
    feeSol,
    kind,
    venueLabel,
    inflows,
    outflows,
  };
}

export async function fetchWalletChainSnapshot(walletAddress, { txLimit = 14, rpcFn = solanaRpcCall } = {}) {
  const addr = walletAddress.trim();
  if (!isValidSolanaAddress(addr)) {
    throw new Error('Invalid Solana wallet address (expected 32–44 Base58 characters).');
  }

  const proofs = [];
  const [balRes, splRes, tok22Res, sigsRes] = await Promise.allSettled([
    rpcFn('getBalance', [addr]),
    rpcFn('getTokenAccountsByOwner', [addr, { programId: SPL_TOKEN_PROGRAM_ID }, { encoding: 'jsonParsed' }]),
    rpcFn('getTokenAccountsByOwner', [addr, { programId: TOKEN_2022_PROGRAM_ID }, { encoding: 'jsonParsed' }]),
    rpcFn('getSignaturesForAddress', [addr, { limit: Math.min(20, Math.max(5, txLimit)) }]),
  ]);

  if (balRes.status !== 'fulfilled') {
    throw new Error(`Unable to read wallet balance from Solana RPC: ${balRes.reason?.message || 'failed'}`);
  }
  proofs.push(balRes.value.proof);

  const solBalance = Number(balRes.value.result?.value || 0) / 1e9;
  const holdingsByMint = new Map();
  holdingsByMint.set(SOL_MINT, { mint: SOL_MINT, amount: solBalance, decimals: 9, program: 'native' });

  const rpcDegradedNotes = [];
  const degradedHoldingPrograms = [];
  for (const [label, res] of [
    ['SPL', splRes],
    ['Token-2022', tok22Res],
  ]) {
    if (res.status === 'fulfilled') {
      proofs.push(res.value.proof);
      for (const acc of res.value.result?.value || []) {
        const info = acc?.account?.data?.parsed?.info;
        const mint = info?.mint;
        const amt = Number(info?.tokenAmount?.uiAmountString ?? info?.tokenAmount?.uiAmount ?? 0);
        const decimals = Number(info?.tokenAmount?.decimals ?? 0);
        if (!mint || !Number.isFinite(amt) || amt <= 0) continue;
        const prev = holdingsByMint.get(mint);
        holdingsByMint.set(mint, {
          mint,
          amount: (prev?.amount || 0) + amt,
          decimals,
          program: label,
        });
      }
    } else {
      degradedHoldingPrograms.push(label);
      rpcDegradedNotes.push(`${label} holdings unavailable (${res.reason?.message || 'RPC error'})`);
    }
  }

  const signatures = sigsRes.status === 'fulfilled' ? sigsRes.value.result || [] : [];
  if (sigsRes.status === 'fulfilled') {
    proofs.push(sigsRes.value.proof);
  } else {
    rpcDegradedNotes.push(`Recent history unavailable (${sigsRes.reason?.message || 'RPC error'})`);
  }

  // Fetch transaction details in small paced batches to respect public RPC limits cleanly
  const parsedTxs = [];
  let txSkippedCount = 0;
  const targetSigs = signatures.slice(0, txLimit);
  const txFetchStarted = Date.now();
  const txRpcHosts = new Set();

  for (let i = 0; i < targetSigs.length; i += 3) {
    const batch = targetSigs.slice(i, i + 3);
    const results = await Promise.allSettled(
      batch.map((s) =>
        rpcFn('getTransaction', [
          s.signature,
          { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 },
        ]),
      ),
    );
    for (let j = 0; j < results.length; j += 1) {
      const r = results[j];
      if (r.status === 'fulfilled' && r.value?.result) {
        if (r.value.rpcHost) txRpcHosts.add(r.value.rpcHost);
        else if (r.value.proof?.provider) txRpcHosts.add(r.value.proof.provider);
        const parsed = parseWalletTransaction(r.value.result, addr, batch[j].signature);
        if (parsed) parsedTxs.push(parsed);
        else txSkippedCount += 1;
      } else {
        txSkippedCount += 1;
      }
    }
    if (i + 3 < targetSigs.length) {
      await sleep(110);
    }
  }

  if (targetSigs.length > 0) {
    const hostSummary = txRpcHosts.size > 0 ? [...txRpcHosts].join(', ') : 'Solana RPC';
    proofs.push({
      provider: hostSummary.startsWith('Solana RPC') ? hostSummary : `Solana RPC (${hostSummary})`,
      endpoint: `getTransaction × ${targetSigs.length} (${parsedTxs.length} parsed${txSkippedCount > 0 ? `, ${txSkippedCount} skipped` : ''})`,
      status: parsedTxs.length > 0 ? 200 : 503,
      latencyMs: Date.now() - txFetchStarted,
      cached: false,
      fetchedAt: new Date().toISOString(),
    });
  }

  return {
    address: addr,
    solBalance,
    holdings: [...holdingsByMint.values()],
    transactions: parsedTxs,
    txScannedCount: targetSigs.length,
    txParsedCount: parsedTxs.length,
    txSkippedCount,
    degradedHoldingPrograms,
    rpcDegradedNotes,
    proofs,
  };
}
