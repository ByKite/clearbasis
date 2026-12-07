export type FiatCode = 'USD' | 'EUR' | 'GBP' | 'JPY' | 'SGD';
export type AccountingMethod = 'FIFO' | 'AVG';

export interface CuratedWallet {
  id: string;
  label: string;
  shortNote: string;
  address: string;
  domain?: string | null;
}

export interface HoldingRow {
  mint: string;
  symbol: string;
  name: string;
  amount: number;
  priceUsd: number | null;
  valueUsd: number | null;
  valueFiat: number | null;
  imageUrl: string | null;
  program: string;
  filterReason: string | null;
}

export interface MovementLeg {
  direction: 'IN' | 'OUT';
  mint: string;
  symbol: string;
  name: string;
  amount: number;
  historicalPriceUsd: number | null;
  historicalPriceFiat: number | null;
  valueThenUsd: number | null;
  valueThenFiat: number | null;
  livePriceUsd: number | null;
  valueTodayUsd: number | null;
  valueTodayFiat: number | null;
  driftPct: number | null;
  matchedTimestampSec: number | null;
  timestampDeltaMinutes: number | null;
  priceSource: string | null;
  priceGranularity?: 'hourly' | 'daily' | null;
  pricingStatus: 'VERIFIED_HISTORICAL' | 'UNPRICED';
}

export interface LedgerEntry {
  signature: string;
  blockTime: number;
  timestampIso: string | null;
  kind: 'SWAP' | 'RECEIVE' | 'SEND' | 'CONTRACT' | 'FAILED';
  venueLabel?: string | null;
  plainTitle: string;
  plainSummary?: string;
  inflows: MovementLeg[];
  outflows: MovementLeg[];
  feeSol: number;
  feeUsd: number | null;
  feeFiat: number | null;
  valueThenUsd: number | null;
  valueThenFiat: number | null;
  valueTodayUsd: number | null;
  valueTodayFiat: number | null;
  driftPct: number | null;
  proceedsUsd: number | null;
  proceedsFiat: number | null;
  matchedProceedsUsd: number | null;
  matchedProceedsFiat: number | null;
  costBasisUsd: number | null;
  costBasisFiat: number | null;
  realizedGainLossUsd: number | null;
  realizedGainLossFiat: number | null;
  basisStatus: string;
  basisNote: string;
}

export interface ProofItem {
  provider: string;
  endpoint: string;
  status: number;
  latencyMs: number;
  cached: boolean;
  staleFallback?: boolean;
  error?: string;
  fetchedAt: string;
}

export interface WalletDigestResponse {
  wallet: string;
  resolvedDomain?: string | null;
  currency: FiatCode;
  currencySymbol: string;
  fxRateFromUsd: number;
  accountingMethod: AccountingMethod;
  digestSentence: string;
  summary: {
    totalPortfolioUsd: number;
    totalPortfolioFiat: number | null;
    verifiedTokenCount: number;
    hiddenSpamCount: number;
    unqueriedHoldingsCount: number;
    balanceCoverageIncomplete: boolean;
    historyDegraded?: boolean;
    isPartialWindow?: boolean;
    txScannedCount: number;
    txParsedCount: number;
    txSkippedCount: number;
    totalInflowFiat: number | null;
    totalOutflowFiat: number | null;
    totalVolumeFiat: number | null;
    totalFeesSol: number;
    totalFeesFiat: number | null;
    realizedGainLossFiat: number | null;
    realizedMatchedCount: number;
    preWindowDisposalCount: number;
    holdingsUnavailableCount?: number;
    unpricedTxCount: number;
  };
  holdings: HoldingRow[];
  hiddenSpamOrDust: HoldingRow[];
  unqueriedHoldings: HoldingRow[];
  entries: LedgerEntry[];
  rpcDegradedNotes: string[];
  attribution: string;
  attributionUrl: string;
  meta: {
    generatedAt: string;
    fromWalletCache: boolean;
    staleFallback?: boolean;
    revalidating?: boolean;
    proofs: ProofItem[];
    attribution: string;
    attributionUrl: string;
  };
}
