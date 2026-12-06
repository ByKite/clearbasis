# ClearBasis

Plain-English Solana wallet statements, historical timestamp valuation, and reconciliation CSV exports powered by live CoinGecko API data.

Live demo: [https://clearbasis.thecode.blog](https://clearbasis.thecode.blog)

![ClearBasis wallet statement view](docs/desktop-statement.png)

## Why ClearBasis exists

Solana wallets are fast to use and painful to reconcile. Block explorers show raw instruction logs, hundreds of unpriced or dust token accounts, and today's spot balances instead of what each swap was worth in your home currency when it actually settled.

ClearBasis turns any public Solana address into a clean recent-activity statement (up to 14 confirmed transactions per window) without requiring wallet login, account creation, or seed phrases.

## What it does

- **Plain-English activity ledger**: Translates recent confirmed Solana mainnet transactions (including Solana Transaction Version 1 and Token-2022 accounts) into readable rows such as `Swapped 2,991,783.66 MeatProxy → 0.55621 SOL`, separating network fees from principal amounts.
- **Historical timestamp valuation**: Matches each transaction block timestamp against CoinGecko historical price series and shows both value at settlement and value today alongside the exact minute offset and Solscan link.
- **Honest FIFO and Average Cost reconciliation**: Tracks in-window swap lots under `FIFO` or `AVG`, seeds unknown-cost pre-window opening balances from live ending holdings, keeps ordinary `SEND`/`RECEIVE` transfers separate from taxable swaps (`TRANSFER_IN` / `TRANSFER_OUT`), and excludes tokens that lack CoinGecko historical pricing (`UNPRICED`).
- **Balance noise filter with transparent scope**: Separates quoted balances from suspicious phishing labels, unpriced mints, and sub-`$1.00` dust. On wallets holding more than 90 SPL token accounts (such as `toly.sol`), tokens beyond the 90-token live quote batch cap are listed in a dedicated "Not queried" section instead of being mislabeled as spam.
- **Multi-currency statements and reconciliation CSV**: Converts statements live across `USD`, `EUR`, `GBP`, `JPY`, and `SGD`, and downloads RFC-4180 formula-safe CSV files preserving multi-leg assets and separating `Total Disposal Value` from `Matched Proceeds` so every matched row reconciles cleanly.

![ClearBasis transaction receipt drawer with CoinGecko timestamp proof](docs/desktop-receipt.png)

## How CoinGecko API is used

All CoinGecko requests run on the Node.js server using `x-cg-pro-api-key` (or `x-cg-demo-api-key`). The key never enters browser bundles or public API responses.

| CoinGecko endpoint | Role in ClearBasis |
| --- | --- |
| `GET /simple/price` | Live multi-fiat conversion rates (`USD`, `EUR`, `GBP`, `JPY`, `SGD`) and native `SOL` price |
| `GET /onchain/networks/solana/tokens/multi/{addresses}` | Batch live USD prices, token metadata, and pool addresses for transaction mints plus up to 90 wallet holdings |
| `GET /coins/{id}/market_chart/range` | Historical price series matched to each transaction's `blockTime` |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour` | Hourly OHLCV historical lookup (`token=base` / `token=quote`) for long-tail SPL tokens without a CoinGecko coin ID |

When a 1-to-1 swap pairs a CoinGecko-priced long-tail SPL token with a liquid benchmark asset (`SOL`, `USDC`, `USDT`, `JUP`, `WIF`, `BONK`, `RAY`, `JitoSOL`, `mSOL`), execution value refines to the liquid counter-leg's timestamp valuation so intra-hour round trips reflect real execution gains. Any token missing CoinGecko historical pricing stays strictly `UNPRICED` and is excluded from cost-basis totals.

Data by [CoinGecko API](https://www.coingecko.com/en/api).

## How Solana is used

- **Mainnet read layer (`lib/solana.mjs`)**: Connects directly to Solana mainnet via dual-RPC failover (`solana-rpc.publicnode.com` primary, `api.mainnet-beta.solana.com` fallback) using `getBalance`, `getTokenAccountsByOwner` (both classic SPL Token and Token-2022 programs), `getSignaturesForAddress`, and paced `getTransaction` calls with `maxSupportedTransactionVersion: 1`.
- **Exact balance delta parser**: Computes net per-mint inflows and outflows from `preBalances` / `postBalances` and `preTokenBalances` / `postTokenBalances`, isolates fee-payer lamport fees from SOL principal transfers, classifies swaps vs. plain transfers, and links every receipt row straight to its on-chain signature on Solscan.
- **Optional browser wallet connect**: Users can paste any Base58 Solana address directly or click `Connect` to read their active Phantom / injected Solana wallet public key (strictly read-only, zero transaction signing).

## Project layout

```text
.
├── server.mjs               # Hono HTTP server, API routes, 3-min wallet cache, static SPA hosting
├── lib/
│   ├── coingecko.mjs        # Server-side CoinGecko client, rate cache, phishing heuristics
│   ├── solana.mjs           # Dual-RPC Solana mainnet reader and v1 transaction delta parser
│   └── ledger.mjs           # Pure FIFO / Average Cost engine, balance classifier, CSV builder
├── src/
│   ├── App.tsx              # Statement workspace, currency/method switches, wallet lookup
│   └── components/          # Radix UI drawers for Receipt Proof, Filter Breakdown, and API Proof
├── test/ledger.test.mjs     # 8 unit and live integration tests (node:test)
├── Dockerfile               # Multi-stage Node 22 container
└── docker-compose.yml       # Loopback container config
```

## Running locally

Prerequisites: Node.js 22+ and a CoinGecko Pro/Analyst or Demo API key.

```bash
cp .env.example .env
# Add your COINGECKO_API_KEY inside .env
npm install
npm run check
npm test
```

Run the API server and Vite frontend in two terminals during development:

```bash
# Terminal 1 — Hono API server on http://127.0.0.1:8443
npm run dev:server

# Terminal 2 — Vite dev server on http://localhost:5174 (proxies /api -> 8443)
npm run dev:web
```

Or run the single-process production build on port `8443`:

```bash
npm run build
npm start
```

## API routes

- `GET /api/health` — Service status, supported currencies, and CoinGecko cache metrics (no secrets returned)
- `GET /api/samples` — Curated live public Solana wallets for zero-setup exploration
- `GET /api/wallet/:address/digest?currency=USD&method=FIFO` — Plain-English statement, quoted holdings, hidden/unqueried breakdown, FIFO/AVG ledger, and live CoinGecko/RPC proof log
- `GET /api/wallet/:address/export.csv?currency=USD&method=FIFO` — Downloadable reconciliation CSV with multi-leg preservation and formula-injection neutralization

## Scope and limitations

- ClearBasis inspects recent confirmed mainnet activity (up to 14 transactions per statement window) rather than full multi-year archive indexing. Pre-window balances are seeded with unknown cost basis so prior holdings are flagged (`PRE_WINDOW_HOLDING` or `PARTIAL_WINDOW`) instead of assumed to have `$0` cost.
- Plain `SEND` and `RECEIVE` transfers are labeled for manual review (`TRANSFER_OUT` / `TRANSFER_IN`) because on-chain data alone cannot confirm whether an external wallet belongs to the same owner.
- ClearBasis is a read-only reconciliation tool and does not constitute formal tax advice.

## License

MIT — see [LICENSE](LICENSE).
