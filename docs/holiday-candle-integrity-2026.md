# Holiday candle integrity — November 2026

## Product-session rule and provenance

This change establishes **ACG simulated CFD chart/execution hours** for XAUUSD and XAGUSD on the US Thanksgiving holiday, rather than treating Twelve Data's composite data-feed uptime as a trading-hours guarantee.

- Source 1: AllTick's published November 2026 XAUUSD/XAGUSD holiday cutoffs (UTC):
  https://alltick.co/announcements/november-2026-holiday-trading-hours
- Source 2: Tickmill's 2026 Thanksgiving XAUUSD/XAGUSD early closes (GMT+2 converted to UTC):
  https://www.tickmill.com/news/thanksgiving-day-in-the-us-trading-schedule-2026
- Twelve Data aggregates spot/commodity data. It does **not** publish an authoritative product-specific 2026-11-27 early-close cutoff for this ACG synthetic product. This is therefore **an ACG product calendar based on reviewed market-data and broker holiday notices**, not a claim about Twelve Data's underlying streaming hours. Do not extrapolate the cutoff to unrelated metals or energy without verification.

| Symbol | Date (UTC) | Allowed windows |
|---|---|---|
| XAUUSD, XAGUSD | 2026-11-26 | 00:00–19:30; 23:00–24:00 |
| XAUUSD, XAGUSD | 2026-11-27 | 00:00–19:45 |
| Both | 2026-11-28 | Closed (weekly) |
| Both | 2026-11-29 | Open from 22:00 (weekly) |

No future holiday is assumed; each needs its own confirmed ACG product session calendar. Exchange holidays are not an instruction to discard every flat bar: a true OHLC=constant bar **inside** a valid session is retained.

## Historical audit and cleanup

The live history path filters provider and stored rows using the instrument's calendar. The existing cleanup script is now holiday-aware. **Do not delete production rows until a read-only audit, verified current backup, exact candidate-count review, and reconciliation against source timestamps have been completed.**

Read-only audit using authenticated production service access:

    node scripts/cleanup-out-of-session-candles.js --symbols=XAUUSD,XAGUSD \
      --from=2026-11-26T00:00:00Z --to=2026-11-30T00:00:00Z

Inspect outOfSessionCandles, counts by symbol/timeframe/source and sample UTC timestamps. Cross-check the 2026-11-27 19:40 last open bar and Sunday 22:00 first reopened bar. An exceptionally long series of constant OHLC **inside** the permitted window needs provider-level investigation: it cannot be deleted solely for being flat.

**Only after a durable database backup is confirmed and the exact dry-run candidate count is independently reviewed**, narrow-range cleanup supports:

    node scripts/cleanup-out-of-session-candles.js --symbols=XAUUSD,XAGUSD \
      --from=2026-11-26T00:00:00Z --to=2026-11-30T00:00:00Z \
      --expected-candidates=REVIEWED_COUNT --apply

The script checks all candidate IDs and the exact expected count *before* writing and refuses an overbroad 4+ day or 3+ symbol destructive job.

### Acceptance
- Friday 19:40 5m candle retained; Friday 19:45+ rejected.
- Saturday candles rejected.
- Sunday 21:55 rejected; Sunday 22:00 reopened candle retained.
- Legitimate constant-price candles during open sessions retained.
- Existing runtime session checks continue to block orders in explicitly closed windows.
- Provider history, local fallback and on-chart history all use one configured schedule.
