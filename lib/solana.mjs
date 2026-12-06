// Solana mainnet wallet reader with dual-RPC failover, gentle pacing, and plain-English tx delta parsing.

import { SOL_MINT } from './coingecko.mjs';

export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const CURATED_WALLETS = [
  {
    id: 'swapper',
    label: 'Everyday Swapper',
    shortNote: 'Live SOL / USDC swaps on mainnet',
    address: 'wgmixMf9HcAgxePAN8BFYrxBHEQAyZxyvj8neEnagxp',
  },
  {
    id: 'toly',
    label: 'toly.sol (Spam Filter Demo)',
    shortNote: 'Public wallet with 1,000+ dust & spam tokens filtered',
    address: '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY',
  },
  {
    id: 'defi',
    label: 'Active DeFi Wallet',
    shortNote: 'Recent Solana DEX swaps & transfers',
    address: 'FYJhrFW4mBnMk8BcrpsR8sgXhDcFV2wtWoyENcZBjVq8',
  },
];

export function isValidSolanaAddress(address) {
  return typeof address === 'string' && BASE58_RE.test(address.trim());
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
      return {
        result: json?.result,
        proof: {
          provider: `Solana RPC (${new URL(url).hostname})`,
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractWalletAccountKeyStrings(tx) {
  const keys = tx?.transaction?.message?.accountKeys || [];
  return keys.map((k) => (typeof k === 'string' ? k : k?.pubkey || ''));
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

  return {
    signature: sig,
    blockTime,
    timestampIso: blockTime > 0 ? new Date(blockTime * 1000).toISOString() : null,
    slot: tx.slot || null,
    failed,
    isFeePayer,
    feeSol,
    kind,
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

  return {
    address: addr,
    solBalance,
    holdings: [...holdingsByMint.values()],
    transactions: parsedTxs,
    txScannedCount: targetSigs.length,
    txParsedCount: parsedTxs.length,
    txSkippedCount,
    rpcDegradedNotes,
    proofs,
  };
}
