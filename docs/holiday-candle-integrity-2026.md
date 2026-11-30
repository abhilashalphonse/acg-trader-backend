# ACG commodity candle integrity — daily closing gaps and Thanksgiving 2026

## Product hours versus data feed availability

ACG Trader uses its **defined CFD product hours** to decide when candles and orders may exist. Twelve Data's consolidated symbol streams can be live or flat at different times. This product-calendar policy does not claim that Twelve Data's upstream venue closes at the same time; it prevents charting constant/old provider quotes as if a simulated ACG market were open.

The old catalog applied a generic fixed-UTC forex week to all commodities. That misrepresented recurring daily closures, DST shifts and winter Sunday opens. The catalog now uses reviewed **instrument-specific reference contract hours**.

| Symbols | Product reference / timezone | Regular sessions (local clock) |
|---|---|---|
| XAUUSD, XAGUSD, XPTUSD, XPDUSD | Metals / America/New_York | Sun 18:00–24:00, Mon–Thu 00:00–17:00 and 18:00–24:00, Fri 00:00–17:00 |
| COPPER, ALUMINUM | COMEX/CME / America/New_York | Same 23-hour schedule |
| WTIUSD, NGASUSD, GASOLINE, HEATOIL | NYMEX energy / America/New_York | Same 23-hour schedule |
| XBRUSD | ICE Brent / Europe/London | Mon–Fri 01:00–23:00 |
| CORN, WHEAT, SOYBEAN | CBOT grains / America/Chicago | Sun–Thu 19:00–next day 07:45, Mon–Fri 08:30–13:20 |
| SUGAR | ICE Sugar No. 11 / America/New_York | Mon–Fri 03:30–13:00 |
| COFFEE | ICE Coffee C / America/New_York | Mon–Fri 04:15–13:30 |
| COCOA | ICE U.S. cocoa / America/New_York | Mon–Fri 04:45–13:30 |
| COTTON | ICE Cotton No. 2 / America/New_York | Sun–Thu 21:00–next day 14:20 |
| CATTLE, HOGS | CME livestock / America/Chicago | Mon–Fri 08:30–13:05 |

All 20 commodities are covered. In particular, gold's 17:00–18:00 ET break equals **22:00–23:00 UTC in winter**, **21:00–22:00 UTC in summer**. Sunday gold reopens 18:00 New York time, which equals 23:00 UTC in November 2026 (not 22:00 UTC).

Primary reference contract calendars: [CME gold](https://www.cmegroup.com/markets/metals/precious/gold/specs), [FOREX.com metals](https://www.forex.com/en/help-and-support/metals/), [CME aluminum](https://www.cmegroup.com/markets/metals/base/aluminum/specs), [CME corn](https://www.cmegroup.com/markets/agriculture/grains/corn/specs), [CME wheat](https://www.cmegroup.com/markets/agriculture/grains/wheat/specs), [CME soybeans](https://www.cmegroup.com/markets/agriculture/oilseeds/soybean/specs), [CME livestock](https://www.cmegroup.com/markets/agriculture/livestock/live-cattle/specs), [ICE Brent](https://www.ice.com/products/219/Brent-Crude-Oil-Futures), [ICE Sugar](https://www.ice.com/products/23/sugar-no-11-futures), [ICE Coffee](https://www.ice.com/products/15/data), [ICE Cocoa](https://www.ice.com/products/7/Cocoa-Futures) and [ICE Cotton](https://www.ice.com/products/254/Cotton-No-2-Futures).

**Operator caveat:** These are ACG's reviewed product-hours choices derived from the reference contracts, not automatically authoritative for every Twelve Data composite spot symbol. Feed-origin or product-specific exceptions must be reviewed without blindly changing other instruments.

## Thanksgiving 2026

Reviewed precious-metal holiday overrides use **America/New_York**, rather than incorrectly fixed UTC sessions.

| Symbols | Date | Allowed windows (New York) |
|---|---|---|
| XAUUSD, XAGUSD, XPTUSD, XPDUSD | Thu 2026-11-26 | 00:00–14:30, 18:00–24:00 |
| Same four | Fri 2026-11-27 | 00:00–14:45 |
| Same four | Sun 2026-11-29 | Normal open 18:00 (23:00 UTC) |

Holiday sources [AllTick](https://alltick.co/announcements/november-2026-holiday-trading-hours) and [Tickmill](https://www.tickmill.com/news/thanksgiving-day-in-the-us-trading-schedule-2026). Other commodities need their own holiday exceptions when officially published; ordinary sessions are not a substitute for a complete holiday calendar.

## Candle handling

- Drop REST/provider and local historical bars fully outside the current ACG product session. Leave higher timeframe bars that overlap any open minutes.
- Exclude legacy `synthetic` commodity bars (asset class METAL, ENERGY or OTHER) across all 20 commodities. Never remove genuine unchanged OHLC merely because prices didn't move.
- Filter the final REST response even after merging the candle engine's `lastClosed` and `current` bars, so old state cannot reintroduce a flat closed-session bar.
- Include the instrument schedule hash in cached history so changes invalidate stale provider history results. Page enough raw bars to bridge closed intervals.
- The chart never uses a cached historical price for new trade execution. Quote freshness, session permissions and trading risk checks remain enforced.

## Production MongoDB audit and optional physical deletion

**Deployment does not delete any MongoDB records.** Chart-side read filtering is safe and immediate; actual stored-history cleanup requires an independently verified current backup and a reviewed read-only report.

Example read-only audit over a 4-day UTC window:

    node scripts/cleanup-out-of-session-candles.js --symbols=XAUUSD,XAGUSD,WTIUSD \
      --from=2026-11-27T00:00:00Z --to=2026-12-01T00:00:00Z

Audit reports two candidate reasons: `FULLY_CLOSED` and `LEGACY_SYNTHETIC`, grouped by timeframe/source with sample timestamps. A valid flat bar during open sessions is never a deletion candidate.

After backup validation and review, an authorized operator may perform narrow physical cleanup. `--apply` requires <=3 symbols, <=4 days and the exact independently verified candidate total:

    node scripts/cleanup-out-of-session-candles.js --symbols=XAUUSD,XAGUSD,WTIUSD \
      --from=2026-11-27T00:00:00Z --to=2026-12-01T00:00:00Z \
      --expected-candidates=REVIEWED_INTEGER --apply

The script first loads all candidate IDs, refuses a mismatched count **before deleting anything**, and then deletes only that verified list. Repeat in reviewed date windows, never by broad price-equality scans.

## Acceptance

- 5m gold chart: no closed-market 22:00–23:00 UTC winter / 21:00–22:00 UTC summer fillers; no Friday evening or Saturday fake candles.
- 2026 Thanksgiving gold and other precious-metal exception boundaries, Sunday 23:00 UTC winter reopen.
- All 20 commodity calendars: daily/overnight, DST, split CBOT sessions, ICE and CME daytime products.
- Genuine flat in-session candles retained; legacy synthetic commodity data excluded.
- No change to account balances, execution quote freshness or risk rules.
