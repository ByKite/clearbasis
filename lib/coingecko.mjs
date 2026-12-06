// Server-side CoinGecko Analyst/Pro API client for ClearBasis.
// Keeps COINGECKO_API_KEY strictly on the server, fetches multi-fiat FX rates,
// batch Solana SPL metadata/prices, and exact historical timestamp price series.

export const ATTRIBUTION = 'Data by CoinGecko API';
export const ATTRIBUTION_URL = 'https://www.coingecko.com/en/api';

export const SUPPORTED_FIATS = ['USD', 'EUR', 'GBP', 'JPY', 'SGD'];
export const FIAT_SYMBOLS = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  SGD: 'S$',
};

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

// Verified Solana mainnet mint -> CoinGecko coin ID mapping for exact /market_chart/range historical pricing
export const MINT_TO_CG_ID = {
  [SOL_MINT]: { id: 'solana', symbol: 'SOL', name: 'Solana', decimals: 9 },
  [USDC_MINT]: { id: 'usd-coin', symbol: 'USDC', name: 'USD Coin', decimals: 6 },
  [USDT_MINT]: { id: 'tether', symbol: 'USDT', name: 'Tether', decimals: 6 },
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: { id: 'jupiter-exchange-solana', symbol: 'JUP', name: 'Jupiter', decimals: 6 },
  jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL: { id: 'jito-governance-token', symbol: 'JTO', name: 'Jito', decimals: 9 },
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: { id: 'bonk', symbol: 'BONK', name: 'Bonk', decimals: 5 },
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: { id: 'dogwifcoin', symbol: 'WIF', name: 'dogwifhat', decimals: 6 },
  '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R': { id: 'raydium', symbol: 'RAY', name: 'Raydium', decimals: 6 },
  HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3: { id: 'pyth-network', symbol: 'PYTH', name: 'Pyth Network', decimals: 6 },
  rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof: { id: 'render-token', symbol: 'RENDER', name: 'Render', decimals: 8 },
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs': { id: 'ethereum', symbol: 'WETH', name: 'Wrapped Ether (Portal)', decimals: 8 },
  cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij: { id: 'coinbase-wrapped-btc', symbol: 'cbBTC', name: 'Coinbase Wrapped BTC', decimals: 8 },
  '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh': { id: 'wrapped-bitcoin', symbol: 'WBTC', name: 'Wrapped BTC (Portal)', decimals: 8 },
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: { id: 'msol', symbol: 'mSOL', name: 'Marinade Staked SOL', decimals: 9 },
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: { id: 'jito-staked-sol', symbol: 'JitoSOL', name: 'Jito Staked SOL', decimals: 9 },
  bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1: { id: 'blazestake-staked-sol', symbol: 'bSOL', name: 'BlazeStake Staked SOL', decimals: 9 },
  '6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN': { id: 'official-trump', symbol: 'TRUMP', name: 'Official Trump', decimals: 6 },
  '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump': { id: 'fartcoin', symbol: 'FARTCOIN', name: 'Fartcoin', decimals: 6 },
  SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3: { id: 'solana-mobile-seeker', symbol: 'SKR', name: 'Seeker', decimals: 6 },
  '27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4': { id: 'jupiter-perpetuals-liquidity-provider-token', symbol: 'JLP', name: 'Jupiter Perps LP', decimals: 6 },
  '5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm': { id: 'socean-staked-sol', symbol: 'INF', name: 'Sanctum Infinity', decimals: 9 },
};

const cache = new Map();
const MAX_CACHE_ENTRIES = 600;
const stats = {
  liveCalls: 0,
  cacheHits: 0,
  errors: 0,
  lastCallAt: null,
};

function getConfig() {
  const apiKey = (process.env.COINGECKO_API_KEY || '').trim();
  const isPro = Boolean(apiKey) && process.env.COINGECKO_TIER !== 'demo';
  const baseUrl = isPro
    ? 'https://pro-api.coingecko.com/api/v3'
    : 'https://api.coingecko.com/api/v3';
  const headers = { Accept: 'application/json' };
  if (apiKey) {
    headers[isPro ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = apiKey;
  }
  return { apiKey, isPro, baseUrl, headers };
}

export function getCoinGeckoHealth() {
  const cfg = getConfig();
  return {
    configured: Boolean(cfg.apiKey),
    tier: cfg.isPro ? 'pro' : 'demo',
    cacheEntries: cache.size,
    ...stats,
  };
}

export function toNum(v, fallback = null) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export async function cgFetch(endpoint, { ttlMs = 60_000, timeoutMs = 12_000 } = {}) {
  const now = Date.now();
  const cached = cache.get(endpoint);
  if (cached && cached.expiresAt > now) {
    stats.cacheHits += 1;
    return {
      data: cached.data,
      proof: {
        provider: 'CoinGecko API',
        endpoint,
        status: 200,
        latencyMs: 0,
        cached: true,
        fetchedAt: cached.fetchedAt,
      },
    };
  }

  const cfg = getConfig();
  const started = Date.now();
  try {
    const res = await fetch(`${cfg.baseUrl}${endpoint}`, {
      headers: cfg.headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - started;
    stats.liveCalls += 1;
    stats.lastCallAt = new Date().toISOString();

    if (!res.ok) {
      stats.errors += 1;
      if (cached) {
        return {
          data: cached.data,
          proof: {
            provider: 'CoinGecko API',
            endpoint,
            status: res.status,
            latencyMs,
            cached: true,
            staleFallback: true,
            fetchedAt: cached.fetchedAt,
          },
        };
      }
      throw new Error(`CoinGecko HTTP ${res.status} on ${endpoint.split('?')[0]}`);
    }

    const data = await res.json();
    const fetchedAt = new Date().toISOString();
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    cache.set(endpoint, { data, expiresAt: now + ttlMs, fetchedAt });
    return {
      data,
      proof: {
        provider: 'CoinGecko API',
        endpoint,
        status: res.status,
        latencyMs,
        cached: false,
        fetchedAt,
      },
    };
  } catch (err) {
    stats.errors += 1;
    if (cached) {
      return {
        data: cached.data,
        proof: {
          provider: 'CoinGecko API',
          endpoint,
          status: 503,
          latencyMs: Date.now() - started,
          cached: true,
          staleFallback: true,
          fetchedAt: cached.fetchedAt,
        },
      };
    }
    throw err;
  }
}

export async function fetchFiatRates() {
  const endpoint = '/simple/price?ids=usd-coin,solana&vs_currencies=usd,eur,gbp,jpy,sgd&include_24hr_change=true';
  const { data, proof } = await cgFetch(endpoint, { ttlMs: 120_000 });
  const usdc = data?.['usd-coin'] || {};
  const sol = data?.solana || {};

  // Derive exact live USD->fiat multipliers directly from CoinGecko's live USDC/SOL multi-fiat quotes
  const fx = { USD: 1 };
  const usdcUsd = toNum(usdc.usd, 1) || 1;
  const solUsd = toNum(sol.usd, 0);
  for (const code of ['EUR', 'GBP', 'JPY', 'SGD']) {
    const low = code.toLowerCase();
    const viaUsdc = toNum(usdc[low]);
    const viaSol = solUsd > 0 && toNum(sol[low]) ? toNum(sol[low]) / solUsd : null;
    fx[code] = viaUsdc && usdcUsd > 0 ? viaUsdc / usdcUsd : viaSol ?? null;
  }

  return {
    fx,
    solPriceUsd: solUsd || null,
    solChange24hPct: toNum(sol.usd_24h_change),
    proof,
  };
}

export async function fetchSolanaTokensMulti(mints) {
  const unique = [...new Set(mints.filter(Boolean))];
  const map = new Map();
  const proofs = [];

  for (let i = 0; i < unique.length; i += 30) {
    const chunk = unique.slice(i, i + 30);
    const endpoint = `/onchain/networks/solana/tokens/multi/${chunk.join(',')}`;
    try {
      const { data, proof } = await cgFetch(endpoint, { ttlMs: 90_000 });
      proofs.push(proof);
      for (const item of data?.data || []) {
        const attr = item?.attributes || {};
        const addr = attr.address || String(item?.id || '').replace(/^solana_/, '');
        if (!addr) continue;
        map.set(addr, {
          mint: addr,
          symbol: attr.symbol || MINT_TO_CG_ID[addr]?.symbol || addr.slice(0, 6),
          name: attr.name || MINT_TO_CG_ID[addr]?.name || 'Unknown Token',
          decimals: toNum(attr.decimals, MINT_TO_CG_ID[addr]?.decimals ?? null),
          priceUsd: toNum(attr.price_usd, null),
          volume24hUsd: toNum(attr.volume_usd?.h24, null),
          reserveUsd: toNum(attr.total_reserve_in_usd, null),
          imageUrl: attr.image_url && attr.image_url !== 'missing.png' ? attr.image_url : null,
        });
      }
    } catch (err) {
      proofs.push({
        provider: 'CoinGecko API',
        endpoint: `/onchain/networks/solana/tokens/multi/[${chunk.length} mints]`,
        status: 503,
        latencyMs: 0,
        cached: false,
        error: err instanceof Error ? err.message : 'fetch failed',
        fetchedAt: new Date().toISOString(),
      });
    }
  }

  return { tokenMap: map, proofs };
}

export function findNearestSeriesPrice(series, targetEpochSec, maxDeltaSec = 48 * 3600) {
  if (!Array.isArray(series) || series.length === 0 || !Number.isFinite(targetEpochSec)) {
    return null;
  }
  let best = null;
  let bestDiff = Infinity;
  for (const pt of series) {
    const tsSec = pt[0] > 1e12 ? Math.floor(pt[0] / 1000) : Math.floor(pt[0]);
    const price = toNum(pt[1], null);
    if (price === null || price <= 0) continue;
    const diff = Math.abs(tsSec - targetEpochSec);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = {
        priceUsd: price,
        matchedTimestampSec: tsSec,
        deltaMinutes: Math.round((diff / 60) * 10) / 10,
      };
    }
  }
  if (!best || bestDiff > maxDeltaSec) return null;
  return best;
}

export async function fetchHistoricalPriceSeriesForMint(mint, minEpochSec, maxEpochSec) {
  const fromSec = Math.max(1577836800, Math.floor(minEpochSec) - 6 * 3600);
  const toSec = Math.min(Math.floor(Date.now() / 1000), Math.floor(maxEpochSec) + 6 * 3600);
  const mapped = MINT_TO_CG_ID[mint];

  if (mapped?.id) {
    const endpoint = `/coins/${mapped.id}/market_chart/range?vs_currency=usd&from=${fromSec}&to=${toSec}`;
    try {
      const { data, proof } = await cgFetch(endpoint, { ttlMs: 300_000 });
      const prices = Array.isArray(data?.prices) ? data.prices : [];
      if (prices.length > 0) {
        return {
          mint,
          series: prices,
          source: `CoinGecko /coins/${mapped.id}/market_chart/range`,
          proof,
        };
      }
    } catch {
      // Fall through to onchain pool OHLCV if coin chart fails
    }
  }

  // Fallback for arbitrary Solana long-tail tokens: top pool OHLCV with explicit base/quote side
  try {
    const poolsEp = `/onchain/networks/solana/tokens/${mint}/pools?page=1`;
    const { data: poolsData, proof: poolsProof } = await cgFetch(poolsEp, { ttlMs: 180_000 });
    const topPool = (poolsData?.data || [])
      .filter((p) => toNum(p?.attributes?.reserve_in_usd, 0) > 1_000)
      .sort((a, b) => toNum(b?.attributes?.reserve_in_usd, 0) - toNum(a?.attributes?.reserve_in_usd, 0))[0];

    if (!topPool) {
      return { mint, series: [], source: null, proof: poolsProof };
    }

    const poolAddr = topPool.attributes?.address;
    const baseId = topPool.relationships?.base_token?.data?.id || '';
    const tokenSide = baseId === `solana_${mint}` ? 'base' : 'quote';
    const ohlcvEp = `/onchain/networks/solana/pools/${poolAddr}/ohlcv/hour?aggregate=1&limit=168&before_timestamp=${toSec}&token=${tokenSide}`;
    const { data: ohlcvData, proof: ohlcvProof } = await cgFetch(ohlcvEp, { ttlMs: 300_000 });
    const rawList = ohlcvData?.data?.attributes?.ohlcv_list || [];
    // OHLCV format: [timestampSec, open, high, low, close, volume]
    const series = rawList.map((row) => [Number(row[0]) * 1000, Number(row[4])]).filter((r) => Number.isFinite(r[1]) && r[1] > 0);
    return {
      mint,
      series,
      source: `CoinGecko Onchain Pool OHLCV (${tokenSide})`,
      proof: ohlcvProof,
    };
  } catch {
    return { mint, series: [], source: null, proof: null };
  }
}

export function isSuspiciousTokenLabel(symbol = '', name = '') {
  const combined = `${symbol} ${name}`.trim();
  if (!combined) return false;
  if (/https?:\/\/|\.(com|io|xyz|org|net|app|gg|me|pro|site|claim|airdrop)\b/i.test(combined)) {
    return true;
  }
  if (/\b(claim|voucher|airdrop|reward|bonus|visit|free)\b/i.test(combined)) {
    return true;
  }
  // Mixed script homoglyph check (e.g. Cyrillic/Armenian mixed with Latin)
  const hasLatin = /[A-Za-z]/.test(combined);
  const hasConfusable = /[\u0400-\u04FF\u0530-\u058F\u13A0-\u13FF\u0370-\u03FF]/.test(combined);
  return hasLatin && hasConfusable;
}
