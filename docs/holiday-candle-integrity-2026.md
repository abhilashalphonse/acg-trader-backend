# Commodity candle integrity — daily closures and Thanksgiving 2026

## ACG product calendar (not Twelve Data's feed uptime)

ACG Trader's **product-trading hours** are the authoritative chart and execution calendar. Twelve Data aggregates spot and commodity quotes from multiple sources, which can keep publishing old or changing prices during a CFD product's scheduled closure. Do not mistake an active feed for an open executable ACG market.

- Gold, silver, platinum and palladium (XAUUSD, XAGUSD, XPTUSD, XPDUSD): 17:00–18:00 **America/New_York** daily close, reference [FOREX.com metals](https://www.forex.com/en/help-and-support/metals/) and [CME gold](https://www.cmegroup.com/markets/metals/precious/gold/specs).
- Copper, WTI, natural gas, gasoline, heating oil (COPPER, WTIUSD, NGASUSD, GASOLINE, HEATOIL): reference NYMEX/COMEX 23-hour product sessions; see [CME energy](https://www.cmegroup.com/markets/energy/crude-oil/light-sweet-crude.html), [CME natural gas](https://www.cmegroup.com/markets/energy/natural-gas/natural-gas.html) and [COMEX copper](https://www.cmegroup.com/markets/metals/base/copper.html).
- Sunday reopen 18:00 New York time; Friday final close 17:00 New York time. In **winter** this is Sunday 23:00 UTC, daily 22:00–23:00 UTC; in **summer** Sunday 22:00 UTC, daily 21:00–22:00 UTC. Do not use a fixed UTC trading schedule across daylight-saving changes.
- XBRUSD (ICE/Brent), ALUMINUM, CORN, WHEAT, SOYBEAN, SUGAR, COFFEE, COCOA, COTTON, CATTLE and HOGS require different/individually validated schedules. The daily break in this patch is **not** applied to those instruments. Previously generated synthetic candles for all METAL/ENERGY/OTHER products are excluded from chart history, including those still awaiting session validation.
- Forex, stocks, indices and crypto are unaffected.

## Thanksgiving overrides (New York local)

| Symbols | Date | Trading windows (ET) | Closures (UTC in November) |
|---|---|---|---|
| XAUUSD, XAGUSD, XPTUSD, XPDUSD | Thu 2026-11-26 | 00:00–14:30 and 18:00–24:00 | 19:30–23:00 UTC |
| Same four metals | Fri 2026-11-27 | 00:00–14:45 | From 19:45 UTC until Sunday reopening |
| Same four metals | Sun 2026-11-29 | 18:00–24:00 | Sunday reopen 23:00 UTC |

Published holiday references: [AllTick 2026](https://alltick.co/announcements/november-2026-holiday-trading-hours) and [Tickmill 2026](https://www.tickmill.com/news/thanksgiving-day-in-the-us-trading-schedule-2026). These are ACG **product-calendar** decisions supported by reference brokers, not proof of Twelve Data's tick coverage.

## Data handling

1. Reject all historical/provider rows entirely outside the instrument's verified session. Preserve higher timeframes that overlap any trading minutes.
2. Remove **legacy synthetic** commodity candles from chart history across all 20 commodities. Do not remove genuine flat OHLC observations during an open session merely because open=high=low=close.
3. Check *both* REST history and in-memory current/last-closed overlays. Refresh provider history caches when the schedule hash changes. Retain valid UTC-aligned provider candles.
4. Do not manufacture candles during market closures. Existing fresh-quote and execution checks remain in force.

## Stored-record audit and deletion

**No production MongoDB delete is triggered by deployment.** The operator must first audit the exact stored rows and verify a recent retrievable backup. The cleanup utility is dry-run by default and exposes out-of-session and legacy-synthetic counts separately.

Run a read-only check in the authenticated backend environment, using 4-day UTC windows (larger ranges may be used for read-only audits):

    node scripts/cleanup-out-of-session-candles.js --symbols=XAUUSD,XAGUSD,WTIUSD \
      --from=2026-11-27T00:00:00Z --to=2026-12-01T00:00:00Z

Review the per-symbol counts by reason/timeframe/source, and compare samples to valid session cutoffs. No blanket price-based delete is permitted.

Only after a verified backup and exact dry-run candidate count, apply to <=3 symbols and <=4 days at a time:

    node scripts/cleanup-out-of-session-candles.js --symbols=XAUUSD,XAGUSD,WTIUSD \
      --from=2026-11-27T00:00:00Z --to=2026-12-01T00:00:00Z \
      --expected-candidates=REVIEWED_INTEGER --apply

This utility refuses a different candidate count **before issuing any delete**. Repeat narrowly for other verified symbols/date windows. Unverified contracts must not inherit gold's hours or lose legitimate quotes.

## Acceptance

- Historical 5m charts show no false candles from fully closed weekend, holiday or daily maintenance intervals for the verified nine symbols.
- Exact DST checks in March and November, including 2026-11-29 Sunday 23:00 UTC gold reopening.
- Closed daily maintenance bars filtered, valid open-session flat bars retained, old synthetic bars excluded.
- All other commodity symbols receive an audit recommendation rather than an invented 23-hour session.
- Execution and risk logic continue to require live quotes and the ACG product's open session.
