import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import {
  ATTRIBUTION,
  ATTRIBUTION_URL,
  MINT_TO_CG_ID,
  SOL_MINT,
  SUPPORTED_FIATS,
  USDC_MINT,
  USDT_MINT,
  fetchFiatRates,
  fetchHistoricalPriceSeriesForMint,
  fetchSolanaTokensMulti,
  getCoinGeckoHealth,
} from './lib/coingecko.mjs';
import {
  CURATED_WALLETS,
  fetchWalletChainSnapshot,
  resolveWalletIdentifier,
} from './lib/solana.mjs';
import {
  buildConsumerLedger,
  buildTaxCsv,
  normalizeFiat,
  normalizeMethod,
} from './lib/ledger.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8443);
const startedAt = Date.now();

export const SERVICE_VERSION = '1.2.0';
export const WALLET_SOFT_TTL_MS = 120_000; // 2-minute fresh window + background SWR
export const DEFAULT_MAX_STALE_MS = 7 * 24 * 3600 * 1000; // 7-day persistent fallback ceiling
const MAX_WALLET_CACHE = 40;
const MAX_DISK_WALLETS = 12;
const MIN_FORCE_REFRESH_COOLDOWN_MS = 10_000;
const CURATED_ADDRESS_SET = new Set(CURATED_WALLETS.map((w) => w.address));

const walletBundleCache = new Map();
const inFlightBundles = new Map();

const warmupState = {
  status: 'idle',
  startedAt: null,
  completedAt: null,
  warmedWallets: 0,
  totalCuratedWallets: CURATED_WALLETS.length,
  refreshIntervalMs: WALLET_SOFT_TTL_MS,
};

let customBundleFetcher = null;

function getSnapshotPath() {
  const raw = process.env.SNAPSHOT_CACHE_PATH?.trim() || '/tmp/clearbasis-snapshots.json';
  return raw === 'none' ? null : raw;
}

function getMaxStaleMs() {
  const configured = process.env.CLEARBASIS_MAX_STALE_MS?.trim();
  const parsed = Number(configured);
  return configured && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_STALE_MS;
}

// Tiered holding prioritization before applying the 90-token batch quote cap:
// Tier 1: Known blue-chips, stablecoins, and LSTs (MINT_TO_CG_ID; SOL/USDC/USDT first)
// Tier 2: Active mints seen in recent transactions
// Tier 3: Deterministic order by token program (native -> SPL -> Token-2022) and balance descending
const CORE_STABLES_RANK = new Map([
  [SOL_MINT, 0],
  [USDC_MINT, 1],
  [USDT_MINT, 2],
]);
const PROGRAM_RANK = new Map([
  ['native', 0],
  ['SPL', 1],
  ['Token-2022', 2],
]);

export function prioritizeHoldingMints(holdings = [], txMints = new Set(), limit = 90) {
  const sorted = [...holdings].sort((a, b) => {
    const aTier1 = Boolean(MINT_TO_CG_ID[a.mint]);
    const bTier1 = Boolean(MINT_TO_CG_ID[b.mint]);
    if (aTier1 !== bTier1) return aTier1 ? -1 : 1;

    if (aTier1 && bTier1) {
      const aCore = CORE_STABLES_RANK.has(a.mint) ? CORE_STABLES_RANK.get(a.mint) : 99;
      const bCore = CORE_STABLES_RANK.has(b.mint) ? CORE_STABLES_RANK.get(b.mint) : 99;
      if (aCore !== bCore) return aCore - bCore;
    }

    const aTier2 = txMints.has(a.mint);
    const bTier2 = txMints.has(b.mint);
    if (aTier2 !== bTier2) return aTier2 ? -1 : 1;

    const aProg = PROGRAM_RANK.has(a.program) ? PROGRAM_RANK.get(a.program) : 9;
    const bProg = PROGRAM_RANK.has(b.program) ? PROGRAM_RANK.get(b.program) : 9;
    if (aProg !== bProg) return aProg - bProg;

    const amtDiff = Number(b.amount || 0) - Number(a.amount || 0);
    if (amtDiff !== 0) return amtDiff;

    return String(a.mint).localeCompare(String(b.mint));
  });

  const out = [];
  const seen = new Set();
  for (const h of sorted) {
    if (!h?.mint || seen.has(h.mint)) continue;
    seen.add(h.mint);
    out.push(h.mint);
    if (out.length >= limit) break;
  }
  return out;
}

// Prioritizes transaction mints for historical series lookup (up to `limit`, default 8):
// Always keeps SOL first, then ranks by swap leg frequency, blue-chip benchmark status, and total tx frequency.
export function prioritizeActiveTxMints(transactions = [], tokenMap = new Map(), limit = 8) {
  const swapCounts = new Map();
  const totalCounts = new Map();
  const candidates = new Set([SOL_MINT]);

  for (const tx of transactions) {
    const seenInTx = new Set();
    for (const leg of [...(tx.inflows || []), ...(tx.outflows || [])]) {
      if (!leg?.mint) continue;
      candidates.add(leg.mint);
      if (!seenInTx.has(leg.mint)) {
        seenInTx.add(leg.mint);
        totalCounts.set(leg.mint, (totalCounts.get(leg.mint) || 0) + 1);
        if (tx.kind === 'SWAP') {
          swapCounts.set(leg.mint, (swapCounts.get(leg.mint) || 0) + 1);
        }
      }
    }
  }

  return [...candidates]
    .filter((m) => m === SOL_MINT || tokenMap.has(m))
    .sort((a, b) => {
      if (a === SOL_MINT) return -1;
      if (b === SOL_MINT) return 1;
      const swapDiff = (swapCounts.get(b) || 0) - (swapCounts.get(a) || 0);
      if (swapDiff !== 0) return swapDiff;
      const aMajor = Boolean(MINT_TO_CG_ID[a]);
      const bMajor = Boolean(MINT_TO_CG_ID[b]);
      if (aMajor !== bMajor) return aMajor ? -1 : 1;
      const totDiff = (totalCounts.get(b) || 0) - (totalCounts.get(a) || 0);
      if (totDiff !== 0) return totDiff;
      return String(a).localeCompare(String(b));
    })
    .slice(0, limit);
}

// --- Persistent disk snapshot helpers ---

function serializeBundle(bundle) {
  return {
    chainSnapshot: bundle.chainSnapshot,
    tokenMap: [...bundle.tokenMap.entries()],
    queriedMints: [...bundle.queriedMints],
    seriesByMint: [...bundle.seriesByMint.entries()],
    fxRates: bundle.fxRates,
    solPriceUsd: bundle.solPriceUsd,
    proofs: bundle.proofs,
    generatedAt: bundle.generatedAt,
  };
}

function deserializeBundle(raw) {
  if (!raw || typeof raw !== 'object' || !raw.chainSnapshot) return null;
  return {
    chainSnapshot: raw.chainSnapshot,
    tokenMap: new Map(Array.isArray(raw.tokenMap) ? raw.tokenMap : []),
    queriedMints: new Set(Array.isArray(raw.queriedMints) ? raw.queriedMints : []),
    seriesByMint: new Map(Array.isArray(raw.seriesByMint) ? raw.seriesByMint : []),
    fxRates: raw.fxRates || { USD: 1 },
    solPriceUsd: raw.solPriceUsd ?? null,
    proofs: Array.isArray(raw.proofs) ? raw.proofs : [],
    generatedAt: raw.generatedAt || new Date().toISOString(),
  };
}

function readDiskSnapshots(filePath) {
  if (!filePath) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return {};
    const out = {};
    const now = Date.now();
    for (const [addr, rec] of Object.entries(raw)) {
      if (
        rec &&
        Number.isSafeInteger(rec.fetchedAtMs) &&
        rec.fetchedAtMs > 0 &&
        rec.fetchedAtMs <= now + 60_000 &&
        rec.bundle
      ) {
        const bundle = deserializeBundle(rec.bundle);
        if (bundle) out[addr] = { bundle, fetchedAtMs: rec.fetchedAtMs };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function persistWalletSnapshot(addr, record) {
  const filePath = getSnapshotPath();
  if (!filePath) return;
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    const existing = readDiskSnapshots(filePath);
    existing[addr] = { bundle: record.bundle, fetchedAtMs: record.fetchedAtMs };

    // Keep curated wallets + most recent non-curated wallets up to MAX_DISK_WALLETS
    const entries = Object.entries(existing).sort((a, b) => {
      const aCur = CURATED_ADDRESS_SET.has(a[0]) ? 1 : 0;
      const bCur = CURATED_ADDRESS_SET.has(b[0]) ? 1 : 0;
      if (aCur !== bCur) return bCur - aCur;
      return b[1].fetchedAtMs - a[1].fetchedAtMs;
    });
    const toWrite = {};
    for (const [k, v] of entries.slice(0, MAX_DISK_WALLETS)) {
      toWrite[k] = { fetchedAtMs: v.fetchedAtMs, bundle: serializeBundle(v.bundle) };
    }

    const serialized = JSON.stringify(toWrite);
    const apiKey = (process.env.COINGECKO_API_KEY || '').trim();
    if (apiKey && serialized.includes(apiKey)) return;

    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(tempPath, serialized, { flag: 'wx', mode: 0o600 });
    renameSync(tempPath, filePath);
  } catch {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
  }
}

function hydrateWalletCacheFromDisk() {
  const filePath = getSnapshotPath();
  if (!filePath) return;
  const snapshots = readDiskSnapshots(filePath);
  const now = Date.now();
  const ceiling = getMaxStaleMs();
  for (const [addr, rec] of Object.entries(snapshots)) {
    if (now - rec.fetchedAtMs <= ceiling) {
      // Hydrate with expiresAt = 0 so SWR immediately serves cached data while triggering a live background refresh
      walletBundleCache.set(addr, {
        bundle: rec.bundle,
        fetchedAtMs: rec.fetchedAtMs,
        expiresAt: 0,
        refreshFailedAtMs: 0,
      });
    }
  }
}

hydrateWalletCacheFromDisk();

export function resetWalletCacheForTests({ bundleFetcher = null, hydrate = false } = {}) {
  walletBundleCache.clear();
  inFlightBundles.clear();
  customBundleFetcher = bundleFetcher;
  if (hydrate) hydrateWalletCacheFromDisk();
}

// Simple sliding-window IP rate limiter
const ipHits = new Map();
function checkRateLimit(ip, maxPerMin = 60) {
  const now = Date.now();
  const windowStart = now - 60_000;
  const list = (ipHits.get(ip) || []).filter((t) => t > windowStart);
  if (list.length >= maxPerMin) return false;
  list.push(now);
  if (ipHits.size > 1000) ipHits.clear();
  ipHits.set(ip, list);
  return true;
}

async function fetchLiveWalletBundle(addr, { forceRefresh = false } = {}) {
  if (customBundleFetcher) {
    return customBundleFetcher(addr, { forceRefresh });
  }

  const now = Date.now();
  // 1. Fetch Solana mainnet snapshot & live CoinGecko multi-fiat FX rates in parallel
  const [chainSnapshot, fxData] = await Promise.all([
    fetchWalletChainSnapshot(addr, { txLimit: 14 }),
    fetchFiatRates({ forceRefresh }),
  ]);

  const proofs = [...chainSnapshot.proofs, fxData.proof];

  // 2. Collect tx mints + prioritized top 90 wallet holdings (Tier 1 blue-chips guaranteed first)
  const txMints = new Set([SOL_MINT]);
  for (const tx of chainSnapshot.transactions) {
    for (const leg of tx.inflows) txMints.add(leg.mint);
    for (const leg of tx.outflows) txMints.add(leg.mint);
  }
  const prioritizedHoldings = prioritizeHoldingMints(chainSnapshot.holdings, txMints, 90);
  const mintsToPrice = [...new Set([...txMints, ...prioritizedHoldings])];
  const { tokenMap, proofs: multiProofs } = await fetchSolanaTokensMulti(mintsToPrice, { forceRefresh });
  proofs.push(...multiProofs);

  // Ensure SOL always has live USD price from /simple/price even if onchain multi omits native mint
  if (!tokenMap.has(SOL_MINT) && fxData.solPriceUsd) {
    tokenMap.set(SOL_MINT, {
      mint: SOL_MINT,
      symbol: 'SOL',
      name: 'Solana',
      decimals: 9,
      priceUsd: fxData.solPriceUsd,
      volume24hUsd: null,
      reserveUsd: null,
      imageUrl: null,
    });
  }

  // 3. Determine historical timestamp range across all parsed transactions
  const times = chainSnapshot.transactions
    .map((t) => t.blockTime)
    .filter((t) => Number.isFinite(t) && t > 0);
  const minEpoch = times.length > 0 ? Math.min(...times) : Math.floor(now / 1000) - 86_400;
  const maxEpoch = times.length > 0 ? Math.max(...times) : Math.floor(now / 1000);

  // Prioritize active swap legs + blue-chip mints so key legs never fall out of the 8-mint series cap
  const activeTxMints = prioritizeActiveTxMints(chainSnapshot.transactions, tokenMap, 8);

  const seriesResults = await Promise.all(
    activeTxMints.map((m) => fetchHistoricalPriceSeriesForMint(m, minEpoch, maxEpoch, { forceRefresh })),
  );
  const seriesByMint = new Map();
  for (const sr of seriesResults) {
    if (Array.isArray(sr.proofs) && sr.proofs.length > 0) {
      proofs.push(...sr.proofs);
    } else if (sr.proof) {
      proofs.push(sr.proof);
    }
    if ((sr.series && sr.series.length > 0) || (sr.dailySeries && sr.dailySeries.length > 0)) {
      seriesByMint.set(sr.mint, sr);
    }
  }

  return {
    chainSnapshot,
    tokenMap,
    queriedMints: new Set(mintsToPrice),
    seriesByMint,
    fxRates: fxData.fx,
    solPriceUsd: fxData.solPriceUsd,
    proofs,
    generatedAt: new Date().toISOString(),
  };
}

function setWalletCacheBounded(addr, record) {
  walletBundleCache.delete(addr);
  if (walletBundleCache.size >= MAX_WALLET_CACHE) {
    const oldest = walletBundleCache.keys().next().value;
    if (oldest) walletBundleCache.delete(oldest);
  }
  walletBundleCache.set(addr, record);
}

function startBundleRefresh(addr, existingRecord, { forceRefresh = false } = {}) {
  const pending = inFlightBundles.get(addr);
  if (pending) return pending;

  const reqPromise = Promise.resolve()
    .then(async () => {
      const bundle = await fetchLiveWalletBundle(addr, { forceRefresh });
      const fetchedAtMs = Date.now();
      const record = {
        bundle,
        fetchedAtMs,
        expiresAt: fetchedAtMs + WALLET_SOFT_TTL_MS,
        refreshFailedAtMs: 0,
      };
      if (inFlightBundles.get(addr) === reqPromise) {
        setWalletCacheBounded(addr, record);
        persistWalletSnapshot(addr, record);
      }
      return {
        ...bundle,
        fromWalletCache: false,
        staleFallback: false,
        revalidating: false,
      };
    })
    .catch((err) => {
      if (inFlightBundles.get(addr) === reqPromise && existingRecord) {
        existingRecord.refreshFailedAtMs = Date.now();
      }
      throw err;
    })
    .finally(() => {
      if (inFlightBundles.get(addr) === reqPromise) {
        inFlightBundles.delete(addr);
      }
    });

  inFlightBundles.set(addr, reqPromise);
  if (existingRecord) {
    void reqPromise.catch(() => {});
  }
  return reqPromise;
}

function buildCachedResponse(addr, record) {
  const age = Date.now() - record.fetchedAtMs;
  const refreshFailed = record.refreshFailedAtMs >= record.fetchedAtMs && record.refreshFailedAtMs > 0;
  const isStale = refreshFailed || age > Math.max(WALLET_SOFT_TTL_MS * 4, 900_000);
  return {
    ...record.bundle,
    fromWalletCache: true,
    staleFallback: isStale,
    revalidating: inFlightBundles.has(addr),
  };
}

export async function getWalletDataBundle(rawAddress, { forceRefresh = false, rpcFn } = {}) {
  const resolved = await resolveWalletIdentifier(rawAddress, rpcFn ? { rpcFn } : undefined);
  const addr = resolved.address;
  const now = Date.now();
  const ceiling = getMaxStaleMs();
  const cached = walletBundleCache.get(addr);
  const age = cached ? now - cached.fetchedAtMs : Infinity;
  const usable = Boolean(cached) && age <= ceiling;

  const attachDomain = (bundle) => {
    const proofs = resolved.proof ? [resolved.proof, ...(bundle.proofs || [])] : bundle.proofs;
    return {
      ...bundle,
      resolvedDomain: resolved.resolvedDomain,
      proofs,
    };
  };

  // Fresh cache hit (or forceRefresh within cooldown window)
  if (usable && cached.expiresAt > now && (!forceRefresh || age < MIN_FORCE_REFRESH_COOLDOWN_MS)) {
    return attachDomain(buildCachedResponse(addr, cached));
  }

  // Trigger coalesced live refresh (in-flight deduplicated per address)
  const pending = startBundleRefresh(addr, cached, { forceRefresh });

  // Stale-while-revalidate: serve immediately from usable snapshot while refreshing in background
  if (usable && !forceRefresh) {
    return attachDomain(buildCachedResponse(addr, cached));
  }

  try {
    const fresh = await pending;
    return attachDomain(fresh);
  } catch (err) {
    // Last-resort stale snapshot fallback if upstream RPC or CoinGecko fails
    if (cached && Date.now() - cached.fetchedAtMs <= ceiling) {
      return attachDomain({
        ...cached.bundle,
        fromWalletCache: true,
        staleFallback: true,
        revalidating: false,
      });
    }
    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function warmupCuratedWallets({ forceRefresh = false } = {}) {
  warmupState.status = 'warming';
  warmupState.startedAt = new Date().toISOString();
  let warmed = 0;

  for (let i = 0; i < CURATED_WALLETS.length; i += 1) {
    const w = CURATED_WALLETS[i];
    try {
      await startBundleRefresh(w.address, walletBundleCache.get(w.address) || null, { forceRefresh });
      warmed += 1;
    } catch {
      // Keep warming remaining wallets; stale disk snapshot remains available if present
    }
    if (i + 1 < CURATED_WALLETS.length) {
      await sleep(450);
    }
  }

  warmupState.warmedWallets = warmed;
  warmupState.completedAt = new Date().toISOString();
  warmupState.status =
    warmed === CURATED_WALLETS.length ? 'ready' : warmed > 0 ? 'partial' : 'degraded';
  return warmed;
}

export function createApp() {
  const app = new Hono();

  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (!c.req.path.startsWith('/api/')) {
      c.header('X-Frame-Options', 'SAMEORIGIN');
    }
  });

  app.use('/api/*', async (c, next) => {
    const ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'local';
    if (!checkRateLimit(ip, 60)) {
      return c.json({ error: 'Too many requests. Please wait a few seconds and try again.' }, 429);
    }
    await next();
  });

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      service: 'clearbasis-consumer',
      version: SERVICE_VERSION,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      supportedCurrencies: SUPPORTED_FIATS,
      accountingMethods: ['FIFO', 'AVG'],
      snsDomainResolution: true,
      warmup: warmupState,
      walletCache: {
        entries: walletBundleCache.size,
        inFlightCount: inFlightBundles.size,
        softTtlMs: WALLET_SOFT_TTL_MS,
        maxStaleMs: getMaxStaleMs(),
        diskEnabled: Boolean(getSnapshotPath()),
      },
      coingecko: getCoinGeckoHealth(),
      attribution: ATTRIBUTION,
      attributionUrl: ATTRIBUTION_URL,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/samples', (c) => {
    return c.json({
      wallets: CURATED_WALLETS,
      supportedCurrencies: SUPPORTED_FIATS,
      attribution: ATTRIBUTION,
    });
  });

  app.get('/api/wallet/:address/digest', async (c) => {
    const address = c.req.param('address');
    const currency = normalizeFiat(c.req.query('currency'));
    const method = normalizeMethod(c.req.query('method'));
    const forceRefresh = c.req.query('refresh') === '1';

    try {
      const bundle = await getWalletDataBundle(address, { forceRefresh });
      const ledger = buildConsumerLedger({
        chainSnapshot: bundle.chainSnapshot,
        tokenMap: bundle.tokenMap,
        seriesByMint: bundle.seriesByMint,
        fxRates: bundle.fxRates,
        fiatCode: currency,
        method,
        queriedMints: bundle.queriedMints,
        resolvedDomain: bundle.resolvedDomain,
      });

      return c.json({
        ...ledger,
        meta: {
          generatedAt: bundle.generatedAt,
          fromWalletCache: bundle.fromWalletCache,
          staleFallback: Boolean(bundle.staleFallback),
          revalidating: Boolean(bundle.revalidating),
          proofs: bundle.proofs,
          attribution: ATTRIBUTION,
          attributionUrl: ATTRIBUTION_URL,
        },
      });
    } catch (err) {
      const status =
        err?.status === 400
          ? 400
          : err?.status === 404
            ? 404
            : err?.status === 503
              ? 503
              : 502;
      return c.json(
        {
          error: err instanceof Error ? err.message : 'Unable to analyze wallet right now.',
        },
        status,
      );
    }
  });

  app.get('/api/wallet/:address/export.csv', async (c) => {
    const address = c.req.param('address');
    const currency = normalizeFiat(c.req.query('currency'));
    const method = normalizeMethod(c.req.query('method'));

    try {
      const bundle = await getWalletDataBundle(address);
      const ledger = buildConsumerLedger({
        chainSnapshot: bundle.chainSnapshot,
        tokenMap: bundle.tokenMap,
        seriesByMint: bundle.seriesByMint,
        fxRates: bundle.fxRates,
        fiatCode: currency,
        method,
        queriedMints: bundle.queriedMints,
        resolvedDomain: bundle.resolvedDomain,
      });
      const csv = buildTaxCsv(ledger);
      const slugBase = ledger.resolvedDomain
        ? ledger.resolvedDomain.replace(/[^a-z0-9-]/gi, '')
        : ledger.wallet.slice(0, 6);
      c.header('Content-Type', 'text/csv; charset=utf-8');
      c.header(
        'Content-Disposition',
        `attachment; filename="clearbasis-${slugBase}-${method.toLowerCase()}-${currency.toLowerCase()}.csv"`,
      );
      c.header('Cache-Control', 'no-store');
      return c.body(csv);
    } catch (err) {
      const status =
        err?.status === 400
          ? 400
          : err?.status === 404
            ? 404
            : err?.status === 503
              ? 503
              : 502;
      return c.json({ error: err instanceof Error ? err.message : 'Export failed' }, status);
    }
  });

  // Serve compiled Vite SPA
  app.use('/*', serveStatic({ root: './dist' }));
  app.get('*', serveStatic({ path: './dist/index.html' }));

  return app;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const app = createApp();
  serve({ fetch: app.fetch, port: PORT }, () => {
    console.log(`[clearbasis] v${SERVICE_VERSION} listening on http://127.0.0.1:${PORT}`);
    // Async boot warmup + background SWR refresh for curated wallets
    void warmupCuratedWallets();
    const timer = setInterval(() => {
      void warmupCuratedWallets({ forceRefresh: false });
    }, WALLET_SOFT_TTL_MS);
    timer.unref();
  });
}
