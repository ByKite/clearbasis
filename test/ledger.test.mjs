import assert from 'node:assert/strict';
import test from 'node:test';
import { SOL_MINT, USDC_MINT, findNearestSeriesPrice, isSuspiciousTokenLabel } from '../lib/coingecko.mjs';
import { CURATED_WALLETS, isValidSolanaAddress, parseWalletTransaction } from '../lib/solana.mjs';
import { buildConsumerLedger, buildTaxCsv, classifyHoldings } from '../lib/ledger.mjs';
import { createApp } from '../server.mjs';

const DEMO_WALLET = '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY';

test('Solana address validator & spam label detector behave accurately', () => {
  assert.equal(isValidSolanaAddress(DEMO_WALLET), true);
  assert.equal(isValidSolanaAddress('not-a-wallet'), false);
  assert.equal(isValidSolanaAddress('0x1234567890abcdef1234567890abcdef12345678'), false);

  assert.equal(isSuspiciousTokenLabel('CLAIM', 'Visit free-sol.xyz to claim reward'), true);
  assert.equal(isSuspiciousTokenLabel('USDС', 'Fake USDС'), true); // Cyrillic С mixed with Latin
  assert.equal(isSuspiciousTokenLabel('USDC', 'USD Coin'), false);
  assert.equal(isSuspiciousTokenLabel('SOL', 'Solana'), false);
});

test('parseWalletTransaction accurately extracts SWAP deltas and separates fee payer network fee', () => {
  const rawTx = {
    slot: 300_000_000,
    blockTime: 1_765_000_000,
    transaction: {
      signatures: ['5MockSwapSig1111111111111111111111111111111111'],
      message: {
        accountKeys: [{ pubkey: DEMO_WALLET, signer: true }, { pubkey: '11111111111111111111111111111111' }],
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

test('FIFO vs Average Cost on SWAP lots, opening pre-window balances, and non-taxable SEND/RECEIVE transfers', () => {
  // Wallet starts with 0 SOL opening balance (ending = 2 SOL = net window delta 2+2-2)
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

  // FIFO: sells 2 SOL from Lot 1 @ $100 -> proceeds $320 - cost $200 = +$120
  const fifo = buildConsumerLedger({
    chainSnapshot,
    tokenMap,
    seriesByMint,
    fxRates: { USD: 1, EUR: 0.92 },
    fiatCode: 'USD',
    method: 'FIFO',
  });
  // AVG: avg cost = ($200 + $280)/4 = $120 -> proceeds $320 - cost $240 = +$80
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

  // Opening balance test: wallet ends with 3 SOL while net window delta is +2 SOL -> 1 SOL was held before window!
  // Selling 2 SOL consumes 1 pre-window SOL + 1 in-window Lot 1 SOL -> PARTIAL_WINDOW, matched proceeds $160 - cost $100 = +$60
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

  // Plain SEND / RECEIVE transfers never generate fabricated realized tax gain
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

test('Unpriced long-tail token stays strictly UNPRICED and excluded; priced long-tail token refines via counter-leg', () => {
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

  // Case A (P0 invariant): LONG_MINT has NO CoinGecko historical price series -> MUST remain UNPRICED & excluded!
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

  // Case B: LONG_MINT DOES have CoinGecko pool OHLCV price -> counter-leg refinement captures exact +$30 profit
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

test('Missing non-USD FX rate fails explicitly and unqueried holdings are separated from spam', () => {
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

test('CSV export neutralizes formula injection, preserves multi-leg assets, and separates matched proceeds', () => {
  const csv = buildTaxCsv({
    currency: 'USD',
    accountingMethod: 'FIFO',
    entries: [
      {
        timestampIso: '2026-12-05T12:00:00Z',
        kind: 'SWAP',
        plainTitle: '=CMD("calc")',
        inflows: [
          { symbol: '+HYPERLINK', amount: 10, priceSource: 'CoinGecko A' },
          { symbol: 'USDC', amount: 25, priceSource: 'CoinGecko B' },
        ],
        outflows: [{ symbol: 'SOL', amount: 0.5, priceSource: 'CoinGecko C' }],
        valueThenFiat: 35,
        proceedsFiat: 35,
        matchedProceedsFiat: 20,
        costBasisFiat: 15,
        realizedGainLossFiat: 5,
        feeFiat: 0.001,
        basisStatus: 'PARTIAL_WINDOW',
        signature: 'sig123',
      },
    ],
  });
  assert.ok(csv.includes('Matched Proceeds (USD)'));
  assert.ok(csv.includes(`'=CMD(""calc"")`), 'Must quote and prefix = formula');
  assert.ok(csv.includes(`'+HYPERLINK; USDC`), 'Must preserve all multi-leg inflows');
  assert.ok(csv.includes('35,20,15,5'), 'Total Disposal Value, Matched Proceeds, Matched Cost Basis, Realized Gain must reconcile');
});

test('findNearestSeriesPrice rejects stale prices outside maxDeltaSec', () => {
  const s = [[1_765_000_000 * 1000, 60]];
  assert.equal(findNearestSeriesPrice(s, 1_765_000_600).priceUsd, 60);
  assert.equal(findNearestSeriesPrice(s, 1_765_000_600).deltaMinutes, 10);
  assert.equal(findNearestSeriesPrice(s, 1_765_500_000, 3600), null);
});

test('Live integration: /api/health, /api/wallet/:addr/digest (USD & EUR), and /export.csv return verified live CoinGecko + Solana data', async () => {
  const app = createApp();
  const hRes = await app.request('/api/health');
  assert.equal(hRes.status, 200);
  const h = await hRes.json();
  assert.equal(h.ok, true);
  assert.equal(h.coingecko.configured, true);
  assert.equal(h.attribution, 'Data by CoinGecko API');
  assert.ok(!JSON.stringify(h).includes('CG-'));

  const badRes = await app.request('/api/wallet/invalid-wallet/digest');
  assert.equal(badRes.status, 400);

  const sampleAddr = CURATED_WALLETS[0].address;
  const dRes = await app.request(`/api/wallet/${sampleAddr}/digest?currency=USD&method=FIFO`);
  assert.equal(dRes.status, 200);
  const d = await dRes.json();
  assert.equal(d.wallet, sampleAddr);
  assert.equal(d.currency, 'USD');
  assert.ok(d.entries.length >= 1, 'Expected live Solana transactions');
  assert.ok(d.meta.proofs.length >= 3, 'Expected CoinGecko + RPC proof log');
  assert.equal(d.attribution, 'Data by CoinGecko API');

  const csvRes = await app.request(`/api/wallet/${sampleAddr}/export.csv?currency=EUR&method=AVG`);
  assert.equal(csvRes.status, 200);
  assert.ok(csvRes.headers.get('content-type')?.includes('text/csv'));
  const csvText = await csvRes.text();
  assert.ok(csvText.startsWith('Date (UTC),Activity Type,Description'));
  assert.ok(csvText.includes('Matched Proceeds (EUR)'));
});
