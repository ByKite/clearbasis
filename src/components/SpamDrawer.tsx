import * as Dialog from '@radix-ui/react-dialog';
import { ShieldCheck, X } from 'lucide-react';
import type { FiatCode, HoldingRow } from '../types';

interface SpamDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  verifiedHoldings: HoldingRow[];
  hiddenSpamOrDust: HoldingRow[];
  unqueriedHoldings: HoldingRow[];
  currency: FiatCode;
  currencySymbol: string;
}

function fmtMoney(val: number | null, sym: string, fiat: FiatCode) {
  if (val === null || !Number.isFinite(val)) return '—';
  const digits = fiat === 'JPY' ? 0 : 2;
  return `${sym}${val.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

export function SpamDrawer({
  open,
  onOpenChange,
  verifiedHoldings,
  hiddenSpamOrDust,
  unqueriedHoldings,
  currency,
  currencySymbol,
}: SpamDrawerProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="no-print fixed inset-0 z-40 bg-[#18181b]/25 backdrop-blur-[1px]" />
        <Dialog.Content className="no-print fixed inset-y-0 right-0 z-50 flex w-full max-w-[500px] flex-col border-l border-[#e7e5e4] bg-[#ffffff] text-[#18181b] shadow-2xl">
          <div className="flex items-start justify-between gap-4 border-b border-[#e7e5e4] px-6 py-5">
            <div>
              <Dialog.Title className="m-0 text-[17px] font-semibold tracking-[-0.02em]">
                Balances &amp; Filter Breakdown
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-[13px] text-[#71717a]">
                {verifiedHoldings.length} quoted · {hiddenSpamOrDust.length} unpriced or sub-$1 dust hidden
                {unqueriedHoldings.length > 0
                  ? ` · ${unqueriedHoldings.length} beyond 90-token batch cap`
                  : ''}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close balances drawer"
                className="pressable rounded-md border border-[#e7e5e4] p-1.5 text-[#52525b] hover:bg-[#f4f2ee]"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
            <section>
              <h3 className="m-0 mb-2.5 flex items-center gap-1.5 text-[13px] font-semibold text-[#18181b]">
                <ShieldCheck className="h-4 w-4 text-[#047857]" />
                <span>Quoted balances ({verifiedHoldings.length})</span>
              </h3>
              <div className="divide-y divide-[#e7e5e4] border-y border-[#e7e5e4]">
                {verifiedHoldings.map((h) => (
                  <div key={h.mint} className="flex items-baseline justify-between gap-3 py-2.5 text-[13px]">
                    <div className="min-w-0">
                      <div className="font-medium text-[#18181b]">{h.symbol}</div>
                      <div className="truncate text-[12px] text-[#71717a]">{h.name}</div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="font-mono-num font-medium text-[#18181b]">
                        {fmtMoney(h.valueFiat, currencySymbol, currency)}
                      </div>
                      <div className="font-mono-num text-[11px] text-[#71717a]">
                        {h.amount.toLocaleString('en-US', { maximumFractionDigits: 4 })} {h.symbol}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section>
              <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-[#18181b]">
                Hidden unpriced, spam &amp; dust tokens ({hiddenSpamOrDust.length})
              </h3>
              {hiddenSpamOrDust.length === 0 ? (
                <p className="m-0 text-[13px] text-[#71717a]">
                  No unpriced, spam, or sub-$1 dust tokens were found among queried balances.
                </p>
              ) : (
                <div className="divide-y divide-[#e7e5e4] border-y border-[#e7e5e4]">
                  {hiddenSpamOrDust.slice(0, 60).map((h) => (
                    <div key={h.mint} className="flex items-baseline justify-between gap-3 py-2 text-[12px]">
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[#52525b]">{h.symbol}</div>
                        <div className="truncate text-[11px] text-[#71717a]">{h.filterReason}</div>
                      </div>
                      <div className="shrink-0 font-mono-num text-[#71717a]">
                        {h.amount.toLocaleString('en-US', { maximumFractionDigits: 2 })}
                      </div>
                    </div>
                  ))}
                  {hiddenSpamOrDust.length > 60 && (
                    <div className="py-2.5 text-[12px] text-[#71717a]">
                      Showing first 60 of {hiddenSpamOrDust.length} hidden tokens.
                    </div>
                  )}
                </div>
              )}
            </section>

            {unqueriedHoldings.length > 0 && (
              <section>
                <h3 className="m-0 mb-2 text-[13px] font-semibold text-[#18181b]">
                  Not queried — beyond 90-token batch cap ({unqueriedHoldings.length})
                </h3>
                <p className="m-0 mb-2.5 text-[12px] text-[#71717a]">
                  ClearBasis quotes all recent-transaction mints plus up to 90 wallet holdings per request to respect public API rate limits. Remaining token accounts are separated here rather than labeled as spam and are excluded from the quoted balance total.
                </p>
                <div className="divide-y divide-[#e7e5e4] border-y border-[#e7e5e4]">
                  {unqueriedHoldings.slice(0, 20).map((h) => (
                    <div key={h.mint} className="flex items-baseline justify-between gap-3 py-2 text-[12px]">
                      <div className="min-w-0">
                        <div className="truncate font-mono-num text-[#52525b]">{h.symbol}</div>
                        <div className="truncate text-[11px] text-[#71717a]">{h.filterReason}</div>
                      </div>
                      <div className="shrink-0 font-mono-num text-[#71717a]">
                        {h.amount.toLocaleString('en-US', { maximumFractionDigits: 2 })}
                      </div>
                    </div>
                  ))}
                  {unqueriedHoldings.length > 20 && (
                    <div className="py-2 text-[12px] text-[#71717a]">
                      Showing first 20 of {unqueriedHoldings.length} unqueried accounts.
                    </div>
                  )}
                </div>
              </section>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
