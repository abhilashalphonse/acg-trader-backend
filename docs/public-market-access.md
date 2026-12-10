# Public read-only market display

The new display API is disabled by default. Before enabling, verify written redistribution rights for each symbol and its real-time/historical data, as well as approved capacity and egress. Configure `ACG_PUBLIC_MARKET_DATA_ENABLED=true` and `ACG_PUBLIC_MARKET_SYMBOLS` with an explicit comma-separated licensed MT5 allowlist. Empty/missing settings fail closed.

The existing HTTP server exposes GET /v1/public/market/catalog, /candles and /stream (SSE). The stream consumes the existing market event bus, coalesces updates at 250ms, caps subscriptions, does not acquire provider priority or refresh quotes, and does not subscribe to trading/account events. History shares the existing candle service, caps public pages and concurrent calls, and removes synthetic bars. Provider mapping and trading metadata are not emitted. Existing authenticated WebSockets and order routes are unchanged.

Initial limits are conservative pilot limits (100 simultaneous public streams per process, 30 watched symbols per stream, four concurrent history operations). Load test and tune before a public launch. Verify ingress supports unbuffered SSE, TLS, disconnect handling, reconnect, and authoritative history recovery. The existing legacy market REST routes are not changed by this patch; separately review their public accessibility against the provider agreement.

Do not enable on production until paired release acceptance, private-data isolation tests, and distribution approval are complete.
