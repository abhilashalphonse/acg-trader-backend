# Phase 1A — MongoDB resource baseline

Run manually from a trusted backend runtime with the existing MONGODB_URI and installed dependencies:

    node scripts/mongo-resource-diagnostics.js

Optional: ACG_DIAGNOSTIC_SAMPLE_MS=10000 (1000–30000). The command refuses unexpected database names. Run staging first. No additional services, endpoints, scheduled jobs, profiling, index mutations or trading-engine changes.

Required privileges: database stats, collection stats, indexStats, planner-only explain on candles; serverStatus on admin (for example a separately provisioned monitoring role). Do not elevate the application user's privileges just for diagnostics. Partial privilege failures are explicitly marked. Do not copy connection strings or full environment variables into logs.

Outputs: server-wide resident memory, connections, cache occupancy and eviction activity, operation and document rates, collection/index storage, index access counts, and winning plan stage/index names for the recent candle query. Collection names are a bounded allowlist; validate names against the actual database before interpreting missing collections. Index counters may reset; zero uses alone is not a deletion decision. Rates include diagnostic traffic and all other database workloads. The snapshot is not a load test or a query attribution report.

Acceptance: node --test test/mongo-resource-diagnostics.test.js; isolated MongoDB 8 replica-set smoke with monitor privileges; confirm no writes or secret output. Only after acceptance, run a short operator-controlled production sample without changing database configuration. Repeat during quiet periods and market-active periods. Compare cache occupancy, eviction activity, query rates, collection sizes and index plans. Do not reduce cache or remove indexes until actual evidence and a rollback plan exist.

Exit codes: 0 = server and database metadata available (individual collection/planner failures can still be present), 2 = server or database metadata unavailable, 1 = startup/runtime failure.
