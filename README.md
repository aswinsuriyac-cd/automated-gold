# XAUUSD Workbench

A local spot-gold chart, research alerts, manual trade tracker, and tick backtester. Trading stays in your broker's terminal.

## Start on Windows

Requires Node.js 22 or newer.

```powershell
npm.cmd ci
npm.cmd start
```

Open [localhost:3080](http://localhost:3080). The server listens only on the local machine.

## Market data

The default live quote and chart source is [FXOpen's TickTrader public API](https://ttlivewebapi.fxopen.net/api/public/index). It uses XAUUSD bid and ask quotes and five-minute bid candles without an account or API key. The app checks quote and candle timestamps before showing entry alerts. Backtests still use Dukascopy tick history or an imported XAUUSD tick CSV.

For a practice-account quote feed, create a local `.env` file with these two values from an eligible OANDA v20 Practice account that includes `XAU_USD`. Restart the server after setting them. The token stays in the server process. The app only uses its pricing and candle endpoints.

```text
OANDA_PRACTICE_ACCOUNT=your-practice-account-id
OANDA_PRACTICE_TOKEN=your-practice-token
```

Backtests use Dukascopy data by default even when OANDA supplies the quotes. For another broker, go to Backtest, set matching UTC dates, and upload a tick CSV. The upload must contain only XAUUSD. Include prior ticks for indicator warm-up. The accepted columns are timestamp, bid, and ask. Use ISO 8601 with a time zone, Unix seconds, or Unix milliseconds. Each upload is limited to 24 MB and each run to 31 calendar days. Downloaded periods are cached under `data/`.

## Signal and replay rules

The Market tab follows London and New York automatically by default, or you can choose either session. It shows the next window in your browser's local time, the opening range, and the reason an entry is waiting. Review last setup shows the most recent confirmed retest for the selected session as a chart reference. The strategy uses the first 30 minutes of the selected session, starting at 08:00 local to that session. It requires a breakout and confirmed retest on five-minute candles, with direction determined by the most recent closed 15-minute candle relative to its 20-period EMA. The first qualifying setup of the session is eligible to fill for up to 75 seconds. The stop is based on the retest candle and the default target is 1.5 times the initial risk. The fixed session cutoff is 11:30 local time.

Replay uses the historical bid and ask, an editable manual-entry delay, spread cap, slippage, and round-trip commission per ounce. It reports realized results in units of initial stop risk. The chronological split is a comparison of earlier and later trades. For an untouched validation, freeze the settings and run them on later dates you haven't used to choose the settings. Check quotes and stop/target events in your execution platform. The live tracker can only check the quotes it receives between polls. FundingPips news and account rules require manual review.

## Verification

```powershell
npm.cmd test
```

Charting by [TradingView Lightweight Charts](https://www.tradingview.com/lightweight-charts/) under the Apache 2.0 license. The chart links to the installed license.
