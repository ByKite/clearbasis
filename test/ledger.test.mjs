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
      fee: 5_000, // 0.000005 SOL
      preBalances: [5_000_000_000, 0],
      postBalances: [3_999_995_000, 1_000_000_000], // sent exactly 1.0 SOL + 5000 lamports fee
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

test('FIFO vs Average Cost accounting produces exact distinct realized gains and flags pre-window disposals honestly', () => {
  // Lot 1: Buy 2 SOL @ $100 (t=1000)
  // Lot 2: Buy 2 SOL @ $140 (t=2000)
  // Sale:  Sell 2 SOL @ $160 (t=3000) -> FIFO gain = 2*(160-100) = +$120; AVG cost = $120, gain = 2*(160-120) = +$80
  // Extra Sale: Sell 5 SOL @ $160 (t=4000) -> 2 matched + 3 pre-window -> PARTIAL_WINDOW
  const chainSnapshot = {
    address: DEMO_WALLET,
    solBalance: 1,
    holdings: [
      { mint: SOL_MINT, amount: 1, decimals: 9, program: 'native' },
      { mint: 'SpamMint11111111111111111111111111111111111', amount: 999999, decimals: 6, program: 'SPL' },
    ],
    transactions: [
      { signature: 'tx1', blockTime: 1_765_001_000, timestampIso: '2026-12-01T00:00:00Z', failed: false, feeSol: 0.000005, kind: 'RECEIVE', inflows: [{ mint: SOL_MINT, amount: 2 }], outflows: [] },
      { signature: 'tx2', blockTime: 1_765_002_000, timestampIso: '2026-12-02T00:00:00Z', failed: false, feeSol: 0.000005, kind: 'RECEIVE', inflows: [{ mint: SOL_MINT, amount: 2 }], outflows: [] },
      { signature: 'tx3', blockTime: 1_765_003_000, timestampIso: '2026-12-03T00:00:00Z', failed: false, feeSol: 0.000005, kind: 'SEND', inflows: [], outflows: [{ mint: SOL_MINT, amount: 2 }] },
    ],
    txScannedCount: 3,
    txParsedCount: 3,
    txSkippedCount: 0,
    rpcDegradedNotes: [],
  };

  const tokenMap = new Map([
    [SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 160 }],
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
  assert.equal(fifo.holdings.length, 1);

  // EUR conversion check
  const fifoEur = buildConsumerLedger({
    chainSnapshot,
    tokenMap,
    seriesByMint,
    fxRates: { USD: 1, EUR: 0.92 },
    fiatCode: 'EUR',
    method: 'FIFO',
  });
  assert.equal(fifoEur.summary.realizedGainLossFiat, 110.4);

  // Pre-window disposal never fakes $0 cost basis
  const preWin = buildConsumerLedger({
    chainSnapshot: {
      ...chainSnapshot,
      transactions: [
        { signature: 'txPre', blockTime: 1_765_003_000, timestampIso: '2026-12-03T00:00:00Z', failed: false, feeSol: 0.000005, kind: 'SEND', inflows: [], outflows: [{ mint: SOL_MINT, amount: 5 }] },
      ],
    },
    tokenMap,
    seriesByMint,
    fxRates: { USD: 1 },
    fiatCode: 'USD',
    method: 'FIFO',
  });
  assert.equal(preWin.entries[0].basisStatus, 'PRE_WINDOW_HOLDING');
  assert.equal(preWin.entries[0].realizedGainLossFiat, null);
});

test('CSV export neutralizes spreadsheet formula injection on untrusted token symbols', () => {
  const csv = buildTaxCsv({
    currency: 'USD',
    accountingMethod: 'FIFO',
    entries: [
      {
        timestampIso: '2026-12-05T12:00:00Z',
        kind: 'RECEIVE',
        plainTitle: '=CMD("calc")',
        inflows: [{ symbol: '+HYPERLINK', amount: 10, priceSource: 'CoinGecko' }],
        outflows: [],
        valueThenFiat: 10,
        proceedsFiat: null,
        costBasisFiat: 10,
        realizedGainLossFiat: null,
        feeFiat: 0.001,
        basisStatus: 'ACQUIRED',
        signature: 'sig123',
      },
    ],
  });
  assert.ok(csv.includes(`'=CMD(""calc"")`), 'Must quote and prefix = formula');
  assert.ok(csv.includes(`'+HYPERLINK`), 'Must prefix + formula');
});

test('findNearestSeriesPrice rejects stale prices outside maxDeltaSec', () => {
  const s = [[1_765_000_000 * 1000, 60]];
  assert.equal(findNearestSeriesPrice(s, 1_765_000_600).priceUsd, 60);
  assert.equal(findNearestSeriesPrice(s, 1_765_000_600).deltaMinutes, 10);
  assert.equal(findNearestSeriesPrice(s, 1_765_500_000, 3600), null);
});

test('Long-tail SWAP anchors cost basis & proceeds to verified CoinGecko benchmark counter-leg', () => {
  const LONG_MINT = 'LongTailMint11111111111111111111111111111111';
  const chainSnapshot = {
    address: DEMO_WALLET,
    solBalance: 2,
    holdings: [{ mint: SOL_MINT, amount: 2, decimals: 9, program: 'native' }],
    transactions: [
      {
        signature: 'txBuy',
        blockTime: 1_765_001_000,
        timestampIso: '2026-12-01T00:00:00Z',
        failed: false,
        feeSol: 0.000005,
        kind: 'SWAP',
        outflows: [{ mint: SOL_MINT, amount: 1 }],
        inflows: [{ mint: LONG_MINT, amount: 1000 }],
      },
      {
        signature: 'txSell',
        blockTime: 1_765_001_045,
        timestampIso: '2026-12-01T00:00:45Z',
        failed: false,
        feeSol: 0.000005,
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

  const tokenMap = new Map([
    [SOL_MINT, { mint: SOL_MINT, symbol: 'SOL', name: 'Solana', priceUsd: 60 }],
    [LONG_MINT, { mint: LONG_MINT, symbol: 'MEME', name: 'Meme Token', priceUsd: 0.05 }],
  ]);

  const seriesByMint = new Map([
    [
      SOL_MINT,
      {
        mint: SOL_MINT,
        source: 'CoinGecko /coins/solana/market_chart/range',
        series: [[1_765_001_000 * 1000, 60]],
      },
    ],
    [
      LONG_MINT,
      {
        mint: LONG_MINT,
        source: 'CoinGecko Onchain Pool OHLCV (base)',
        series: [[1_765_001_000 * 1000, 0.05]], // flat hourly candle
      },
    ],
  ]);

  const ledger = buildConsumerLedger({
    chainSnapshot,
    tokenMap,
    seriesByMint,
    fxRates: { USD: 1 },
    fiatCode: 'USD',
    method: 'FIFO',
  });

  // Spent 1 SOL ($60), got back 1.5 SOL ($90) -> exact realized gain +$30
  assert.equal(ledger.summary.realizedGainLossFiat, 30);
  const sellRow = ledger.entries[0]; // newest first
  assert.equal(sellRow.realizedGainLossFiat, 30);
  assert.equal(sellRow.outflows[0].priceSource, 'CoinGecko Counter-Leg (SOL)');
  assert.equal(sellRow.basisNote, 'FIFO realized +$30.00');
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
  assert.ok(csvText.includes('(EUR)'));
});
