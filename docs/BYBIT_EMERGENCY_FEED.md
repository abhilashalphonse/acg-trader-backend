# Emergency Bybit spot feed

This opt-in backend route is a chart-only pilot for BTCUSDT, ETHUSDT, SOLUSDT and XRPUSDT. The existing 300-instrument execution catalog and existing positions are not remapped. Twelve Data and Accelpix are not contacted in Bybit mode. Existing unavailable instruments retain their own identity and cached historical data where available; stale quote safeguards must remain enabled.

## Activation gates

- Confirm written commercial display/redistribution rights for the relevant Bybit entity and endpoint; public API access is not permission to redistribute. Do not set the authorization flag merely to bypass this gate.
- Verify the production host can reach the authorized API endpoint and confirm all pilot spot pairs are listed, WebSocket snapshots are arriving, and history is valid. Respect regional access restrictions.
- Run CI and paired backend/frontend release acceptance, including existing-account stale quote rejection, no forced liquidation/repricing from the unavailable feed, and frontend discoverability of chart-only symbols. No live trading with the pilot symbols.
- The pilot catalog is seeded only when INSTRUMENT_CATALOG_AUTO_SEED=true. Existing symbol collisions are never overwritten by the pilot seeder.

Only after those gates pass, configure MARKET_PROVIDER=bybit and BYBIT_PUBLIC_DISPLAY_AUTHORIZED=true in production. Keep INDIA_MARKET_ENABLED=false. Keep MARKET_UNIVERSE_MODE=catalog for automatic inclusion of the pilot symbols. No API credentials or new dependencies are needed for the public spot adapter.

## Rollback

Restore the prior MARKET_PROVIDER and related environment configuration; do not delete any existing positions, orders, ledger entries, or history. Pilot instrument records may remain in the database as chart-only; review their visibility after rollback. Restore the original market provider only when available and approved for use. MT5 integration should add an independent adapter with explicit instrument identity and session mappings, not rename these spot symbols.

## Existing simulated instruments (reference-feed cutover)

The emergency adapter now also supports explicit BTCUSD and ETHUSD inverse references and EURUSD, GBPUSD, USDJPY, XAUUSD, XAGUSD linear references. Existing ACG specifications remain authoritative; Bybit settlement, leverage and funding are not imported. The approved canonical symbols are supplied in BYBIT_REFERENCE_SYMBOLS, empty by default. Each symbol requires recorded approval after checking quote units, basis and session behavior, reviewing all open positions and pending orders, and testing risk/drawdown and candle continuity. Do not enable all seven blindly. Verify instrument metadata and trading status, live WebSocket prices, real bid/ask and timestamps. Derivative REST ticker requests are not used to refresh execution quotes. Existing unsupported symbols remain fail-closed. Commercial display authorization is still required. Railway production is the current release target. No production settings have been changed.
