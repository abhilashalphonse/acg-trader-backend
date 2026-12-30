# Closed candle reconciliation

ACG builds the active candle from broker ticks. After it closes, the backend asks the mapped broker for that exact interval. The worker runs without a browser session. It never writes to the broker or the quote and execution streams.

## Coverage and timing

- MT5 checks all mapped instruments on 1m, 5m, 15m, 30m, 1h, 4h, 1d and 1w. The history adapter uses native rates through 1h and groups hourly rates into UTC 4h, daily and Monday-based weekly intervals. Twelve Data still checks forex M5 only.
- The timer allows one second for a delayed MT5 poll. The first tick in a new interval still closes the prior bar immediately. Broker timestamps determine which bar receives each price.
- The first check is due 15 seconds after close. A second check is due after 75 seconds. Missing or invalid responses can retry after 180 and 600 seconds. Due times are minimums. A busy queue or a slow broker can delay checks.
- Requests bypass the chart history cache. A correction requires a single matching, valid, completed bar. A symbol mapping change cancels the job. The worker never fills empty intervals or forces one open to equal the previous close. A positive broker count replaces the local count. Missing broker counts leave the count intact.
- One worker per runtime serializes history work. MT5 starts at most eight jobs per second by default. Twelve Data retains its separate one-second minimum. A job may request additional history pages or confirmation. Pending work is bounded at 4,000 candles. Failed or dropped checks leave the observed data in place.

## Restart recovery and storage

A background audit rotates through the MT5 series on the same lane. It starts at the most recent stored closes after a restart. Each series has its own cursor. The audit requests one bounded page of existing records per turn and confirms proposed changes against a second history read. It skips pending closes and checks up to 12 corrections per turn. Later passes revisit expired retries and broker revisions. If a series has no persisted candles, the audit does not create any. Its closed live candles and on-demand broker history still use the same price basis.

The first MT5 correction saves the original OHLC, volumes, source and update time in the private mt5Original field of the same record as part of the atomic write. The original expires with the candle. This is a per-record recovery aid. Independent database backups remain necessary. Updates require a matching complete, unexpired MT5 record. Audit writes also match the record ID and version timestamp. A conflict defers repair to a later pass.

Corrections invalidate the affected history cache. Live corrections refresh subscribed charts. Background repairs older than the last closed candle do not replay old prices to live alert listeners. An open chart may need its next history refresh to show those older repairs.

## Operations

The production defaults are shown below.

```text
MARKET_CLOSED_CANDLE_RECONCILIATION_ENABLED=true
MARKET_CLOSED_CANDLE_REQUEST_INTERVAL_MS=1000
MARKET_MT5_CANDLE_REQUEST_INTERVAL_MS=125
```

Check closedCandleReconciliation in /v1/market/status. The top-level counters cover close checks. The audit counters cover stored pages, including missing broker matches and conflicts. The checkedByTimeframe values count comparisons, including rechecks. Failed attempts can recover. Watch for sustained queue growth, repeated audit failures, drops or exhausted checks.

Run node --test tests/market-data/*.test.js. The real MongoDB write test also runs in the isolated release validation replica set. For the legacy Twelve Data M5 check, configure TWELVE_DATA_API_KEY and ACG_TRADER_API_BASE and run npm run diagnostic:candle-parity -- GBPUSD.
