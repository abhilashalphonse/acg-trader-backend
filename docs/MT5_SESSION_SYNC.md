# MT5 broker session synchronization — discovery gate

This change is intentionally inventory-only. No pricing, trading, session enforcement, production data or bridge behavior is changed.

The Python bridge currently exposes quotes, ticks and candles, not MT5 weekly session metadata. Use the MQL5 terminal functions SymbolInfoSessionTrade and SymbolInfoSessionQuote. Quote windows and executable trade windows are distinct.

## Capture
1. From the effective production symbol map, write the broker names only (one per line, unique, case-sensitive, no credentials) to acg-mt5-session-symbols.txt inside the investor terminal's MQL5/Files directory.
2. Copy export-session-inventory.mq5 into MQL5/Scripts. Compile using MetaEditor. On the connected investor-only terminal, execute once. All requested symbols must already be selected and synchronized; do not bulk-select additional instruments during production traffic.
3. Copy the completed acg-mt5-sessions.tsv and input list to the isolated acceptance workspace. Run node scripts/mt5/validate-session-inventory.js acg-mt5-sessions.tsv acg-mt5-session-symbols.txt > reviewed-input.json. Verify exact coverage against the active map, terminal build/server, timestamp and all review entries. No partial export may activate a schedule. The raw server-clock and UTC-clock fields are diagnostic, not trusted offset configuration.
4. Obtain exact broker holiday/early-close notices separately. Weekly MT5 metadata is not evidence of future dated exceptions. Broker time is currently US-DST GMT+2/+3; EU/UK and Australian market schedule changes require independent verification.

## Next implementation gates
- Normalize broker-local seconds with explicit midnight and overnight handling, verify offset against terminal and broker notices; no inferred schedules for missing symbols. Preserve quote vs trade lanes and existing non-MT5 behavior.
- Version dated schedules and holiday exceptions; compare proposed vs active profiles in shadow mode (gateway, execution, candle ingestion, historical filtering, chart market status). Validate coverage, freshness, gaps, conflict and rollback. Never apply future exceptions to historical data retroactively.
- Refresh terminal metadata automatically after initial capture, with last-known-good retention and alarms on missing/stale data; holiday notices must be validated before activation. Do not equate no ticks or widened spreads with a closed market.
- No synthetic MT5 bars, no alteration of provider spreads. Test all mapped assets, boundary seconds, midnight, DST transitions, holiday early close/reopen, stale schedules and actual quote/trade behavior. Review existing positions and pending orders before enforcement; no historical deletion without a separately verified audit and backup.

References:
https://www.mql5.com/en/docs/marketinformation/symbolinfosessiontrade
https://www.mql5.com/en/docs/marketinformation/symbolinfosessionquote
https://www.mql5.com/en/book/automation/symbols/symbols_sessions
