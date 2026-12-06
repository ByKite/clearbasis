import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import {
  ATTRIBUTION,
  ATTRIBUTION_URL,
  SOL_MINT,
  SUPPORTED_FIATS,
  fetchFiatRates,
  fetchHistoricalPriceSeriesForMint,
  fetchSolanaTokensMulti,
  getCoinGeckoHealth,
} from './lib/coingecko.mjs';
import {
  CURATED_WALLETS,
  fetchWalletChainSnapshot,
  isValidSolanaAddress,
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

// Cache raw chain + CoinGecko price bundles per wallet for 3 minutes so currency/method switches are instant
const walletBundleCache = new Map();
const MAX_WALLET_CACHE = 40;
const WALLET_CACHE_TTL_MS = 180_000;

// Simple sliding-window IP rate limiter
const ipHits = new Map();
function checkRateLimit(ip, maxPerMin = 45) {
  const now = Date.now();
  const windowStart = now - 60_000;
  const list = (ipHits.get(ip) || []).filter((t) => t > windowStart);
  if (list.length >= maxPerMin) return false;
  list.push(now);
  if (ipHits.size > 1000) ipHits.clear();
  ipHits.set(ip, list);
  return true;
}

export async function getWalletDataBundle(address, { forceRefresh = false } = {}) {
  const addr = address.trim();
  if (!isValidSolanaAddress(addr)) {
    const err = new Error('Please enter a valid Solana wallet address (32–44 Base58 characters).');
    err.status = 400;
    throw err;
  }

  const now = Date.now();
  const cached = walletBundleCache.get(addr);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return {
      ...cached.bundle,
      fromWalletCache: true,
    };
  }

  // 1. Fetch Solana mainnet snapshot & live CoinGecko multi-fiat FX rates in parallel
  const [chainSnapshot, fxData] = await Promise.all([
    fetchWalletChainSnapshot(addr, { txLimit: 14 }),
    fetchFiatRates(),
  ]);

  const proofs = [...chainSnapshot.proofs, fxData.proof];

  // 2. Collect every unique mint across holdings + recent transactions (prioritize tx mints + top 90 holdings)
  const txMints = new Set([SOL_MINT]);
  for (const tx of chainSnapshot.transactions) {
    for (const leg of tx.inflows) txMints.add(leg.mint);
    for (const leg of tx.outflows) txMints.add(leg.mint);
  }
  const allHoldingMints = chainSnapshot.holdings.map((h) => h.mint);
  // Fetch CoinGecko token metadata for all tx mints + up to 90 wallet holdings (3 batch calls max)
  const mintsToPrice = [...new Set([...txMints, ...allHoldingMints.slice(0, 90)])];
  const { tokenMap, proofs: multiProofs } = await fetchSolanaTokensMulti(mintsToPrice);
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
  const times = chainSnapshot.transactions.map((t) => t.blockTime).filter((t) => Number.isFinite(t) && t > 0);
  const minEpoch = times.length > 0 ? Math.min(...times) : Math.floor(now / 1000) - 86_400;
  const maxEpoch = times.length > 0 ? Math.max(...times) : Math.floor(now / 1000);

  // Fetch exact CoinGecko historical price series for up to 8 distinct priced mints active in transactions
  const activeTxMints = [...txMints]
    .filter((m) => m === SOL_MINT || tokenMap.has(m))
    .slice(0, 8);

  const seriesResults = await Promise.all(
    activeTxMints.map((m) => fetchHistoricalPriceSeriesForMint(m, minEpoch, maxEpoch)),
  );
  const seriesByMint = new Map();
  for (const sr of seriesResults) {
    if (sr.proof) proofs.push(sr.proof);
    if (sr.series && sr.series.length > 0) {
      seriesByMint.set(sr.mint, sr);
    }
  }

  const bundle = {
    chainSnapshot,
    tokenMap,
    queriedMints: new Set(mintsToPrice),
    seriesByMint,
    fxRates: fxData.fx,
    solPriceUsd: fxData.solPriceUsd,
    proofs,
    generatedAt: new Date().toISOString(),
  };

  if (walletBundleCache.size >= MAX_WALLET_CACHE) {
    const oldest = walletBundleCache.keys().next().value;
    if (oldest) walletBundleCache.delete(oldest);
  }
  walletBundleCache.set(addr, { bundle, expiresAt: now + WALLET_CACHE_TTL_MS });

  return { ...bundle, fromWalletCache: false };
}

export function createApp() {
  const app = new Hono();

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
      version: '1.0.0',
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      supportedCurrencies: SUPPORTED_FIATS,
      accountingMethods: ['FIFO', 'AVG'],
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
      });

      return c.json({
        ...ledger,
        meta: {
          generatedAt: bundle.generatedAt,
          fromWalletCache: bundle.fromWalletCache,
          proofs: bundle.proofs,
          attribution: ATTRIBUTION,
          attributionUrl: ATTRIBUTION_URL,
        },
      });
    } catch (err) {
      const status = err?.status === 400 ? 400 : err?.status === 503 ? 503 : 502;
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
      });
      const csv = buildTaxCsv(ledger);
      const short = address.slice(0, 6);
      c.header('Content-Type', 'text/csv; charset=utf-8');
      c.header(
        'Content-Disposition',
        `attachment; filename="clearbasis-${short}-${method.toLowerCase()}-${currency.toLowerCase()}.csv"`,
      );
      return c.body(csv);
    } catch (err) {
      const status = err?.status === 400 ? 400 : err?.status === 503 ? 503 : 502;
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
    console.log(`[clearbasis] listening on http://127.0.0.1:${PORT}`);
  });
}
