import * as Dialog from '@radix-ui/react-dialog';
import { ArrowDownLeft, ArrowUpRight, ExternalLink, X } from 'lucide-react';
import type { AccountingMethod, FiatCode, LedgerEntry } from '../types';

interface ReceiptDrawerProps {
  entry: LedgerEntry | null;
  currency: FiatCode;
  currencySymbol: string;
  method: AccountingMethod;
  onClose: () => void;
}

function fmtMoney(val: number | null, sym: string, fiat: FiatCode, unitPrice = false) {
  if (val === null || !Number.isFinite(val)) return 'Unpriced';
  const sign = val < 0 ? '−' : '';
  const abs = Math.abs(val);
  if (unitPrice && abs > 0 && abs < 0.01) {
    return `${sign}${sym}${abs.toFixed(6).replace(/0+$/, '')}`;
  }
  const digits = fiat === 'JPY' ? 0 : abs > 0 && abs < 0.01 ? 4 : 2;
  return `${sign}${sym}${abs.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

export function ReceiptDrawer({
  entry,
  currency,
  currencySymbol,
  method,
  onClose,
}: ReceiptDrawerProps) {
  return (
    <Dialog.Root open={Boolean(entry)} onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-[#18181b]/25 backdrop-blur-[1px]" />
        <Dialog.Content className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[480px] flex-col border-l border-[#e7e5e4] bg-[#ffffff] text-[#18181b] shadow-2xl">
          {entry && (
            <>
              <div className="flex items-start justify-between gap-4 border-b border-[#e7e5e4] px-6 py-5">
                <div>
                  <Dialog.Title className="m-0 text-[17px] font-semibold tracking-[-0.02em] text-[#18181b]">
                    {entry.plainTitle}
                  </Dialog.Title>
                  <Dialog.Description className="mt-1 font-mono-num text-[12px] text-[#71717a]">
                    {entry.timestampIso
                      ? new Date(entry.timestampIso).toUTCString().replace('GMT', 'UTC')
                      : 'Confirmed on Solana mainnet'}
                  </Dialog.Description>
                </div>
                <Dialog.Close asChild>
                  <button
                    type="button"
                    aria-label="Close receipt"
                    className="pressable rounded-md border border-[#e7e5e4] p-1.5 text-[#52525b] hover:bg-[#f4f2ee] hover:text-[#18181b]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </Dialog.Close>
              </div>

              <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
                {/* Headline Fiat Valuation */}
                <div className="grid grid-cols-2 gap-4 border-b border-[#e7e5e4] pb-5">
                  <div>
                    <div className="text-[12px] text-[#71717a]">Value at transaction time</div>
                    <div className="mt-1 font-mono-num text-[22px] font-semibold tracking-[-0.02em] text-[#18181b]">
                      {fmtMoney(entry.valueThenFiat, currencySymbol, currency)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[12px] text-[#71717a]">Value today ({currency})</div>
                    <div className="mt-1 font-mono-num text-[22px] font-semibold tracking-[-0.02em] text-[#18181b]">
                      {fmtMoney(entry.valueTodayFiat, currencySymbol, currency)}
                    </div>
                    {entry.driftPct !== null && (
                      <div className="mt-0.5 font-mono-num text-[12px] text-[#52525b]">
                        {entry.driftPct > 0 ? '+' : ''}
                        {entry.driftPct.toFixed(2)}% since settlement
                      </div>
                    )}
                  </div>
                </div>

                {/* Movement Legs + Historical Price Proof */}
                <section>
                  <h3 className="m-0 mb-3 text-[13px] font-semibold text-[#18181b]">
                    Movement &amp; historical price match
                  </h3>
                  {entry.inflows.length === 0 && entry.outflows.length === 0 ? (
                    <p className="m-0 text-[13px] text-[#52525b]">
                      No SOL or token balance changed for this wallet. Only the Solana network fee was paid.
                    </p>
                  ) : (
                    <div className="divide-y divide-[#e7e5e4] border-y border-[#e7e5e4]">
                      {[...entry.outflows, ...entry.inflows].map((leg, i) => (
                        <div key={`${leg.mint}-${leg.direction}-${i}`} className="py-3">
                          <div className="flex items-baseline justify-between gap-2">
                            <div className="flex items-center gap-1.5 text-[13px] font-medium text-[#18181b]">
                              {leg.direction === 'IN' ? (
                                <ArrowDownLeft className="h-3.5 w-3.5 text-[#047857]" />
                              ) : (
                                <ArrowUpRight className="h-3.5 w-3.5 text-[#52525b]" />
                              )}
                              <span>
                                {leg.direction === 'IN' ? 'Received' : 'Sent'}{' '}
                                <span className="font-mono-num">
                                  {leg.amount.toLocaleString('en-US', { maximumFractionDigits: 6 })}{' '}
                                  {leg.symbol}
                                </span>
                              </span>
                            </div>
                            <span className="font-mono-num text-[13px] font-medium text-[#18181b]">
                              {fmtMoney(leg.valueThenFiat, currencySymbol, currency)}
                            </span>
                          </div>

                          <div className="mt-1.5 space-y-0.5 pl-5 text-[12px] text-[#71717a]">
                            {leg.pricingStatus === 'VERIFIED_HISTORICAL' ? (
                              <>
                                <div>
                                  Historical unit price:{' '}
                                  <span className="font-mono-num text-[#18181b]">
                                    {fmtMoney(leg.historicalPriceFiat, currencySymbol, currency, true)}
                                  </span>{' '}
                                  ({leg.timestampDeltaMinutes} min from block time)
                                </div>
                                <div className="truncate">Source: {leg.priceSource}</div>
                              </>
                            ) : (
                              <div>
                                Historical CoinGecko price unavailable for this token — excluded from cost basis totals.
                              </div>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Accounting & Tax Breakdown */}
                <section>
                  <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-[#18181b]">
                    Tax &amp; cost-basis summary ({method})
                  </h3>
                  <dl className="m-0 space-y-2 text-[13px]">
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-[#71717a]">Status</dt>
                      <dd className="m-0 font-medium text-[#18181b]">{entry.basisNote}</dd>
                    </div>
                    {entry.proceedsFiat !== null && (
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="text-[#71717a]">Total disposal value</dt>
                        <dd className="m-0 font-mono-num text-[#18181b]">
                          {fmtMoney(entry.proceedsFiat, currencySymbol, currency)}
                        </dd>
                      </div>
                    )}
                    {entry.matchedProceedsFiat !== null && (
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="text-[#71717a]">Matched proceeds</dt>
                        <dd className="m-0 font-mono-num text-[#18181b]">
                          {fmtMoney(entry.matchedProceedsFiat, currencySymbol, currency)}
                        </dd>
                      </div>
                    )}
                    {entry.costBasisFiat !== null && (
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="text-[#71717a]">Matched cost basis</dt>
                        <dd className="m-0 font-mono-num text-[#18181b]">
                          {fmtMoney(entry.costBasisFiat, currencySymbol, currency)}
                        </dd>
                      </div>
                    )}
                    {entry.realizedGainLossFiat !== null && (
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="text-[#71717a]">Realized gain / loss</dt>
                        <dd className="m-0 font-mono-num font-semibold text-[#18181b]">
                          {entry.realizedGainLossFiat > 0 ? '+' : ''}
                          {fmtMoney(entry.realizedGainLossFiat, currencySymbol, currency)}
                        </dd>
                      </div>
                    )}
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-[#71717a]">Solana network fee</dt>
                      <dd className="m-0 font-mono-num text-[#52525b]">
                        {fmtMoney(entry.feeFiat, currencySymbol, currency)} ({entry.feeSol.toFixed(6)} SOL)
                      </dd>
                    </div>
                  </dl>
                </section>

                {/* On-Chain Reference */}
                <div className="border-t border-[#e7e5e4] pt-4 text-[12px] text-[#71717a]">
                  <div className="mb-1">Transaction signature</div>
                  <div className="break-all font-mono-num text-[11px] text-[#52525b]">
                    {entry.signature}
                  </div>
                  <a
                    href={`https://solscan.io/tx/${entry.signature}`}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-2.5 inline-flex items-center gap-1 font-medium text-[#18181b] underline-offset-4 hover:underline"
                  >
                    <span>Verify on Solscan</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
