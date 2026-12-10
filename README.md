# TailTerminal — Long-tail Solana Trading Terminal

**One-line pitch:** A trading terminal for Solana's long tail — discover trending and newly-listed tokens, size positions by risk, backtest strategies on real price history, paper-trade with live prices and simulated slippage, provide simulated liquidity, and watch the whole portfolio's risk in one place — plus wallet connect, Jupiter swap quotes, and opt-in real Jupiter swaps (devnet-tested, paper stays the default).

Built for the **Long Tail Hackathon** (Solana × CoinGecko API × Superteam), Trading & Financial Markets track, 1–15 December 2026. All code in this repo was written during the hackathon window.

## Features

- **Terminal layout** — markets rail (left), token chart & detail (center), trade ticket + pool activity (right), positions / open orders / history (bottom). Layout pattern follows a standard trading terminal (pair header strip, Chart/Depth/Trades tabs, timeframe row, order form with % sizing); all branding, colors and text are TailTerminal's own orange identity.
- **Discovery** — trending coins, trending Solana pools, new Solana pools, and top Solana gainers/losers (long-tail filtered, market cap < $100M).
- **Token detail** — live price, market data, candlestick chart (1D/7D/30D timeframes, OHLC legend of the last candle, dashed last-price line; line chart of closing prices as fallback when OHLC is unavailable), on-chain pool info, and a risk panel (liquidity, FDV, drawdown, pool age, mint/freeze authority).
- **Position sizing** — risk-based calculator: account size, risk %, entry, stop-loss, take-profit → position size, notional, R:R, potential profit/loss, with risk warnings.
- **Backtester** — SMA-crossover strategy on real historical prices (30/90/180 days) with equity curve, total return, win rate, max drawdown, and a trade list. Trades include the 0.1% fee plus simulated slippage from Settings (default 0.1%): entries fill above the daily close, exits below it.
- **Futures (paper only)** — simulated perpetual long/short positions with 1–20x leverage on live prices, in a trade-page layout (candlestick chart with 1D/7D/30D timeframes and OHLC legend on top; Long/Short + Market/Limit order form with margin % sizing and leverage buttons on the left; market panel with mark price, 24h high/low and volume on the right; open positions and closed journal below). Entry, margin, notional, liquidation price, unrealized P&L and ROE, auto-liquidation at the liquidation price. Limit orders rest locally and fill when the mark price crosses the limit. Market fills include simulated slippage from Settings; limit fills do not. No on-chain perps execution, no real margin. Funding is not charged (CoinGecko has no funding-rate feed). There is no order book for paper perps — positions are simulated against the CoinGecko mark price, stated honestly in the UI.
- **Trading Bot (paper only)** — automated simulated trading on live prices: grid (buy dips / sell rips), DCA (fixed buys on a schedule), and momentum (SMA trend-following, same rules as the backtester). Status, live P&L, open lots/positions, trade history and activity log, all stored locally. No real funds, no on-chain execution. Screenshot: [screenshots/bot.png](screenshots/bot.png).
- **Whale Tracker (needs a Pro/Analyst API key)** — top holders, top traders and wallet PnL for a Solana token from the CoinGecko Analyst+ endpoints, plus a holders-snapshot diff (new / left / changed holders). Observation only: no trading, no execution. Addresses are pseudonymous — the app never claims who owns a wallet. Without a Pro/Analyst key the tab explains the requirement and shows no data at all (nothing fabricated). **Wallet PnL (added 10 Dec 2026): the PnL lookup now shows an explicit Profit vs Loss split — realized profit/loss and unrealized profit/loss, each with the number of tokens — plus a Total row, so a wallet's gains are visible as a check instead of a single net figure.** Verified live 10 Dec 2026 with the Analyst key: a real wallet lookup returned realized PnL $167.60K (profit $167.60K from 10 tokens shown, loss $0.00) across 1,874 tokens traded. Keyless access was verified to return 401. Screenshot (keyless gate): [screenshots/whale.png](screenshots/whale.png).
- **Paper trading** — virtual $10,000 portfolio, buy/sell at live prices, positions with unrealized P&L, trade journal, all stored locally. Market fills include simulated slippage from Settings (default 0.1%); limit orders fill at the limit price, unaffected.
- **Profit / Loss calendar** — a separate calendar under the hackathon calendar showing realized P&L from spot paper sells, split into Profit days (green) and Loss days (red) with a toggle, plus monthly navigation and a per-view summary. Recording started 6 Dec 2026; days before that have no data by design (past P&L is not reconstructed). Paper trading only — simulated, no real funds.
- **Deposit / Withdraw (simulated)** — a header panel and a Futures panel sharing one paper wallet. Deposits and withdrawals move virtual funds only (labelled "Simulated — virtual funds only, no real money moves"). Both panels show your connected wallet's deposit address (with Copy) and ask for a destination Solana address on withdraw, validated as base58, 32–44 characters.
- **Liquidity (Provide LP, paper only)** — provide simulated liquidity to 5 Solana pools (SOL/USDC, SOL/USDT, JUP/USDC, RAY/USDC, BONK/USDC) with live prices. USD and token amounts stay in sync on a 50/50 split, LP tokens = √(qtyA × qtyB), pool share %, estimated daily fees (when pool data is available) and an impermanent-loss warning. Positions track current value vs HODL value, IL in $ and %, and fees/day; Remove returns the current value to the paper balance. Pool stats (TVL, 24h volume, fee tier) come from CoinGecko; without a key they show "—" honestly.
- **Risk Profile** — one view of the whole paper portfolio: total value and allocation across cash, spot, Futures, LP positions and lending; Futures positions with liquidation distance; LP value vs HODL and IL; lowest lending health factor; concentration. Pick a profile — Conservative (max 2x, 10% per position), Moderate (5x, 25%) or Aggressive (10x, 50%) — and the tab warns when leverage or concentration exceeds it, when a liquidation is within 5%, or when a health factor drops below 1.2. Staking and lending simulators are standalone (they do not draw from the paper cash balance), so their values are shown separately and never double-counted in the total.
- **Verify Identity (KYC demo, prototype)** — a guided identity-check flow: live camera preview with steps Face centered → Turn head left → Turn head right → Review snapshot. Clearly labelled as a demo prototype, not a real KYC result: head-turn detection is not performed, the snapshot stays in memory only (never uploaded or saved), and only the verification status would ever be reported to the event platform — face data never leaves the device. Purpose: one verified human per account, so the airdrop community stays real long-term.
- **Paper slippage** — one shared setting in Settings (default 0.1%, max 5%), applied as a deterministic worst-case cost on market fills only: spot paper trades, Futures market fills, and backtester trades. Limit orders, Jupiter quotes (which have their own slippage input in bps), staking, lending and liquidity are not slipped. The Trading Bot still has no slippage (fee only).
- **Trade ticket** — market and limit orders, 25%/50%/75%/MAX amount sizing from available balance, order size + estimated total. Limit orders rest locally and fill when the live price crosses your limit.
- **Solana** — Phantom wallet connect, SOL balance via RPC (main endpoint with PublicNode fallback), **Real Wallet panel (read-only on-chain SOL + SPL token holdings of the connected wallet, with CoinGecko USD prices — separate from paper trading)**, Jupiter swap quotes (with automatic fallback to the lite API), swap-transaction builder, **real swap execution (opt-in, OFF by default; paper trading stays the default)** — Jupiter builds the transaction, you review the exact amounts, Phantom signs it, the signed transaction is sent with `sendRawTransaction` through the fallback RPC and confirmed on-chain with a Solscan link. Devnet is the default network for real swaps (free faucet SOL, no real money); mainnet uses real funds and needs the same opt-in plus the review step. A devnet pipeline test (0.01 SOL transfer to yourself) proves sign → send → confirm without needing Jupiter liquidity, which devnet almost never has. Verified live 6 Dec 2026: the pipeline test passed on devnet (Phantom signed, transaction confirmed; devnet balance 5 → 4.99992 SOL, fee only). Signing uses a minimal dependency-free transaction module (`js/tx.js`: base64/base58/compact-u16/message parsing) instead of `@solana/web3.js`. The Connect Wallet button sits in the header on every tab; Receive shows a QR of your connected address, with Copy and a Solscan link.
- **Christmas & New Year theme** — the only theme: snowfall, garland, tree and trumpet decorations. The orange theme was removed entirely.
- **CoinGecko wallpaper** — a faint, fixed, full-colour CoinGecko symbol behind the content on every screen (opacity 0.15), never intercepting clicks. The symbol is the classic gecko-in-a-coin from the open-source cryptocons icon set, not the 2025 CoinGecko logo; the legible "Powered by CoinGecko API" attribution on every screen follows the API terms.
- **Lending (simulator only)** — live supply/borrow rates for Kamino and MarginFi, plus a borrow simulator: max borrow, health factor, liquidation price, interest per period. Simulated positions only — no on-chain borrowing.
- **Staking (simulator only)** — staking options (native, JitoSOL, mSOL, Sanctum LSTs) with APY from public sources, plus a rewards simulator and APY comparison. Simulated positions only — no on-chain staking.

## How to run

No build step, no backend. Serve the folder with any static server:

```bash
# Python
python3 -m http.server 8000
# or Node
npx serve .
```

Then open http://localhost:8000 in your browser.

## How CoinGecko API is used

CoinGecko API is the core data source of the product:

- **Discovery:** `/search/trending`, `/onchain/networks/solana/trending_pools`, `/onchain/networks/solana/new_pools`, `/coins/markets` (Solana ecosystem, gainers/losers derived client-side).
- **Token detail:** `/coins/{id}`, `/coins/{id}/market_chart`, `/onchain/networks/solana/tokens/{address}/info`, `.../tokens/{address}/pools`, `/onchain/networks/solana/pools/{pool}/ohlcv/day`.
- **Candlestick chart:** `/coins/{id}/ohlc` (1D = 30-minute candles, 7D/30D = 4-hour candles) for coins; pool OHLCV (`/onchain/networks/solana/pools/{pool}/ohlcv/hour` for 1D, `/ohlcv/day` for 7D/30D) for on-chain tokens. If OHLC is unavailable, the chart falls back to a line chart of closing prices with an honest note — no candles are fabricated.
- **Whale Tracker (Analyst+ only):** `/onchain/networks/solana/tokens/{address}/top_holders`, `.../top_traders`, `/onchain/wallets/{address}/pnl` — called only when a Pro/Analyst key is configured in Settings; without one the tab shows no data.
- **Prices:** `/simple/price`, `/onchain/simple/networks/solana/token_price/{address}`.
- **Backtester:** `/coins/{id}/market_chart` (historical prices).
- **Futures (paper):** `/simple/price` for entry and mark prices; liquidation price is computed by TailTerminal as entry × (1 ∓ 1/leverage) ÷ (1 ± 0.5% maintenance margin).
- **Trading Bot (paper):** `/simple/price` for live price ticks (every 30s); momentum also uses `/coins/{id}/market_chart` for daily closes.
- **Liquidity (paper):** `/simple/price` for pool token prices; `/onchain/networks/solana/trending_pools` for pool TVL, 24h volume and fee tier (without a key these show "—" honestly).
- **Risk Profile:** reuses live prices from `/simple/price`; all risk math (impermanent loss, liquidation distance, health factor, concentration) is computed by TailTerminal.
- **Lending/Staking simulators:** `/simple/price` for collateral/stake valuation; rates/APY come from the protocols' own public APIs (see those tabs for sources).

**API access:** the app works without a key using the keyless Demo API (~5 req/min per IP) with aggressive caching (60s+) and request queueing. For higher limits, paste a Demo or Pro/Analyst key in **Settings** — it is stored only in your browser (localStorage) and never sent anywhere except `api.coingecko.com` / `pro-api.coingecko.com`. No key is ever committed to this repo (see `.env.example`). Analyst+ endpoints (top holders, top traders, wallet PnL) are called only by Whale Tracker and only when a Pro/Analyst key is configured; without one that tab explains the requirement and shows no data. Megafilter and news are not called by this app. The endpoints that need a key are all the `/onchain/*` ones (`/onchain/networks/solana/tokens/{address}/info`, `.../tokens/{address}/pools`, `/onchain/networks/solana/pools/{pool}/ohlcv/day`, `/onchain/networks/solana/trending_pools`, `/onchain/networks/solana/new_pools`, `/onchain/simple/networks/solana/token_price/{address}`) — CoinGecko returns 401 for browser-origin requests to these without a key (verified 3 Dec 2026: the same endpoints answer 200 to plain curl, but 401 as soon as an `Origin` header is present, so in any browser they need a Demo or Pro/Analyst key); without one they show an honest error pointing to Settings.

Every screen that shows market data carries the attribution **"Powered by [CoinGecko API](https://www.coingecko.com/en/api/)"**. All scores, labels, risk signals and backtest results are computed by TailTerminal, not by CoinGecko.

## How Solana is used

- **Wallet:** Phantom connect (`window.solana`), SOL balance via the public Solana RPC (`getBalance`, main endpoint with PublicNode fallback), and the read-only Real Wallet panel: native SOL + SPL token accounts via `getTokenAccountsByOwner` (classic Token program and Token-2022, `jsonParsed`), priced in USD with CoinGecko. The Real Wallet panel is read-only — no signing, no transactions. Real swaps are separate and opt-in: Phantom signs (`window.solana.signTransaction`), the app never holds keys, and the signed transaction is sent via the fallback RPC.
- **Trading:** Jupiter quote API for swap quotes (SOL ↔ USDC and any selected token), swap-transaction building via Jupiter's `/swap` endpoint, paper simulation of the same quotes, and opt-in real swap execution (review exact amounts → sign in Phantom → `sendRawTransaction` → on-chain confirmation + Solscan link). Devnet is the default network for real swaps; mainnet uses real funds.
- **Tokens:** all discovery and trading is Solana-native (Solana ecosystem markets, Solana on-chain pools via GeckoTerminal, Solana mint addresses).
- **Lending/Staking:** rates and APY from Solana protocols (Kamino, MarginFi, Jito, Marinade, Sanctum) via their public APIs; simulation only, no on-chain execution.

## Screenshots

Screenshots taken 2–3 Dec 2026 from the live app (keyless Demo API, real CoinGecko data). The terminal screenshot was re-taken 3 Dec after the candlestick chart was added:

![Terminal — markets rail, token detail, trade ticket, pool activity](screenshots/terminal.png)
*Terminal — markets rail, SOL candlestick chart (7D, 4-hour candles) with pair strip, OHLC legend and last-price line, trade ticket with % sizing, pool activity.*

![Discovery — trending coins](screenshots/markets.png)
*Discovery — trending coins with live prices and 24h changes.*

![Futures (paper) — liquidation preview](screenshots/futures.png)
*Futures (paper) — SOL candlestick chart, Long/Short + Market/Limit order form with leverage and liquidation preview, market panel, open positions and journal (re-taken 3 Dec 2026).*

![Backtester — SOL 90-day SMA 10/30](screenshots/backtest.png)
*Backtester — SOL 90-day SMA 10/30 run: total return, trades, max drawdown and equity curve.*

The Liquidity and Risk Profile tabs were added after these screenshots were taken and are not pictured yet.

## Notes & honest limitations

- Paper trading only by default. Real swaps are opt-in (OFF by default) and run on devnet first — no real funds move unless you switch to mainnet, enable real swaps, and confirm in Phantom. The signing path (minimal `js/tx.js` transaction object handed to Phantom) was verified in Node against a real Jupiter swap transaction, but whether Phantom accepts it can only be confirmed by signing in a real Phantom wallet — that live check is still pending.
- All CoinGecko `/onchain/*` endpoints (token info/pools, pool OHLCV, trending/new pools, token prices) require at least a Demo API key **when called from a browser** — CoinGecko answers browser-origin requests to `/onchain/*` with 401 unless a key is sent (verified 3 Dec 2026: the same endpoints answer 200 to plain curl without an `Origin` header, and 401 with one). In keyless mode, on-chain features (mint-address token detail, trending/new pools) show an honest error and point to Settings; coin-id features work keyless.
- Whale Tracker (top holders / top traders / wallet PnL) needs a Pro/Analyst key. The key arrived 3 Dec 2026 and was entered in Settings on the builder's phone; the tab was verified live with data on 10 Dec 2026 (real wallet lookup: realized PnL $167.60K, profit $167.60K from 10 tokens shown, loss $0.00). Its UI, request paths and error handling are built against the official endpoint reference (docs.coingecko.com), and keyless access was verified live to return 401.
- Slippage is a deterministic worst-case simulation: the full tolerance is charged as a cost on market fills (spot, Futures, backtester). It is not measured market impact, and limit orders are never slipped. The Trading Bot still has no slippage (fee only).
- The faint CoinGecko symbol watermark is the classic gecko-in-a-coin symbol from the open-source cryptocons icon set, not the 2025 CoinGecko logo. The legible "Powered by CoinGecko API" attribution on every screen follows the API terms.
- Native staking APY is refreshed daily by a GitHub Actions workflow (`.github/workflows/update-apy.yml`) that calls the Solana RPC server-side and writes `data/native-apy.json`; the app shows the APY with its fetch date and source. LST APYs have no stable public source and are entered manually.
- Limit orders are local (stored in your browser) and fill against live CoinGecko prices; they are not on-chain orders.
- The app was built 2–3 December 2026, inside the hackathon window, specifically for this submission.

## License

MIT — see `LICENSE`.
