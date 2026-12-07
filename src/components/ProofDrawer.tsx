import * as Dialog from '@radix-ui/react-dialog';
import { ExternalLink, X } from 'lucide-react';
import type { ProofItem } from '../types';

interface ProofDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  proofs: ProofItem[];
  generatedAt: string | null;
  fromWalletCache?: boolean;
  staleFallback?: boolean;
  revalidating?: boolean;
}

export function ProofDrawer({
  open,
  onOpenChange,
  proofs,
  generatedAt,
  fromWalletCache = false,
  staleFallback = false,
  revalidating = false,
}: ProofDrawerProps) {
  const cacheStatusLabel = staleFallback
    ? 'Stale disk snapshot fallback (upstream degraded)'
    : fromWalletCache
      ? revalidating
        ? 'Warm cache hit (refreshing in background)'
        : 'Warm wallet cache hit'
      : 'Live upstream fetch';

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="no-print fixed inset-0 z-40 bg-[#18181b]/25 backdrop-blur-[1px]" />
        <Dialog.Content className="no-print fixed inset-y-0 right-0 z-50 flex w-full max-w-[520px] flex-col border-l border-[#e7e5e4] bg-[#ffffff] text-[#18181b] shadow-2xl">
          <div className="flex items-start justify-between gap-4 border-b border-[#e7e5e4] px-6 py-5">
            <div>
              <Dialog.Title className="m-0 text-[17px] font-semibold tracking-[-0.02em]">
                Live Data &amp; CoinGecko API Proof
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-[13px] text-[#71717a]">
                Upstream Solana mainnet RPC calls and CoinGecko price endpoints that produced this statement snapshot.
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close API proof drawer"
                className="pressable rounded-md border border-[#e7e5e4] p-1.5 text-[#52525b] hover:bg-[#f4f2ee]"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="flex-1 overflow-y-auto px-6 py-5">
            <div className="mb-4 rounded-md border border-[#e7e5e4] bg-[#faf9f7] px-3.5 py-2.5 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#71717a]">Response source</span>
                <span className={`font-medium ${staleFallback ? 'text-[#b91c1c]' : 'text-[#18181b]'}`}>
                  {cacheStatusLabel}
                </span>
              </div>
              {generatedAt && (
                <div className="mt-1 flex items-center justify-between gap-2">
                  <span className="text-[#71717a]">Snapshot generated</span>
                  <span className="font-mono-num text-[#18181b]">
                    {new Date(generatedAt).toUTCString().replace('GMT', 'UTC')}
                  </span>
                </div>
              )}
            </div>

            <div className="divide-y divide-[#e7e5e4] border-y border-[#e7e5e4]">
              {proofs.map((p, idx) => (
                <div key={`${p.provider}-${p.endpoint}-${idx}`} className="py-3 text-[12px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[#18181b]">{p.provider}</span>
                    <span className="font-mono-num text-[#52525b]">
                      HTTP {p.status} · {p.staleFallback ? 'stale fallback' : p.cached ? 'cached' : `${p.latencyMs}ms`}
                    </span>
                  </div>
                  <div className="mt-1 break-all font-mono-num text-[11px] text-[#71717a]">
                    {p.endpoint}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between border-t border-[#e7e5e4] px-6 py-3.5 text-[12px] text-[#71717a]">
            <span>API keys stay on the server proxy.</span>
            <a
              href="https://www.coingecko.com/en/api"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-medium text-[#18181b] hover:underline"
            >
              <span>Data by CoinGecko API</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
