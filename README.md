# ClearBasis

Plain-English Solana wallet statements, historical timestamp valuation, and tax-ready cost basis exports powered by live CoinGecko API data.

Live demo: [https://clearbasis.thecode.blog](https://clearbasis.thecode.blog)

![ClearBasis wallet statement view](docs/desktop-statement.png)

## Why ClearBasis exists

Solana wallets are fast to use and painful to reconcile. Block explorers show raw instruction logs, hundreds of unsolicited spam airdrops, and current token balances instead of what each swap was worth in your home currency when it actually settled.

ClearBasis turns any public Solana address into a readable monthly statement without requiring wallet login, account creation, or seed phrases.

## What it does

- **Plain-English activity ledger**: Parses recent confirmed Solana mainnet transactions (including Solana Transaction Version 1 and Token-2022 accounts) into clear statements such as `Swapped 1.3929 SOL → 8,975,350.99 MeatProxy`, with network fees separated cleanly from principal amounts.
- **Historical timestamp pricing**: Matches each transaction block timestamp against CoinGecko historical price series (`/coins/{id}/market_chart/range` for major Solana assets and `/onchain/networks/solana/pools/{pool}/ohlcv/hour` for long-tail SPL tokens) and displays the exact minute delta alongside today's value.
- **Benchmark counter-leg valuation**: For 1-to-1 swaps pairing a long-tail SPL token with a liquid CoinGecko benchmark asset (`SOL`, `USDC`, `USDT`, `JUP`, `WIF`, `BONK`, `RAY`, `JitoSOL`, `mSOL`), execution cost basis and disposal proceeds anchor to the liquid counter-leg's timestamp value rather than flat hourly pool candles.
- **FIFO and Average Cost accounting**: Switches live between strict FIFO and Average Cost lot tracking, and labels disposals acquired before the scanned window as `PRE_WINDOW_HOLDING` or `PARTIAL_WINDOW` instead of fabricating a `$0` cost basis.
- **Automatic spam and dust filtering**: Separates verified holdings from unsolicited phishing airdrops, homoglyph symbols, unpriced mints, and balances below `$1.00`. On public wallets like `toly.sol`, over 1,100 dust and spam token accounts are tucked into a dedicated inspection drawer.
- **Multi-currency statements and tax CSV export**: Converts statements live across `USD`, `EUR`, `GBP`, `JPY`, and `SGD` via CoinGecko `/simple/price`, and exports RFC-4180 formula-safe CSV files compatible with tax tools.

![ClearBasis transaction receipt drawer with CoinGecko timestamp proof](docs/desktop-receipt.png)

## CoinGecko API integration

All CoinGecko requests run on the Node.js server using `x-cg-pro-api-key` (or `x-cg-demo-api-key`). The API key never enters browser bundles or client responses.

| CoinGecko endpoint | Role in ClearBasis |
| --- | --- |
| `GET /simple/price` | Live multi-fiat conversion rates (`USD`, `EUR`, `GBP`, `JPY`, `SGD`) and native `SOL` pricing |
| `GET /onchain/networks/solana/tokens/multi/{addresses}` | Batch live USD prices, verified metadata, and pool addresses for SPL and Token-2022 holdings |
| `GET /coins/{id}/market_chart/range` | Historical price series matched to each transaction's `blockTime` |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour` | Hourly OHLCV fallback (`token=base` / `token=quote`) for long-tail tokens without a CoinGecko coin ID |

Data by [CoinGecko API](https://www.coingecko.com/en/api).

## Project layout

```text
.
├── server.mjs               # Hono HTTP server, API routes, cache, and static SPA hosting
├── lib/
│   ├── coingecko.mjs        # Server-side CoinGecko Analyst client, rate cache, spam heuristics
│   ├── solana.mjs           # Dual-RPC Solana mainnet reader and v1 transaction delta parser
│   └── ledger.mjs           # Pure FIFO / Average Cost engine, spam classifier, and CSV builder
├── src/
│   ├── App.tsx              # Statement workspace, currency/method switches, wallet lookup
│   └── components/          # Radix UI drawers for Receipt Proof, Spam Filter, and API Proof
├── test/ledger.test.mjs     # 7 unit and live integration tests (node:test)
├── Dockerfile               # Multi-stage Node 22 container
└── docker-compose.yml       # Local loopback deployment config
```

## Running locally

Prerequisites: Node.js 22+ and a CoinGecko Pro/Analyst or Demo API key.

```bash
cp .env.example .env
# Add your COINGECKO_API_KEY inside .env
npm install
npm run check
npm test
npm run dev
```

Open `http://localhost:5173` during development, or run the production server on port `8443` with `npm run build && npm start`.

## API routes

- `GET /api/health` — Service status, supported currencies, and CoinGecko cache stats (no secrets returned)
- `GET /api/samples` — Curated live public Solana wallets for zero-setup exploration
- `GET /api/wallet/:address/digest?currency=USD&method=FIFO` — Plain-English statement, holdings, hidden spam list, FIFO/AVG ledger, and live CoinGecko/RPC proof log
- `GET /api/wallet/:address/export.csv?currency=USD&method=FIFO` — Downloadable spreadsheet-safe CSV statement

## Limitations

- ClearBasis inspects recent confirmed mainnet activity (default 14 transactions per statement window) rather than full multi-year archive indexing. Any sale exceeding in-window acquisitions is flagged as `PRE_WINDOW_HOLDING` or `PARTIAL_WINDOW` so prior lots are never assumed to have `$0` cost basis.
- ClearBasis is a read-only reconciliation tool and does not constitute formal tax advice.

## License

MIT — see [LICENSE](LICENSE).
