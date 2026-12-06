import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  Database,
  Download,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import { Toaster, toast } from 'sonner';
import { ProofDrawer } from './components/ProofDrawer';
import { ReceiptDrawer } from './components/ReceiptDrawer';
import { SpamDrawer } from './components/SpamDrawer';
import type {
  AccountingMethod,
  CuratedWallet,
  FiatCode,
  LedgerEntry,
  WalletDigestResponse,
} from './types';

const DEFAULT_SAMPLES: CuratedWallet[] = [
  {
    id: 'swapper',
    label: 'Everyday Swapper',
    shortNote: 'Live SOL / SPL swaps',
    address: 'wgmixMf9HcAgxePAN8BFYrxBHEQAyZxyvj8neEnagxp',
  },
  {
    id: 'toly',
    label: 'toly.sol',
    shortNote: '1,000+ spam tokens filtered',
    address: '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY',
  },
  {
    id: 'defi',
    label: 'DeFi Wallet',
    shortNote: 'Recent Solana DEX activity',
    address: 'FYJhrFW4mBnMk8BcrpsR8sgXhDcFV2wtWoyENcZBjVq8',
  },
];

const FIATS: FiatCode[] = ['USD', 'EUR', 'GBP', 'JPY', 'SGD'];

declare global {
  interface Window {
    solana?: {
      isPhantom?: boolean;
      connect?: () => Promise<{ publicKey: { toString(): string } }>;
    };
    phantom?: {
      solana?: {
        connect?: () => Promise<{ publicKey: { toString(): string } }>;
      };
    };
  }
}

function fmtMoney(val: number | null, sym: string, fiat: FiatCode) {
  if (val === null || !Number.isFinite(val)) return '—';
  const sign = val < 0 ? '−' : '';
  const abs = Math.abs(val);
  const digits = fiat === 'JPY' ? 0 : abs > 0 && abs < 0.01 ? 4 : 2;
  return `${sign}${sym}${abs.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

function fmtShortDate(iso: string | null) {
  if (!iso) return 'Recent';
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function shortAddr(addr: string) {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 5)}…${addr.slice(-4)}`;
}

export function App() {
  const [walletAddress, setWalletAddress] = useState<string>(DEFAULT_SAMPLES[0].address);
  const [inputAddress, setInputAddress] = useState<string>(DEFAULT_SAMPLES[0].address);
  const [currency, setCurrency] = useState<FiatCode>('USD');
  const [method, setMethod] = useState<AccountingMethod>('FIFO');

  const [digest, setDigest] = useState<WalletDigestResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [selectedEntry, setSelectedEntry] = useState<LedgerEntry | null>(null);
  const [spamOpen, setSpamOpen] = useState<boolean>(false);
  const [proofOpen, setProofOpen] = useState<boolean>(false);

  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadDigest = useCallback(
    async (
      targetAddr: string,
      targetCurrency: FiatCode,
      targetMethod: AccountingMethod,
      opts?: { refresh?: boolean; silent?: boolean },
    ) => {
      const reqId = ++reqIdRef.current;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      setLoading(true);
      setErrorMsg(null);
      try {
        const qs = new URLSearchParams({
          currency: targetCurrency,
          method: targetMethod,
        });
        if (opts?.refresh) qs.set('refresh', '1');
        const res = await fetch(`/api/wallet/${encodeURIComponent(targetAddr)}/digest?${qs}`, {
          signal: ctrl.signal,
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json?.error || `HTTP ${res.status}`);
        }
        if (reqId !== reqIdRef.current) return;
        setDigest(json);
        if (!opts?.silent) {
          toast.success(`Statement ready in ${targetCurrency} (${targetMethod})`);
        }
      } catch (err) {
        if (ctrl.signal.aborted || reqId !== reqIdRef.current) return;
        const msg = err instanceof Error ? err.message : 'Unable to fetch wallet statement';
        setErrorMsg(msg);
      } finally {
        if (reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    loadDigest(walletAddress, currency, method, { silent: true });
    return () => abortRef.current?.abort();
  }, [walletAddress, currency, method, loadDigest]);

  function handleSubmitWallet(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = inputAddress.trim();
    if (!cleaned) return;
    setWalletAddress(cleaned);
  }

  async function handleConnectBrowserWallet() {
    const provider = window.phantom?.solana || window.solana;
    if (!provider?.connect) {
      toast.info('No Solana browser wallet detected. Paste any Solana address above to view its statement.');
      return;
    }
    try {
      const res = await provider.connect();
      const pubkey = res.publicKey.toString();
      setInputAddress(pubkey);
      setWalletAddress(pubkey);
      toast.success(`Connected ${shortAddr(pubkey)}`);
    } catch {
      toast.error('Wallet connection cancelled');
    }
  }

  function handleExportCsv() {
    if (!digest || loading || isStale) return;
    const url = `/api/wallet/${encodeURIComponent(digest.wallet)}/export.csv?currency=${digest.currency}&method=${digest.accountingMethod}`;
    window.location.href = url;
    toast.success(`Downloading ${digest.accountingMethod} statement CSV (${digest.currency})`);
  }

  const isStale = Boolean(
    digest &&
      (digest.wallet !== walletAddress ||
        digest.currency !== currency ||
        digest.accountingMethod !== method),
  );
  const sym = digest?.currencySymbol || '$';
  const displayedCurrency = digest?.currency || currency;
  const displayedMethod = digest?.accountingMethod || method;
  const historyDegraded = Boolean(
    digest?.rpcDegradedNotes?.some((n) => /history unavailable/i.test(n)),
  );

  return (
    <div className="flex min-h-screen flex-col bg-[#faf9f7] text-[#18181b]">
      <Toaster position="bottom-right" />

      {/* Clean Single-Row Top Bar with Integrated Wallet Lookup */}
      <header className="sticky top-0 z-30 border-b border-[#e7e5e4] bg-[#faf9f7]/95 backdrop-blur-sm">
        <div className="mx-auto flex min-h-[54px] max-w-[1160px] flex-wrap items-center justify-between gap-2.5 px-5 py-2">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2">
              <img src="/favicon.svg" alt="" width={20} height={20} className="block h-5 w-5" />
              <span className="text-[15px] font-semibold tracking-[-0.03em] text-[#18181b]">
                ClearBasis
              </span>
            </div>

            <form onSubmit={handleSubmitWallet} className="hidden items-center gap-1.5 md:flex">
              <label htmlFor="wallet-address-input" className="sr-only">
                Solana wallet address
              </label>
              <input
                id="wallet-address-input"
                type="text"
                value={inputAddress}
                onChange={(e) => setInputAddress(e.target.value)}
                placeholder="Paste any Solana wallet address..."
                className="w-[310px] rounded-md border border-[#e7e5e4] bg-[#ffffff] px-2.5 py-1.5 font-mono-num text-[12px] text-[#18181b] placeholder:text-[#a1a1aa] lg:w-[360px]"
              />
              <button
                type="submit"
                disabled={loading}
                className="pressable inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[#d6d3d1] bg-[#ffffff] px-2.5 py-1.5 text-[12px] font-medium text-[#18181b] hover:bg-[#f4f2ee] disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>View</span>
              </button>
            </form>
          </div>

          <div className="flex items-center gap-2">
            {/* Fiat Selector */}
            <div
              role="group"
              aria-label="Display currency"
              className="inline-flex rounded-md border border-[#e7e5e4] bg-[#ffffff] p-0.5 text-[12px]"
            >
              {FIATS.map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setCurrency(f)}
                  className={`pressable rounded px-2 py-1 font-mono-num ${
                    currency === f
                      ? 'bg-[#18181b] font-medium text-[#ffffff]'
                      : 'text-[#52525b] hover:text-[#18181b]'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={handleConnectBrowserWallet}
              className="pressable hidden items-center gap-1.5 rounded-md border border-[#e7e5e4] bg-[#ffffff] px-2.5 py-1.5 text-[12px] font-medium text-[#18181b] hover:bg-[#f4f2ee] lg:inline-flex"
            >
              <Wallet className="h-3.5 w-3.5 text-[#52525b]" />
              <span>Connect</span>
            </button>

            <a
              href="https://www.coingecko.com/en/api"
              target="_blank"
              rel="noreferrer"
              className="hidden items-center gap-1 text-[12px] text-[#71717a] hover:text-[#18181b] xl:inline-flex"
            >
              <span>Data by CoinGecko API</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1160px] flex-1 px-5 py-4">
        {/* Compact Statement Title & Action Strip (Distilled: keeps primary statement high above the fold) */}
        <section className="mb-3.5 flex flex-col justify-between gap-3 lg:flex-row lg:items-center">
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h1 className="m-0 text-[22px] font-semibold leading-[1.2] tracking-[-0.03em] text-[#18181b]">
                Plain-English Wallet Statement
              </h1>
              <div className="flex flex-wrap items-center gap-1 text-[12px]">
                {DEFAULT_SAMPLES.map((sample) => {
                  const active = walletAddress === sample.address;
                  return (
                    <button
                      key={sample.id}
                      type="button"
                      onClick={() => {
                        setInputAddress(sample.address);
                        setWalletAddress(sample.address);
                      }}
                      className={`pressable rounded px-2 py-0.5 ${
                        active
                          ? 'bg-[#18181b] font-medium text-[#ffffff]'
                          : 'text-[#52525b] hover:bg-[#efede9] hover:text-[#18181b]'
                      }`}
                    >
                      {sample.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <p className="mt-1 mb-0 text-[13px] text-[#52525b]">
              {digest
                ? digest.digestSentence
                : 'Paste any Solana address to translate recent transactions into your home currency with CoinGecko historical prices.'}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Cost basis method"
              title="FIFO matches earliest in-window lots first; Avg Cost blends in-window purchase costs"
              className="inline-flex rounded-md border border-[#e7e5e4] bg-[#ffffff] p-0.5 text-[12px]"
            >
              {(['FIFO', 'AVG'] as AccountingMethod[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMethod(m)}
                  className={`pressable rounded px-2.5 py-1 font-medium ${
                    method === m
                      ? 'bg-[#18181b] text-[#ffffff]'
                      : 'text-[#52525b] hover:text-[#18181b]'
                  }`}
                >
                  {m === 'FIFO' ? 'FIFO' : 'Avg Cost'}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={handleExportCsv}
              disabled={!digest || loading || isStale}
              className="pressable inline-flex items-center gap-1.5 rounded-md bg-[#047857] px-3.5 py-1.5 text-[13px] font-medium text-[#ffffff] hover:bg-[#065f46] disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export Statement CSV</span>
            </button>
          </div>
        </section>

        {/* Mobile Wallet Input (md+ lives inline in the top bar) */}
        <form onSubmit={handleSubmitWallet} className="mb-3.5 flex items-center gap-2 md:hidden">
          <label htmlFor="wallet-address-input-mobile" className="sr-only">
            Solana wallet address
          </label>
          <input
            id="wallet-address-input-mobile"
            type="text"
            value={inputAddress}
            onChange={(e) => setInputAddress(e.target.value)}
            placeholder="Paste any Solana wallet address..."
            className="min-w-0 flex-1 rounded-md border border-[#e7e5e4] bg-[#ffffff] px-3 py-1.5 font-mono-num text-[12px] text-[#18181b]"
          />
          <button
            type="submit"
            disabled={loading}
            className="pressable inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[#d6d3d1] bg-[#ffffff] px-3 py-1.5 text-[12px] font-medium text-[#18181b]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>View</span>
          </button>
        </form>

        {errorMsg && (
          <div className="mb-4 flex items-center justify-between gap-3 rounded-md border border-[#d6d3d1] bg-[#ffffff] px-4 py-3 text-[13px] text-[#18181b]">
            <span>{errorMsg}</span>
            <button
              type="button"
              onClick={() => loadDigest(walletAddress, currency, method, { refresh: true })}
              className="pressable shrink-0 rounded border border-[#d6d3d1] px-2.5 py-1 text-[12px] font-medium hover:bg-[#f4f2ee]"
            >
              Retry
            </button>
          </div>
        )}

        {digest && (digest.rpcDegradedNotes.length > 0 || digest.summary.txSkippedCount > 0 || isStale) && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#e7e5e4] bg-[#ffffff] px-4 py-2 text-[12px] text-[#52525b]">
            <span>
              {isStale
                ? `Updating statement for ${shortAddr(walletAddress)} (${currency}, ${method}) — showing previous result until ready.`
                : [
                    ...digest.rpcDegradedNotes,
                    digest.summary.txSkippedCount > 0
                      ? `${digest.summary.txSkippedCount} of ${digest.summary.txScannedCount} recent transactions could not be fetched from public RPC.`
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
            </span>
            {!isStale && (
              <button
                type="button"
                onClick={() => loadDigest(walletAddress, currency, method, { refresh: true })}
                className="pressable font-medium text-[#18181b] underline-offset-4 hover:underline"
              >
                Retry live fetch
              </button>
            )}
          </div>
        )}

        {/* Unified Statement Sheet: Balance Summary Header + Chronological Activity Table */}
        <section
          data-primary-surface="true"
          className="overflow-hidden rounded-lg border border-[#e7e5e4] bg-[#ffffff]"
        >
          {digest && (
            <div className="grid grid-cols-1 gap-4 border-b border-[#e7e5e4] bg-[#fcfbf9] px-5 py-3.5 sm:grid-cols-3 sm:divide-x sm:divide-[#e7e5e4]">
              <div>
                <div className="text-[11px] font-medium tracking-[0.02em] text-[#71717a] uppercase">
                  {digest.summary.balanceCoverageIncomplete
                    ? `Quoted Balance (${digest.currency}, Partial)`
                    : `Clean Balance (${digest.currency})`}
                </div>
                <div className="mt-0.5 font-mono-num text-[21px] font-semibold tracking-[-0.02em] text-[#18181b]">
                  {fmtMoney(digest.summary.totalPortfolioFiat, sym, digest.currency)}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] text-[#71717a]">
                  <span>{digest.summary.verifiedTokenCount} quoted</span>
                  <button
                    type="button"
                    onClick={() => setSpamOpen(true)}
                    className="inline-flex items-center gap-1 font-medium text-[#18181b] underline-offset-4 hover:underline"
                  >
                    <ShieldCheck className="h-3.5 w-3.5 text-[#047857]" />
                    <span>
                      {digest.summary.hiddenSpamCount} hidden
                      {digest.summary.unqueriedHoldingsCount > 0
                        ? ` · ${digest.summary.unqueriedHoldingsCount} not queried`
                        : ''}
                    </span>
                  </button>
                </div>
              </div>

              <div className="sm:pl-5">
                <div className="text-[11px] font-medium tracking-[0.02em] text-[#71717a] uppercase">
                  Recent Volume &amp; Fees
                </div>
                <div className="mt-0.5 font-mono-num text-[21px] font-semibold tracking-[-0.02em] text-[#18181b]">
                  {fmtMoney(digest.summary.totalVolumeFiat, sym, digest.currency)}
                </div>
                <div className="mt-0.5 font-mono-num text-[12px] text-[#71717a]">
                  {digest.summary.txParsedCount} tx · Fees{' '}
                  {fmtMoney(digest.summary.totalFeesFiat, sym, digest.currency)}
                </div>
              </div>

              <div className="sm:pl-5">
                <div className="text-[11px] font-medium tracking-[0.02em] text-[#71717a] uppercase">
                  Window Realized Gain ({digest.accountingMethod})
                </div>
                <div className="mt-0.5 font-mono-num text-[21px] font-semibold tracking-[-0.02em] text-[#18181b]">
                  {digest.summary.realizedMatchedCount > 0
                    ? `${(digest.summary.realizedGainLossFiat || 0) > 0 ? '+' : ''}${fmtMoney(digest.summary.realizedGainLossFiat, sym, digest.currency)}`
                    : 'No matched disposals'}
                </div>
                <div className="mt-0.5 flex items-center justify-between gap-2 text-[12px] text-[#71717a]">
                  <span className="truncate">
                    {digest.summary.preWindowDisposalCount > 0
                      ? `${digest.summary.preWindowDisposalCount} prior-window flagged`
                      : 'Matched at settlement'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setProofOpen(true)}
                    className="inline-flex shrink-0 items-center gap-1 font-medium text-[#18181b] underline-offset-4 hover:underline"
                  >
                    <Database className="h-3 w-3" />
                    <span>API Proof ({digest.meta.proofs.length})</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="table-scroll">
            <table className="statement-table">
              <thead>
                <tr>
                  <th scope="col">Date</th>
                  <th scope="col">What Happened</th>
                  <th scope="col" className="text-right">
                    Value Then
                  </th>
                  <th scope="col" className="text-right">
                    Value Today
                  </th>
                  <th scope="col">Cost Basis / Note</th>
                  <th scope="col" className="w-8" aria-label="Details" />
                </tr>
              </thead>
              <tbody>
                {loading && !digest ? (
                  <tr>
                    <td colSpan={6} className="py-16 text-center text-[#71717a]">
                      Reading Solana mainnet history and matching CoinGecko historical timestamps…
                    </td>
                  </tr>
                ) : digest && digest.entries.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-16 text-center text-[#71717a]">
                      {historyDegraded ? (
                        <div className="space-y-2">
                          <div>Solana RPC could not return transaction history for {shortAddr(digest.wallet)}.</div>
                          <button
                            type="button"
                            onClick={() => loadDigest(walletAddress, currency, method, { refresh: true })}
                            className="pressable rounded-md border border-[#d6d3d1] bg-[#ffffff] px-3 py-1.5 text-[12px] font-medium text-[#18181b] hover:bg-[#f4f2ee]"
                          >
                            Retry history lookup
                          </button>
                        </div>
                      ) : (
                        <>No recent confirmed transactions found for {shortAddr(digest.wallet)}. Try one of the live wallets above.</>
                      )}
                    </td>
                  </tr>
                ) : (
                  (digest?.entries || []).map((entry) => (
                    <tr
                      key={entry.signature}
                      data-selected={selectedEntry?.signature === entry.signature ? 'true' : 'false'}
                      onClick={() => setSelectedEntry(entry)}
                      className="ledger-row cursor-pointer"
                    >
                      <td className="whitespace-nowrap font-mono-num text-[12px] text-[#71717a]">
                        {fmtShortDate(entry.timestampIso)}
                      </td>
                      <th scope="row" className="text-left font-normal">
                        <div className="text-[14px] font-medium text-[#18181b]">
                          {entry.plainTitle}
                        </div>
                        <div className="mt-0.5 font-mono-num text-[11px] text-[#71717a]">
                          Fee {fmtMoney(entry.feeFiat, sym, displayedCurrency)}
                        </div>
                      </th>
                      <td className="whitespace-nowrap text-right font-mono-num text-[13px] font-medium text-[#18181b]">
                        {fmtMoney(entry.valueThenFiat, sym, displayedCurrency)}
                      </td>
                      <td className="whitespace-nowrap text-right font-mono-num text-[13px] text-[#52525b]">
                        {fmtMoney(entry.valueTodayFiat, sym, displayedCurrency)}
                        {entry.driftPct !== null && (
                          <div className="text-[11px] text-[#71717a]">
                            {entry.driftPct > 0 ? '+' : ''}
                            {entry.driftPct.toFixed(1)}%
                          </div>
                        )}
                      </td>
                      <td className="text-[12px] text-[#52525b]">{entry.basisNote}</td>
                      <td className="text-right text-[#a1a1aa]">
                        <ChevronRight className="inline h-4 w-4" />
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </main>

      {/* Clean Attribution Footer */}
      <footer className="border-t border-[#e7e5e4] bg-[#faf9f7]">
        <div className="mx-auto flex max-w-[1160px] flex-wrap items-center justify-between gap-3 px-5 py-4 text-[12px] text-[#71717a]">
          <div>
            ClearBasis · Read-only Solana wallet digest &amp; historical cost-basis ledger. Not formal tax advice.
          </div>
          <div className="flex items-center gap-4">
            <a
              href="https://www.coingecko.com/en/api"
              target="_blank"
              rel="noreferrer"
              className="font-medium text-[#18181b] hover:underline"
            >
              Data by CoinGecko API
            </a>
            <a href="/api/health" className="hover:text-[#18181b]">
              /api/health
            </a>
          </div>
        </div>
      </footer>

      <ReceiptDrawer
        entry={selectedEntry}
        currency={displayedCurrency}
        currencySymbol={sym}
        method={displayedMethod}
        onClose={() => setSelectedEntry(null)}
      />

      <SpamDrawer
        open={spamOpen}
        onOpenChange={setSpamOpen}
        verifiedHoldings={digest?.holdings || []}
        hiddenSpamOrDust={digest?.hiddenSpamOrDust || []}
        unqueriedHoldings={digest?.unqueriedHoldings || []}
        currency={displayedCurrency}
        currencySymbol={sym}
      />

      <ProofDrawer
        open={proofOpen}
        onOpenChange={setProofOpen}
        proofs={digest?.meta.proofs || []}
        generatedAt={digest?.meta.generatedAt || null}
      />
    </div>
  );
}

export default App;
