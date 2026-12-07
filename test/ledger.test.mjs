import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SOL_MINT,
  USDC_MINT,
  fetchHistoricalPriceSeriesForMint,
  findNearestSeriesPrice,
  isSuspiciousTokenLabel,
  matchHistoricalPrice,
  resetCoinGeckoCacheForTests,
} from '../lib/coingecko.mjs';
import {
  CURATED_WALLETS,
  SNS_NAME_PROGRAM_ID,
  clearSnsCacheForTests,
  deriveSnsDomainKey,
  extractWalletAccountKeyStrings,
  isValidSolDomain,
  isValidSolanaAddress,
  parseWalletTransaction,
  resolveSolDomain,
} from '../lib/solana.mjs';
import {
  buildConsumerLedger,
  buildTaxCsv,
  classifyHoldings,
  reconcileRealizedFiat,
} from '../lib/ledger.mjs';
import {
  SERVICE_VERSION,
  createApp,
  getWalletDataBundle,
  prioritizeActiveTxMints,
  prioritizeHoldingMints,
  resetWalletCacheForTests,
} from '../server.mjs';

const DEMO_WALLET = '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY';
const JUP_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const BONK_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const ORCA_MINT = 'orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE';
const CLOUD_MINT = 'CLoUDKc4Ane7HeQcPpE3YHnznRxhMimJ4MyaUqyHFzAu';

test('1. Solana address validator, .sol domain validator & spam label detector behave accurately', () => {
  assert.equal(isValidSolanaAddress(DEMO_WALLET), true);
  assert.equal(isValidSolanaAddress('not-a-wallet'), false);
  assert.equal(isValidSolanaAddress('0x1234567890abcdef1234567890abcdef12345678'), false);

  assert.equal(isValidSolDomain('toly.sol'), true);
  assert.equal(isValidSolDomain('bonfida.sol'), true);
  assert.equal(isValidSolDomain('my-wallet-2.sol'), true);
  assert.equal(isValidSolDomain('.sol'), false);
  assert.equal(isValidSolDomain('bad..sol'), false);
  assert.equal(isValidSolDomain('-leading.sol'), false);
  assert.equal(isValidSolDomain('has space.sol'), false);

  assert.equal(isSuspiciousTokenLabel('CLAIM', 'Visit free-sol.xyz to claim reward'), true);
  assert.equal(isSuspiciousTokenLabel('USDС', 'Fake USDС'), true); // Cyrillic С mixed with Latin
  assert.equal(isSuspiciousTokenLabel('USDC', 'USD Coin'), false);
  assert.equal(isSuspiciousTokenLabel('SOL', 'Solana'), false);
});

test('2. parseWalletTransaction extracts SWAP deltas and separates fee payer network fee', () => {
  const rawTx = {
    slot: 300_000_000,
    blockTime: 1_765_000_000,
    transaction: {
      signatures: ['5MockSwapSig1111111111111111111111111111111111'],
      message: {
        accountKeys: [
          { pubkey: DEMO_WALLET, signer: true },
          { pubkey: '11111111111111111111111111111111' },
        ],
      },
    },
    meta: {
      err: null,
      fee: 5_000,
      preBalances: [5_000_000_000, 0],
      postBalances: [3_999_995_000, 1_000_000_000],
      preTokenBalances: [
        { owner: DEMO_WALLET, mint: USDC_MINT, uiTokenAmount: { uiAmountString: '10.0', decimals: 6 } },
      ],
      postTokenBalances: [
        { owner: DEMO_WALLET, mint: USDC_MINT, uiTokenAmount: { uiAmountString: '150.0', decimals: 6 } },
      ],
    },
  };

  const parsed = parseWalletTransaction(rawTx, DEMO_WALLET);
  assert.equal(parsed.kind, 'SWAP');
  assert.equal(parsed.feeSol, 0.000005);
  assert.equal(parsed.outflows.length, 1);
  assert.equal(parsed.outflows[0].mint, SOL_MINT);
  assert.ok(Math.abs(parsed.outflows[0].amount - 1.0) < 1e-9);
  assert.equal(parsed.inflows.length, 1);
  assert.equal(parsed.inflows[0].mint, USDC_MINT);
  assert.equal(parsed.inflows[0].amount, 140);
});

test('3. FIFO vs Average Cost on SWAP lots, opening pre-window balances, and non-taxable SEND/RECEIVE transfers', () => {
  const chainSnapshot = {
    address: DEMO_WALLET,
    solBalance: 2,
    holdings: [
      { mint: SOL_MINT, amount: 2, decimals: 9, program: 'native' },
      { mint: USDC_MINT, amount: 100, decimals: 6, program: 'SPL' },
      { mint: 'SpamMint11111111111111111111111111111111111', amount: 999999, decimals: 6, program: 'SPL' },
    ],
    transactions: [
      { signature: 'tx1', blockTime: 1_765_001_000, timestampIso: '2026-12-01T00:00:00Z', failed: false, feeSol: 0, kind: 'SWAP', outflows: [{ mint: USDC_MINT, amount: 200 }], inflows: [{ mint: SOL_MINT, amount: 2 }] },
      { signature: 'tx2', blockTime: 1_765_002_000, timestampIso: '2026-12-02T00:00:00Z', failed: false, feeSol: 0, kind: 'SWAP', outflows: [{ mint: USDC_MINT, amount: 280 }], inflows: [{ mint: SOL_MINT, amount: 2 }] },
      { signature: 'tx3', blockTime: 1_765_003_000, timestampIso: '2026-12-03T00:00:00Z', failed: false, feeSol: 0, kind: 'SWAP', outflows: [{ mint: SOL_MINT, amount: 2 }], inflows: [{ mint: USDC_MINT, amount: 320 }] },
    ],
    txScannedCount: 3,
    txParsedCount: 3,
    txSkippedCount: 0,
    rpcDegradedNotes: [],
  };

  const tokenMap = new Map([
    [SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 160 }],
    [USDC_MINT, { mint: USDC_MINT, symbol: 'USDC', name: 'USD Coin', priceUsd: 1 }],
    ['SpamMint11111111111111111111111111111111111', { mint: 'SpamMint11111111111111111111111111111111111', symbol: 'CLAIM', name: 'Free airdrop.xyz', priceUsd: 5 }],
  ]);

  const seriesByMint = new Map([
    [
      SOL_MINT,
      {
        mint: SOL_MINT,
        source: 'CoinGecko /coins/solana/market_chart/range',
        series: [
          [1_765_001_000 * 1000, 100],
          [1_765_002_000 * 1000, 140],
          [1_765_003_000 * 1000, 160],
        ],
      },
    ],
    [
      USDC_MINT,
      {
        mint: USDC_MINT,
        source: 'CoinGecko /coins/usd-coin/market_chart/range',
        series: [
          [1_765_001_000 * 1000, 1],
          [1_765_002_000 * 1000, 1],
          [1_765_003_000 * 1000, 1],
        ],
      },
    ],
  ]);

  const fifo = buildConsumerLedger({
    chainSnapshot,
    tokenMap,
    seriesByMint,
    fxRates: { USD: 1, EUR: 0.92 },
    fiatCode: 'USD',
    method: 'FIFO',
  });
  const avg = buildConsumerLedger({
    chainSnapshot,
    tokenMap,
    seriesByMint,
    fxRates: { USD: 1, EUR: 0.92 },
    fiatCode: 'USD',
    method: 'AVG',
  });

  assert.equal(fifo.summary.realizedGainLossFiat, 120);
  assert.equal(avg.summary.realizedGainLossFiat, 80);
  assert.equal(fifo.summary.hiddenSpamCount, 1);
  assert.equal(fifo.entries[0].matchedProceedsFiat, 320);
  assert.ok(fifo.entries[0].plainSummary.includes('realized gain'));

  const withOpening = buildConsumerLedger({
    chainSnapshot: {
      ...chainSnapshot,
      holdings: [{ mint: SOL_MINT, amount: 3, decimals: 9, program: 'native' }],
    },
    tokenMap,
    seriesByMint,
    fxRates: { USD: 1 },
    fiatCode: 'USD',
    method: 'FIFO',
  });
  assert.equal(withOpening.entries[0].basisStatus, 'PARTIAL_WINDOW');
  assert.equal(withOpening.entries[0].proceedsFiat, 320);
  assert.equal(withOpening.entries[0].matchedProceedsFiat, 160);
  assert.equal(withOpening.entries[0].costBasisFiat, 100);
  assert.equal(withOpening.entries[0].realizedGainLossFiat, 60);

  const transferOnly = buildConsumerLedger({
    chainSnapshot: {
      ...chainSnapshot,
      holdings: [{ mint: SOL_MINT, amount: 1, decimals: 9, program: 'native' }],
      transactions: [
        { signature: 'tr1', blockTime: 1_765_001_000, timestampIso: '2026-12-01T00:00:00Z', failed: false, feeSol: 0, kind: 'RECEIVE', inflows: [{ mint: SOL_MINT, amount: 2 }], outflows: [] },
        { signature: 'tr2', blockTime: 1_765_003_000, timestampIso: '2026-12-03T00:00:00Z', failed: false, feeSol: 0, kind: 'SEND', inflows: [], outflows: [{ mint: SOL_MINT, amount: 1 }] },
      ],
    },
    tokenMap,
    seriesByMint,
    fxRates: { USD: 1 },
    fiatCode: 'USD',
    method: 'FIFO',
  });
  assert.equal(transferOnly.entries[0].basisStatus, 'TRANSFER_OUT');
  assert.equal(transferOnly.entries[0].realizedGainLossFiat, null);
  assert.equal(transferOnly.entries[1].basisStatus, 'TRANSFER_IN');
  assert.equal(transferOnly.summary.realizedGainLossFiat, 0);
});

test('4. Unpriced long-tail token stays strictly UNPRICED and excluded; priced long-tail token refines via counter-leg', () => {
  const LONG_MINT = 'LongTailMint11111111111111111111111111111111';
  const baseSnapshot = {
    address: DEMO_WALLET,
    solBalance: 2,
    holdings: [{ mint: SOL_MINT, amount: 0.5, decimals: 9, program: 'native' }],
    transactions: [
      {
        signature: 'txBuy',
        blockTime: 1_765_001_000,
        timestampIso: '2026-12-01T00:00:00Z',
        failed: false,
        feeSol: 0,
        kind: 'SWAP',
        outflows: [{ mint: SOL_MINT, amount: 1 }],
        inflows: [{ mint: LONG_MINT, amount: 1000 }],
      },
      {
        signature: 'txSell',
        blockTime: 1_765_001_045,
        timestampIso: '2026-12-01T00:00:45Z',
        failed: false,
        feeSol: 0,
        kind: 'SWAP',
        outflows: [{ mint: LONG_MINT, amount: 1000 }],
        inflows: [{ mint: SOL_MINT, amount: 1.5 }],
      },
    ],
    txScannedCount: 2,
    txParsedCount: 2,
    txSkippedCount: 0,
    rpcDegradedNotes: [],
  };

  const unpricedLedger = buildConsumerLedger({
    chainSnapshot: baseSnapshot,
    tokenMap: new Map([[SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 60 }]]),
    seriesByMint: new Map([
      [SOL_MINT, { mint: SOL_MINT, source: 'CoinGecko /coins/solana/market_chart/range', series: [[1_765_001_000 * 1000, 60]] }],
    ]),
    fxRates: { USD: 1 },
    fiatCode: 'USD',
    method: 'FIFO',
  });
  assert.equal(unpricedLedger.entries[0].basisStatus, 'UNPRICED');
  assert.equal(unpricedLedger.entries[0].realizedGainLossFiat, null);
  assert.equal(unpricedLedger.entries[0].outflows[0].pricingStatus, 'UNPRICED');
  assert.equal(unpricedLedger.summary.realizedGainLossFiat, 0);

  const pricedLedger = buildConsumerLedger({
    chainSnapshot: baseSnapshot,
    tokenMap: new Map([
      [SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 60 }],
      [LONG_MINT, { mint: LONG_MINT, symbol: 'MEME', name: 'Meme Token', priceUsd: 0.05 }],
    ]),
    seriesByMint: new Map([
      [SOL_MINT, { mint: SOL_MINT, source: 'CoinGecko /coins/solana/market_chart/range', series: [[1_765_001_000 * 1000, 60]] }],
      [LONG_MINT, { mint: LONG_MINT, source: 'CoinGecko Onchain Pool OHLCV (base)', series: [[1_765_001_000 * 1000, 0.05]] }],
    ]),
    fxRates: { USD: 1 },
    fiatCode: 'USD',
    method: 'FIFO',
  });
  assert.equal(pricedLedger.summary.realizedGainLossFiat, 30);
  assert.equal(pricedLedger.entries[0].realizedGainLossFiat, 30);
  assert.equal(pricedLedger.entries[0].basisNote, 'FIFO realized +$30.00');
});

test('5. Missing non-USD FX rate fails explicitly and unqueried holdings are separated from spam', () => {
  const emptySnap = {
    address: DEMO_WALLET,
    solBalance: 1,
    holdings: [
      { mint: SOL_MINT, amount: 1, decimals: 9, program: 'native' },
      { mint: 'UnqueriedMint111111111111111111111111111111', amount: 500, decimals: 6, program: 'SPL' },
    ],
    transactions: [],
    txScannedCount: 0,
    txParsedCount: 0,
    txSkippedCount: 0,
    rpcDegradedNotes: [],
  };

  assert.throws(
    () =>
      buildConsumerLedger({
        chainSnapshot: emptySnap,
        tokenMap: new Map([[SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 60 }]]),
        seriesByMint: new Map(),
        fxRates: { USD: 1, JPY: null },
        fiatCode: 'JPY',
        method: 'FIFO',
      }),
    /FX rate for JPY is currently unavailable/,
  );

  const res = classifyHoldings(
    emptySnap.holdings,
    new Map([[SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 60 }]]),
    1,
    'USD',
    { queriedMints: new Set([SOL_MINT]) },
  );
  assert.equal(res.verifiedHoldings.length, 1);
  assert.equal(res.hiddenSpamOrDust.length, 0);
  assert.equal(res.unqueriedHoldings.length, 1);
});

test('6. CSV export neutralizes string formulas, preserves numeric losses, multi-leg assets, and Data Integrity column', () => {
  const csv = buildTaxCsv({
    currency: 'USD',
    accountingMethod: 'FIFO',
    summary: { txScannedCount: 2, txParsedCount: 2, txSkippedCount: 0, unqueriedHoldingsCount: 0 },
    rpcDegradedNotes: [],
    entries: [
      {
        timestampIso: '2026-12-05T12:00:00Z',
        kind: 'SWAP',
        venueLabel: 'Jupiter',
        plainTitle: '=CMD("calc")',
        inflows: [
          { symbol: '+HYPERLINK', amount: 10, priceSource: 'CoinGecko A' },
          { symbol: 'USDC', amount: 25, priceSource: 'CoinGecko B' },
        ],
        outflows: [{ symbol: 'SOL', amount: 0.5, priceSource: 'CoinGecko C' }],
        valueThenFiat: 35,
        proceedsFiat: 35,
        matchedProceedsFiat: 20,
        costBasisFiat: 25,
        realizedGainLossFiat: -5,
        feeFiat: 0.001,
        basisStatus: 'PARTIAL_WINDOW',
        signature: 'sig123',
      },
    ],
  });
  assert.ok(csv.includes('Matched Proceeds (USD)'));
  assert.ok(csv.includes('Venue,Data Integrity'));
  assert.ok(csv.includes(`'=CMD(""calc"")`), 'Must quote and prefix = formula on text');
  assert.ok(csv.includes(`'+HYPERLINK; USDC`), 'Must preserve all multi-leg inflows');
  assert.ok(csv.includes('35,20,25,-5,'), 'Finite negative realized loss stays numeric and reconciles');
  assert.ok(csv.includes(',Jupiter,'));
});

test('7. findNearestSeriesPrice and matchHistoricalPrice reject stale prices outside maxDeltaSec', () => {
  const s = [[1_765_000_000 * 1000, 60]];
  assert.equal(findNearestSeriesPrice(s, 1_765_000_600).priceUsd, 60);
  assert.equal(findNearestSeriesPrice(s, 1_765_000_600).deltaMinutes, 10);
  assert.equal(findNearestSeriesPrice(s, 1_765_500_000, 3600), null);
  assert.equal(matchHistoricalPrice({ series: s, source: 'hourly' }, 1_765_500_000), null);
});

test('8. Blue-chip holding prioritization keeps USDC/JUP/BONK/ORCA inside top 90 and out of unqueriedHoldings', () => {
  const holdings = [{ mint: SOL_MINT, amount: 10, decimals: 9, program: 'native' }];
  for (let i = 0; i < 120; i += 1) {
    holdings.push({
      mint: `DustMint${String(i).padStart(3, '0')}1111111111111111111111111111111`,
      amount: 1000 + i,
      decimals: 6,
      program: 'SPL',
    });
  }
  const activeTxMint = 'ActiveTxMint11111111111111111111111111111111';
  // Put major blue-chips & active tx mint AFTER index 120 (would be dropped by naive slice(0, 90))
  holdings.push(
    { mint: activeTxMint, amount: 5, decimals: 6, program: 'SPL' },
    { mint: USDC_MINT, amount: 561.4, decimals: 6, program: 'SPL' },
    { mint: JUP_MINT, amount: 120, decimals: 6, program: 'SPL' },
    { mint: BONK_MINT, amount: 1_000_000, decimals: 5, program: 'SPL' },
    { mint: ORCA_MINT, amount: 15, decimals: 6, program: 'SPL' },
  );

  const selected = prioritizeHoldingMints(holdings, new Set([activeTxMint]), 90);
  assert.equal(selected.length, 90);
  assert.ok(selected.includes(SOL_MINT));
  assert.ok(selected.includes(USDC_MINT), 'USDC must be prioritized in Tier 1');
  assert.ok(selected.includes(JUP_MINT), 'JUP must be prioritized in Tier 1');
  assert.ok(selected.includes(BONK_MINT), 'BONK must be prioritized in Tier 1');
  assert.ok(selected.includes(ORCA_MINT), 'ORCA must be prioritized in Tier 1');
  assert.ok(selected.includes(activeTxMint), 'Active tx mint must be prioritized in Tier 2');

  const tokenMap = new Map([
    [SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 100 }],
    [USDC_MINT, { mint: USDC_MINT, symbol: 'USDC', name: 'USD Coin', priceUsd: 1 }],
    [JUP_MINT, { mint: JUP_MINT, symbol: 'JUP', name: 'Jupiter', priceUsd: 0.5 }],
  ]);
  const classified = classifyHoldings(holdings, tokenMap, 1, 'USD', { queriedMints: new Set(selected) });
  const verifiedSymbols = classified.verifiedHoldings.map((h) => h.symbol);
  assert.ok(verifiedSymbols.includes('USDC'));
  assert.ok(verifiedSymbols.includes('JUP'));
  assert.ok(!classified.unqueriedHoldings.some((h) => h.mint === USDC_MINT || h.mint === JUP_MINT));

  // Active tx mint prioritization keeps repeated SWAP legs inside slice(0, 8) ahead of one-off SEND transfers
  const tokenMapTx = new Map([[SOL_MINT, {}], [USDC_MINT, {}], [JUP_MINT, {}]]);
  const txs = [];
  for (let i = 0; i < 10; i += 1) {
    const m = `SendOnlyMint${i}111111111111111111111111111111`;
    tokenMapTx.set(m, {});
    txs.push({ kind: 'SEND', inflows: [], outflows: [{ mint: m, amount: 1 }] });
  }
  const keySwapToken = 'HotSwapMint11111111111111111111111111111111';
  tokenMapTx.set(keySwapToken, {});
  txs.push(
    { kind: 'SWAP', outflows: [{ mint: USDC_MINT, amount: 50 }], inflows: [{ mint: keySwapToken, amount: 100 }] },
    { kind: 'SWAP', outflows: [{ mint: keySwapToken, amount: 100 }], inflows: [{ mint: JUP_MINT, amount: 80 }] },
  );
  const topActive = prioritizeActiveTxMints(txs, tokenMapTx, 8);
  assert.equal(topActive[0], SOL_MINT);
  assert.ok(topActive.includes(keySwapToken), 'Frequent swap token must not fall out of slice(0, 8)');
  assert.ok(topActive.includes(USDC_MINT));
  assert.ok(topActive.includes(JUP_MINT));
});

test('9. Reconciled display & CSV identity: matchedProceedsFiat - costBasisFiat === realizedGainLossFiat across precisions', () => {
  // Case A: previously 32.54 - 27.38 = 5.17 drift
  const a = reconcileRealizedFiat(32.544, 27.376, 'USD', 1);
  assert.equal(a.matchedProceedsFiat, 32.54);
  assert.equal(a.costBasisFiat, 27.38);
  assert.equal(a.realizedGainLossFiat, 5.16);
  assert.equal(Number((a.matchedProceedsFiat - a.costBasisFiat).toFixed(2)), a.realizedGainLossFiat);

  // Case B: previously 3.21 - 3.21 = 0.001 mixed-precision mismatch
  const b = reconcileRealizedFiat(3.214, 3.213, 'USD', 1);
  assert.equal(b.matchedProceedsFiat, 3.21);
  assert.equal(b.costBasisFiat, 3.21);
  assert.equal(b.realizedGainLossFiat, 0);
  assert.equal(Number((b.matchedProceedsFiat - b.costBasisFiat).toFixed(2)), b.realizedGainLossFiat);

  // Case C: sub-cent (< 0.01) unified 4-decimal precision
  const c = reconcileRealizedFiat(0.00544, 0.00406, 'USD', 1);
  assert.equal(c.displayDigits, 4);
  assert.equal(c.matchedProceedsFiat, 0.0054);
  assert.equal(c.costBasisFiat, 0.0041);
  assert.equal(c.realizedGainLossFiat, 0.0013);
  assert.equal(Number((c.matchedProceedsFiat - c.costBasisFiat).toFixed(4)), c.realizedGainLossFiat);

  // Case D: JPY 0-decimal precision
  const d = reconcileRealizedFiat(32.544, 27.376, 'JPY', 150);
  assert.equal(d.displayDigits, 0);
  assert.equal(d.matchedProceedsFiat - d.costBasisFiat, d.realizedGainLossFiat);

  // End-to-end ledger & CSV check on fractional swap
  const ledger = buildConsumerLedger({
    chainSnapshot: {
      address: DEMO_WALLET,
      solBalance: 0,
      holdings: [{ mint: SOL_MINT, amount: 0, decimals: 9, program: 'native' }],
      transactions: [
        { signature: 'buyFrac', blockTime: 1_765_001_000, timestampIso: '2026-12-01T00:00:00Z', failed: false, feeSol: 0, kind: 'SWAP', outflows: [{ mint: USDC_MINT, amount: 27.376 }], inflows: [{ mint: SOL_MINT, amount: 1 }] },
        { signature: 'sellFrac', blockTime: 1_765_002_000, timestampIso: '2026-12-02T00:00:00Z', failed: false, feeSol: 0, kind: 'SWAP', outflows: [{ mint: SOL_MINT, amount: 1 }], inflows: [{ mint: USDC_MINT, amount: 32.544 }] },
      ],
      txScannedCount: 2,
      txParsedCount: 2,
      txSkippedCount: 0,
      rpcDegradedNotes: [],
    },
    tokenMap: new Map([
      [SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 32.544 }],
      [USDC_MINT, { mint: USDC_MINT, symbol: 'USDC', name: 'USD Coin', priceUsd: 1 }],
    ]),
    seriesByMint: new Map([
      [SOL_MINT, { mint: SOL_MINT, source: 'CG', series: [[1_765_001_000 * 1000, 27.376], [1_765_002_000 * 1000, 32.544]] }],
      [USDC_MINT, { mint: USDC_MINT, source: 'CG', series: [[1_765_001_000 * 1000, 1], [1_765_002_000 * 1000, 1]] }],
    ]),
    fxRates: { USD: 1 },
    fiatCode: 'USD',
    method: 'FIFO',
  });
  const sellRow = ledger.entries[0];
  assert.equal(sellRow.matchedProceedsFiat, 32.54);
  assert.equal(sellRow.costBasisFiat, 27.38);
  assert.equal(sellRow.realizedGainLossFiat, 5.16);
  assert.equal(sellRow.basisNote, 'FIFO realized +$5.16');
  const csv = buildTaxCsv(ledger);
  assert.ok(csv.includes('32.54,32.54,27.38,5.16,'));
});

test('10. P1-A: holdingsDegraded pauses affected SPL lot matching with HOLDINGS_UNAVAILABLE instead of fake REALIZED', () => {
  const ledger = buildConsumerLedger({
    chainSnapshot: {
      address: DEMO_WALLET,
      solBalance: 0,
      holdings: [{ mint: SOL_MINT, amount: 0, decimals: 9, program: 'native' }],
      transactions: [
        // SPL token buy + sell when SPL RPC holdings query failed
        { signature: 'buyJup', blockTime: 1_765_001_000, timestampIso: '2026-12-01T00:00:00Z', failed: false, feeSol: 0, kind: 'SWAP', outflows: [{ mint: SOL_MINT, amount: 1 }], inflows: [{ mint: JUP_MINT, amount: 100 }] },
        { signature: 'sellJup', blockTime: 1_765_002_000, timestampIso: '2026-12-02T00:00:00Z', failed: false, feeSol: 0, kind: 'SWAP', outflows: [{ mint: JUP_MINT, amount: 100 }], inflows: [{ mint: SOL_MINT, amount: 1.5 }] },
      ],
      txScannedCount: 2,
      txParsedCount: 2,
      txSkippedCount: 0,
      degradedHoldingPrograms: ['SPL'],
      rpcDegradedNotes: ['SPL holdings unavailable (RPC 429)'],
    },
    tokenMap: new Map([
      [SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 100 }],
      [JUP_MINT, { mint: JUP_MINT, symbol: 'JUP', name: 'Jupiter', priceUsd: 1.5 }],
    ]),
    seriesByMint: new Map([
      [SOL_MINT, { mint: SOL_MINT, source: 'CG', series: [[1_765_001_000 * 1000, 100], [1_765_002_000 * 1000, 100]] }],
      [JUP_MINT, { mint: JUP_MINT, source: 'CG', series: [[1_765_001_000 * 1000, 1.0], [1_765_002_000 * 1000, 1.5]] }],
    ]),
    fxRates: { USD: 1 },
    fiatCode: 'USD',
    method: 'FIFO',
  });

  const sellJupRow = ledger.entries.find((e) => e.signature === 'sellJup');
  assert.equal(sellJupRow.basisStatus, 'HOLDINGS_UNAVAILABLE');
  assert.equal(sellJupRow.realizedGainLossFiat, null);
  assert.equal(sellJupRow.costBasisFiat, null);
  assert.equal(ledger.summary.holdingsUnavailableCount, 1);
  assert.equal(ledger.summary.realizedGainLossFiat, 0);
  assert.ok(sellJupRow.plainSummary.includes('paused cost-basis matching'));
});

test('11. P1-B: all transactions skipped flags historyDegraded and emits degraded notice in CSV', () => {
  const ledger = buildConsumerLedger({
    chainSnapshot: {
      address: DEMO_WALLET,
      solBalance: 1,
      holdings: [{ mint: SOL_MINT, amount: 1, decimals: 9, program: 'native' }],
      transactions: [],
      txScannedCount: 14,
      txParsedCount: 0,
      txSkippedCount: 14,
      rpcDegradedNotes: [],
    },
    tokenMap: new Map([[SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 100 }]]),
    seriesByMint: new Map(),
    fxRates: { USD: 1 },
    fiatCode: 'USD',
    method: 'FIFO',
  });

  assert.equal(ledger.summary.historyDegraded, true);
  assert.equal(ledger.summary.isPartialWindow, true);
  assert.ok(!/No recent confirmed transactions/i.test(ledger.digestSentence));
  assert.ok(ledger.digestSentence.includes('14'));

  const csv = buildTaxCsv(ledger);
  assert.ok(csv.includes('DEGRADED_NOTICE'));
  assert.ok(csv.includes('PARTIAL_DEGRADED'));
  assert.ok(csv.includes('14/14 tx skipped'));
});

test('12. Solana v0/v1 ALT loadedAddresses parsing and friendly protocol venueLabel identification', () => {
  const altTx = {
    version: 0,
    slot: 310_000_000,
    blockTime: 1_765_010_000,
    transaction: {
      signatures: ['AltVersionedTxSig111111111111111111111111111'],
      message: {
        accountKeys: [
          { pubkey: 'FeePayer11111111111111111111111111111111111', signer: true },
        ],
        instructions: [],
      },
    },
    meta: {
      err: null,
      fee: 5_000,
      loadedAddresses: {
        writable: [DEMO_WALLET],
        readonly: ['JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'],
      },
      // Index 0 = FeePayer, Index 1 = DEMO_WALLET (from loadedAddresses.writable), Index 2 = Jupiter v6
      preBalances: [2_000_000_000, 3_000_000_000, 0],
      postBalances: [1_999_995_000, 1_500_000_000, 0],
      preTokenBalances: [],
      postTokenBalances: [
        { owner: DEMO_WALLET, mint: USDC_MINT, uiTokenAmount: { uiAmountString: '225.0', decimals: 6 } },
      ],
      innerInstructions: [
        {
          index: 0,
          instructions: [{ programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc' }],
        },
      ],
    },
  };

  const keys = extractWalletAccountKeyStrings(altTx);
  assert.equal(keys.length, 3);
  assert.equal(keys[1], DEMO_WALLET);
  assert.equal(keys[2], 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');

  const parsed = parseWalletTransaction(altTx, DEMO_WALLET);
  assert.equal(parsed.kind, 'SWAP');
  assert.equal(parsed.isFeePayer, false);
  assert.equal(parsed.feeSol, 0);
  assert.equal(parsed.outflows[0].mint, SOL_MINT);
  assert.ok(Math.abs(parsed.outflows[0].amount - 1.5) < 1e-9);
  assert.equal(parsed.inflows[0].mint, USDC_MINT);
  assert.equal(parsed.inflows[0].amount, 225);
  assert.equal(parsed.venueLabel, 'Jupiter', 'Jupiter aggregator takes priority over underlying Orca inner instruction');

  // Unknown program stays null (never guesses)
  const unknownTx = {
    slot: 310_000_001,
    blockTime: 1_765_010_050,
    transaction: {
      signatures: ['UnknownProgSig111111111111111111111111111111'],
      message: { accountKeys: [DEMO_WALLET, 'RandomProg111111111111111111111111111111111'], instructions: [] },
    },
    meta: {
      err: null,
      fee: 5_000,
      preBalances: [2_000_000_000, 0],
      postBalances: [1_999_995_000, 0],
      preTokenBalances: [{ owner: DEMO_WALLET, mint: USDC_MINT, uiTokenAmount: { uiAmountString: '10', decimals: 6 } }],
      postTokenBalances: [{ owner: DEMO_WALLET, mint: USDC_MINT, uiTokenAmount: { uiAmountString: '20', decimals: 6 } }],
    },
  };
  assert.equal(parseWalletTransaction(unknownTx, DEMO_WALLET).venueLabel, null);
});

test('13. Micro-SOL rent/tip leg noise is stripped from SWAP headline while preserved in receipt legs and CSV', () => {
  const ledger = buildConsumerLedger({
    chainSnapshot: {
      address: DEMO_WALLET,
      solBalance: 1,
      holdings: [{ mint: SOL_MINT, amount: 1, decimals: 9, program: 'native' }],
      transactions: [
        {
          signature: 'microSolSwap',
          blockTime: 1_765_005_000,
          timestampIso: '2026-12-05T10:00:00Z',
          failed: false,
          feeSol: 0.000005,
          kind: 'SWAP',
          venueLabel: 'Jupiter',
          outflows: [
            { mint: SOL_MINT, amount: 0.0000452 },
            { mint: USDC_MINT, amount: 18.4358 },
          ],
          inflows: [{ mint: CLOUD_MINT, amount: 360.92 }],
        },
      ],
      txScannedCount: 1,
      txParsedCount: 1,
      txSkippedCount: 0,
      rpcDegradedNotes: [],
    },
    tokenMap: new Map([
      [SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 100 }],
      [USDC_MINT, { mint: USDC_MINT, symbol: 'USDC', name: 'USD Coin', priceUsd: 1 }],
      [CLOUD_MINT, { mint: CLOUD_MINT, symbol: 'CLOUD', name: 'Cloud', priceUsd: 0.051 }],
    ]),
    seriesByMint: new Map([
      [SOL_MINT, { mint: SOL_MINT, source: 'CG', series: [[1_765_005_000 * 1000, 100]] }],
      [USDC_MINT, { mint: USDC_MINT, source: 'CG', series: [[1_765_005_000 * 1000, 1]] }],
      [CLOUD_MINT, { mint: CLOUD_MINT, source: 'CG', series: [[1_765_005_000 * 1000, 0.051]] }],
    ]),
    fxRates: { USD: 1 },
    fiatCode: 'USD',
    method: 'FIFO',
  });

  const entry = ledger.entries[0];
  assert.equal(entry.plainTitle, 'Swapped 18.4358 USDC → 360.92 CLOUD');
  assert.equal(entry.outflows.length, 2, 'Raw micro-SOL leg must remain in ReceiptDrawer data');
  const csv = buildTaxCsv(ledger);
  assert.ok(csv.includes('SOL; USDC'), 'CSV must preserve every raw outflow leg');
});

test('14. >7 day window long-tail token falls back to daily OHLCV with explicit daily OHLCV attribution', async () => {
  const LONG_MINT = 'LongTailDailyTest111111111111111111111111111';
  const nowSec = Math.floor(Date.now() / 1000) - 3600;
  const oldTxSec = nowSec - 20 * 86_400; // 20 days ago (outside 168h = 7d hourly window)
  const recentTxSec = nowSec - 2 * 86_400; // 2 days ago (inside hourly window)
  const ancientTxSec = nowSec - 250 * 86_400; // Outside even 180d daily OHLCV

  const prevTier = process.env.COINGECKO_TIER;
  const prevKey = process.env.COINGECKO_API_KEY;
  process.env.COINGECKO_TIER = 'pro';
  process.env.COINGECKO_API_KEY = 'unit-test-placeholder-key';

  const seenUrls = [];
  resetCoinGeckoCacheForTests({
    fetchFn: async (url) => {
      seenUrls.push(String(url));
      if (String(url).includes('/pools?page=1')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: { address: 'MockPoolAddr111', reserve_in_usd: '50000' },
                relationships: { base_token: { data: { id: `solana_${LONG_MINT}` } } },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (String(url).includes('/ohlcv/hour')) {
        return new Response(
          JSON.stringify({
            data: { attributes: { ohlcv_list: [[recentTxSec - 1200, 0.4, 0.5, 0.35, 0.42, 1000]] } },
          }),
          { status: 200 },
        );
      }
      if (String(url).includes('/ohlcv/day')) {
        return new Response(
          JSON.stringify({
            data: { attributes: { ohlcv_list: [[oldTxSec - 12 * 3600, 0.2, 0.25, 0.18, 0.22, 5000]] } },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  try {
    const sr = await fetchHistoricalPriceSeriesForMint(LONG_MINT, oldTxSec, recentTxSec);
    assert.ok(seenUrls.some((u) => u.includes('/ohlcv/hour')));
    assert.ok(seenUrls.some((u) => u.includes('/ohlcv/day')));

    const recentMatch = matchHistoricalPrice(sr, recentTxSec);
    assert.equal(recentMatch.priceUsd, 0.42);
    assert.equal(recentMatch.granularity, 'hourly');
    assert.ok(recentMatch.source.includes('hourly OHLCV'));

    const oldMatch = matchHistoricalPrice(sr, oldTxSec);
    assert.equal(oldMatch.priceUsd, 0.22);
    assert.equal(oldMatch.granularity, 'daily');
    assert.ok(oldMatch.source.includes('daily OHLCV'));

    // Strictly UNPRICED beyond 36h daily delta
    assert.equal(matchHistoricalPrice(sr, ancientTxSec), null);
  } finally {
    resetCoinGeckoCacheForTests();
    if (prevTier === undefined) delete process.env.COINGECKO_TIER;
    else process.env.COINGECKO_TIER = prevTier;
    if (prevKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = prevKey;
  }
});

test('15. .sol SNS PDA derivation, on-chain resolution caching, and invalid .sol HTTP 400 validation', async () => {
  clearSnsCacheForTests();
  assert.equal(deriveSnsDomainKey('toly.sol'), 'FX1APjKbFu6M8GKb3dGXcZLXjxX4fGaYwvHqb5Vaee8q');

  // Construct synthetic SPL Name Service account buffer whose owner bytes [32..64] encode DEMO_WALLET
  // Base58 decode helper via known hex of DEMO_WALLET (verify roundtrip via live/known mock)
  let rpcCalls = 0;
  const mockTolyOwnerB64 = Buffer.concat([
    Buffer.alloc(32, 1), // parent
    // 32 bytes for 86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY
    Buffer.from('69a94967f55a74d35e28f529f710b6a65d1c0a3fd498b87354c05bf8830d06f8', 'hex'),
    Buffer.alloc(32, 0), // class
  ]).toString('base64');

  const resolved1 = await resolveSolDomain('toly.sol', {
    rpcFn: async () => {
      rpcCalls += 1;
      return {
        result: { value: { owner: SNS_NAME_PROGRAM_ID, data: [mockTolyOwnerB64, 'base64'] } },
        proof: { provider: 'Solana RPC (mock)', endpoint: 'getAccountInfo', status: 200, latencyMs: 12, cached: false, fetchedAt: new Date().toISOString() },
      };
    },
  });
  assert.equal(resolved1.domain, 'toly.sol');
  assert.equal(isValidSolanaAddress(resolved1.address), true);
  assert.equal(rpcCalls, 1);

  // Second call hits 10-minute SNS cache
  const resolved2 = await resolveSolDomain('TOLY.SOL', {
    rpcFn: async () => {
      throw new Error('Should not hit RPC on cached .sol lookup');
    },
  });
  assert.equal(resolved2.address, resolved1.address);
  assert.equal(resolved2.proof.cached, true);
  clearSnsCacheForTests();

  const app = createApp();
  const badDomain1 = await app.request('/api/wallet/bad..sol/digest');
  assert.equal(badDomain1.status, 400);
  const badDomain2 = await app.request('/api/wallet/.sol/digest');
  assert.equal(badDomain2.status, 400);
  const badAddr = await app.request('/api/wallet/not-a-valid-wallet/digest');
  assert.equal(badAddr.status, 400);
});

test('16. SWR caching, in-flight request coalescing, disk stale fallback, and /api/health v1.2.0', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'clearbasis-test-'));
  const snapFile = path.join(tmpDir, 'snapshots.json');
  const prevSnap = process.env.SNAPSHOT_CACHE_PATH;
  process.env.SNAPSHOT_CACHE_PATH = snapFile;

  let fetchCount = 0;
  const mockBundle = {
    chainSnapshot: {
      address: DEMO_WALLET,
      solBalance: 5,
      holdings: [{ mint: SOL_MINT, amount: 5, decimals: 9, program: 'native' }],
      transactions: [],
      txScannedCount: 0,
      txParsedCount: 0,
      txSkippedCount: 0,
      rpcDegradedNotes: [],
      proofs: [],
    },
    tokenMap: new Map([[SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 100 }]]),
    queriedMints: new Set([SOL_MINT]),
    seriesByMint: new Map(),
    fxRates: { USD: 1, EUR: 0.92 },
    solPriceUsd: 100,
    proofs: [],
    generatedAt: new Date().toISOString(),
  };

  try {
    resetWalletCacheForTests({
      bundleFetcher: async () => {
        fetchCount += 1;
        await new Promise((r) => setTimeout(r, 35));
        return mockBundle;
      },
    });

    // 5 concurrent requests coalesce into 1 upstream fetch
    const results = await Promise.all(
      Array.from({ length: 5 }, () => getWalletDataBundle(DEMO_WALLET)),
    );
    assert.equal(fetchCount, 1, '5 concurrent calls must coalesce to 1 live upstream fetch');
    assert.equal(results[0].fromWalletCache, false);

    // Warm cache hit requires 0 fetches
    const warm = await getWalletDataBundle(DEMO_WALLET);
    assert.equal(fetchCount, 1);
    assert.equal(warm.fromWalletCache, true);
    assert.equal(warm.staleFallback, false);

    // Simulate process restart hydrating from disk snapshot while upstream fails -> returns staleFallback cleanly
    resetWalletCacheForTests({
      hydrate: true,
      bundleFetcher: async () => {
        throw new Error('Simulated upstream outage');
      },
    });
    const staleResp = await getWalletDataBundle(DEMO_WALLET, { forceRefresh: true });
    assert.equal(staleResp.fromWalletCache, true);
    assert.equal(staleResp.staleFallback, true);
    assert.equal(staleResp.chainSnapshot.address, DEMO_WALLET);

    // /api/health reports v1.2.0 and never leaks API keys
    const app = createApp();
    const hRes = await app.request('/api/health');
    assert.equal(hRes.status, 200);
    const h = await hRes.json();
    assert.equal(h.ok, true);
    assert.equal(h.version, SERVICE_VERSION);
    assert.equal(h.version, '1.2.0');
    assert.equal(h.snsDomainResolution, true);
    assert.equal(h.attribution, 'Data by CoinGecko API');
    assert.ok(!JSON.stringify(h).includes('CG-'));
  } finally {
    resetWalletCacheForTests();
    if (prevSnap === undefined) delete process.env.SNAPSHOT_CACHE_PATH;
    else process.env.SNAPSHOT_CACHE_PATH = prevSnap;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('17. Live integration: /api/wallet/toly.sol resolves SNS, prioritizes USDC into verifiedHoldings, and CSV reconciles', async () => {
  const prevSnap = process.env.SNAPSHOT_CACHE_PATH;
  process.env.SNAPSHOT_CACHE_PATH = 'none';
  resetWalletCacheForTests();
  clearSnsCacheForTests();

  try {
    const app = createApp();

    // 1. Everyday Swapper digest & CSV reconciliation identity on live data
    const sampleAddr = CURATED_WALLETS[0].address;
    const dRes = await app.request(`/api/wallet/${sampleAddr}/digest?currency=USD&method=FIFO`);
    assert.equal(dRes.status, 200);
    const d = await dRes.json();
    assert.equal(d.wallet, sampleAddr);
    assert.ok(d.entries.length >= 1, 'Expected live Solana transactions');
    assert.ok(
      d.meta.proofs.some((p) => p.endpoint.startsWith('getTransaction ×')),
      'ProofDrawer must include getTransaction batch lineage summary',
    );
    for (const e of d.entries) {
      if (e.matchedProceedsFiat !== null && e.costBasisFiat !== null && e.realizedGainLossFiat !== null) {
        const diff = Number((e.matchedProceedsFiat - e.costBasisFiat).toFixed(4));
        assert.equal(diff, e.realizedGainLossFiat, `Row ${e.signature} must reconcile exactly`);
      }
    }

    const csvRes = await app.request(`/api/wallet/${sampleAddr}/export.csv?currency=EUR&method=AVG`);
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.headers.get('content-type')?.includes('text/csv'));
    const csvText = await csvRes.text();
    assert.ok(csvText.startsWith('Date (UTC),Activity Type,Description'));
    assert.ok(csvText.includes('Matched Proceeds (EUR)'));
    assert.ok(csvText.includes('Data Integrity'));

    // 2. Native .sol SNS resolution & blue-chip holding prioritization on toly.sol
    const tolyRes = await app.request('/api/wallet/toly.sol/digest?currency=USD&method=FIFO');
    assert.equal(tolyRes.status, 200);
    const toly = await tolyRes.json();
    assert.equal(toly.wallet, '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY');
    assert.equal(toly.resolvedDomain, 'toly.sol');
    const verifiedMints = new Set(toly.holdings.map((h) => h.mint));
    const unqueriedMints = new Set(toly.unqueriedHoldings.map((h) => h.mint));
    assert.ok(verifiedMints.has(USDC_MINT), 'toly.sol USDC holding must appear in verifiedHoldings');
    assert.ok(!unqueriedMints.has(USDC_MINT), 'toly.sol USDC must not fall into unqueriedHoldings');
    assert.ok(!unqueriedMints.has(JUP_MINT), 'toly.sol JUP must be queried rather than unqueried');
  } finally {
    resetWalletCacheForTests();
    if (prevSnap === undefined) delete process.env.SNAPSHOT_CACHE_PATH;
    else process.env.SNAPSHOT_CACHE_PATH = prevSnap;
  }
});
