# ClearBasis

ClearBasis turns any public Solana wallet address or `.sol` domain into a readable recent-activity statement with historical timestamp valuation, FIFO and Average Cost reconciliation, and formula-safe CSV exports powered by live CoinGecko API data.

Live app: [https://clearbasis.thecode.blog](https://clearbasis.thecode.blog)

![ClearBasis desktop wallet statement](docs/desktop-statement.png)

## Why ClearBasis exists

Solana block explorers show raw signatures, token decimals, hundreds of dust or spam mints, and today's spot prices. When someone wants to know what a swap was worth in USD, EUR, GBP, JPY, or SGD at the moment it settled, or whether a recent round trip made or lost money, they have to cross-reference timestamps and historical prices by hand.

ClearBasis answers those questions on a single page with no login, no account creation, and no wallet signing. Paste any Base58 Solana address or `.sol` name (such as `toly.sol`) to inspect up to 14 confirmed recent mainnet transactions in plain language.

## Core capabilities

ClearBasis translates Solana Transaction Version 0 and Version 1 activity, including Address Lookup Table (ALT) accounts and Token-2022 holdings, into rows such as `Swapped 6,764,015.89 SUZY -> 0.4883 SOL`. Network fees stay separate from trade principal, protocol venues (`Jupiter`, `Raydium`, `Orca`, `Meteora`, `Pump.fun`, `Stake Program`, `System Program`) are identified from on-chain program IDs, and tiny sub-`0.002 SOL` rent or tip legs stay out of swap headlines while remaining visible in the receipt drawer and CSV export.

Each transaction matches its block timestamp against CoinGecko historical price series. Clicking any row opens a receipt drawer with a plain-English summary, value at settlement, value today, minute offset from block time, matched proceeds, cost basis, realized gain or loss, and buttons to copy a plain-text receipt, copy a shareable deep link (`?wallet=...&currency=...&method=...&tx=...`), or inspect the signature on Solscan. Statements also support browser print-to-PDF formatting and a compact two-line mobile layout with zero horizontal scrolling.

The accounting engine tracks in-window swap lots under `FIFO` and `AVG` (Average Cost) and follows four accounting rules:

1. Tokens without CoinGecko historical pricing stay marked `UNPRICED` and stay out of realized totals. ClearBasis never backfills historical prices from current spot rates or assumes a `$0` cost basis.
2. ClearBasis seeds pre-window holdings from current balances with unknown cost basis, so earlier holdings appear as `PRE_WINDOW_HOLDING` or `PARTIAL_WINDOW`. If SPL or Token-2022 holding lookups fail on RPC, lot matching for affected tokens pauses as `HOLDINGS_UNAVAILABLE`.
3. Plain `SEND` and `RECEIVE` transfers stay labeled `TRANSFER_OUT` and `TRANSFER_IN` for manual verification instead of being treated as taxable disposals.
4. Every matched row satisfies the exact display and CSV identity `matchedProceedsFiat - costBasisFiat === realizedGainLossFiat` at unified per-row display precision (2 decimals for standard currencies, 0 for `JPY`, and 4 for amounts under `0.01`).

Wallet balance screening filters phishing names, unpriced tokens, and sub-`$1.00` dust into a collapsible breakdown drawer. Before applying the 90-token live quote batch cap, ClearBasis prioritizes known Solana blue-chip mints (`SOL`, `USDC`, `USDT`, `JUP`, `BONK`, `WIF`, `JitoSOL`, `mSOL`, `RAY`, `ORCA`, `PYUSD`, `USDS`, `CLOUD`, `KMNO`, `HNT`, `POPCAT`), then active transaction mints, then deterministic program and balance order. Any remaining accounts above the 90-token cap appear in a separate "Not queried" group with a partial-coverage label.

![ClearBasis natural-language receipt drawer with CoinGecko timestamp proof](docs/desktop-receipt.png)

<p align="center">
  <img src="docs/mobile-statement.png" alt="ClearBasis mobile wallet statement at 390px viewport" width="320" />
</p>

## How CoinGecko API is used

All CoinGecko calls run on the Node.js and Hono server using `x-cg-pro-api-key` (or `x-cg-demo-api-key` when `COINGECKO_TIER=demo`). The API key never reaches browser bundles or public API responses.

| CoinGecko endpoint | Role in ClearBasis |
| --- | --- |
| `GET /simple/price` | Live multi-currency conversion (`USD`, `EUR`, `GBP`, `JPY`, `SGD`) and native `SOL` price |
| `GET /onchain/networks/solana/tokens/multi/{addresses}` | Batch live USD prices, metadata, and top pool addresses for active transaction mints plus up to 90 prioritized wallet holdings (falls back to `GET /simple/token_price/solana` in `COINGECKO_TIER=demo` mode) |
| `GET /coins/{id}/market_chart/range` | Historical price series matched to each transaction's `blockTime` for mapped CoinGecko assets |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour` | Hourly OHLCV historical lookup (`limit=168`, 6-hour max delta) for long-tail SPL tokens within a 7-day window |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/day` | Automatic daily OHLCV backfill (`limit=180`, 36-hour max delta, labeled `daily OHLCV`) when a wallet's 14-transaction window spans more than 7 days |

When a 1-to-1 swap pairs a CoinGecko-priced long-tail SPL token with a liquid benchmark asset (`SOL`, `USDC`, `USDT`, `JUP`, `WIF`, `BONK`, `RAY`, `ORCA`, `JitoSOL`, `mSOL`, `PYUSD`, `USDS`, `CLOUD`, `KMNO`, `HNT`, `POPCAT`), execution value refines to the liquid counter-leg's timestamp valuation so intra-hour round trips reflect real trade gains and losses.

Data by [CoinGecko API](https://www.coingecko.com/en/api).

## How Solana is used

The server connects directly to Solana Mainnet in `lib/solana.mjs` using dual-RPC failover (`solana-rpc.publicnode.com` primary, `api.mainnet-beta.solana.com` fallback) across `getBalance`, `getTokenAccountsByOwner` (classic SPL Token and Token-2022), `getSignaturesForAddress`, `getAccountInfo`, and paced `getTransaction` calls with `maxSupportedTransactionVersion: 1`.

Domain lookups for `.sol` names run directly on-chain without any third-party proxy. ClearBasis derives the SPL Name Service program-derived address for the `.sol` root authority (`namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX`), reads the 96-byte account header via `getAccountInfo`, extracts the owner public key, and caches valid resolutions for 10 minutes.

Transaction parsing concatenates static message `accountKeys` with `meta.loadedAddresses.writable` and `meta.loadedAddresses.readonly` so versioned transactions using Address Lookup Tables resolve account indices and protocol venues accurately. Users can also click `Connect` to read their active Phantom or injected Solana wallet address in read-only mode with zero signing requests.

## Caching, resilience, and free-tier continuity

At startup, ClearBasis pre-warms its three curated public wallets asynchronously in the background and keeps them fresh on a 2-minute stale-while-revalidate cycle. Concurrent requests for the same wallet coalesce into a single upstream fetch. Resolved wallet bundles persist to disk (`SNAPSHOT_CACHE_PATH`, mounted to Docker volume `clearbasis-cache:/data`) with a 7-day ceiling; if upstream RPC or CoinGecko experiences temporary rate limits, the server can serve the last saved snapshot labeled `staleFallback: true` instead of failing with a blank screen. Warm cache lookups return in roughly 20 to 30 ms on the host.

After a hackathon or paid trial ends, setting `COINGECKO_TIER=demo` with a free CoinGecko Demo API key keeps live spot valuation, five-currency conversion, `/simple/token_price/solana` holding quotes, and `/coins/{id}/market_chart/range` history operational, while unmapped on-chain pool tokens stay transparently marked `UNPRICED`.

## Project structure

```text
.
├── server.mjs               # Hono HTTP server, boot warmup, SWR cache, disk snapshots, API routes
├── lib/
│   ├── coingecko.mjs        # Server-side CoinGecko client, adaptive hourly/daily OHLCV, demo fallback
│   ├── solana.mjs           # Dual-RPC mainnet reader, on-chain .sol SNS PDA resolver, v0/v1 ALT parser
│   └── ledger.mjs           # Pure FIFO/AVG engine, reconciled precision, balance classifier, CSV builder
├── src/
│   ├── App.tsx              # Statement workspace, URL deep links, 3-way filter, responsive mobile rows
│   ├── index.css            # Paper-ledger theme and @media print statement rules
│   └── components/          # Radix Dialog drawers for Receipt, Filter Breakdown, and API Proof
├── test/ledger.test.mjs     # 17 unit and live integration tests (node:test)
├── docs/                    # Desktop statement, realized receipt drawer, and mobile screenshots
├── Dockerfile               # Multi-stage Node 22 Alpine container
└── docker-compose.yml       # Loopback port 8443 + persistent snapshot volume
```

## Running locally

Prerequisites: Node.js 22+ and a CoinGecko Pro, Analyst, or Demo API key.

```bash
cp .env.example .env
# Set COINGECKO_API_KEY inside .env (optional: COINGECKO_TIER=demo for free Demo keys)
npm install
npm run check
npm test
```

Run the API server and Vite frontend in two terminals during development:

```bash
# Terminal 1: Hono API server on http://127.0.0.1:8443
npm run dev:server

# Terminal 2: Vite dev server on http://localhost:5174 (proxies /api -> 8443)
npm run dev:web
```

Or build and serve the single-process production bundle on port `8443`:

```bash
npm run build
npm start
```

## API routes

- `GET /api/health`: Service version (`1.2.0`), warmup state, cache metrics, SNS capability flag, and CoinGecko counters (no secrets returned)
- `GET /api/samples`: Curated public Solana wallets for instant exploration
- `GET /api/wallet/:address/digest?currency=USD&method=FIFO`: Accepts a Base58 address or `.sol` domain and returns the statement summary, prioritized holdings, filtered/unqueried breakdown, FIFO/AVG ledger, and CoinGecko/RPC proof log
- `GET /api/wallet/:address/export.csv?currency=USD&method=FIFO`: Downloads an RFC-4180 formula-safe reconciliation CSV with `Venue` and `Data Integrity` columns, multi-leg preservation, and explicit degradation notices when RPC data is partial

## Scope and limitations

ClearBasis inspects recent confirmed mainnet activity (up to 14 transactions per window) instead of full multi-year archive indexing. Prior holdings appear as `PRE_WINDOW_HOLDING` or `PARTIAL_WINDOW` because cost basis before the window is unknown. Plain transfers stay labeled `TRANSFER_OUT` or `TRANSFER_IN` because on-chain data alone cannot confirm whether a destination wallet belongs to the same owner. ClearBasis is a read-only reconciliation tool and does not constitute formal tax or legal advice.

## License

MIT. See [LICENSE](LICENSE).
