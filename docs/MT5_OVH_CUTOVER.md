# Railway to OVH trading cutover

## Release gates

- Record the accepted Git commit and real-provider execution results from a disposable replica-set database. Confirm the MT5 symbols, FX conversion paths, session calendars, freshness, and bridge restart behavior for the customer release universe.
- Obtain recorded market-data distribution authorization covering the intended customers, instruments and delivery methods. The investor login grants access to the terminal feed.
- Identify one writable source and verify the final Railway-to-OVH synchronization before enabling customer traffic. Keep existing OVH maintenance mode active while preparing the target.

## Source and target verification

On the running Railway backend, resolve `RAILWAY_MONGODB_URI` when `ACG_MONGO_RAILWAY_CUTOVER=true` and `MONGODB_URI` otherwise. Inside the trusted Railway environment, compare the effective database and cluster identity with the backup worker's source and confirm that the selected namespace includes the trading accounts, open positions, pending orders, fills, ledger, outbox, sessions and tenant data. Confirm the candidate replica-set backup belongs to that source before relying on it. Run the existing tenant preflight against a restored snapshot and reconcile both pending and dead platform events.

Confirm the OVH backend can authenticate to the target replica set and run a majority transaction. Stage the accepted artifact, broker map and both bridge endpoints privately. Confirm the gateway's routes and WebSocket are reachable from intended clients with test credentials. Verify the app and backup credentials stay on their respective deployment hosts.

## Final synchronization

1. Establish a maintenance window after the feed and authorization gates pass. Quiesce the Railway trading API, workers, Funded callers and any other writers to the chosen database. Keep Railway available for health checks. Record the last confirmed trading mutation, outbox position and source time. Confirm these remain stable before dumping.
2. Use `mongodump --db acg_trader --archive --gzip` against the quiesced authoritative source. Supply the connection via a permission-restricted MongoDB tools configuration file. Transfer the resulting private archive over SSH and verify its SHA-256 at both ends. Retain the previous verified archive and rollback destination.
3. Restore with `mongorestore --archive --gzip --stopOnError --nsInclude 'acg_trader.*' --nsFrom 'acg_trader.*' --nsTo '<new-cutover-database>.*'` into an empty namespace on the OVH replica set. The production backend should point to the validated restored namespace during cutover. A database-scoped, renamed restore depends on the source write freeze for consistency.
4. Compare collections, index definitions and counts. Check open positions and pending orders by account, ledger and fill totals, last writes and outbox state. Verify tenant claims and production credentials inside the trusted environment. Probe maintenance and readiness, then look for stale quotes or session mismatches on the launch symbols.
5. Switch front-end and integration endpoints while writers remain paused. Verify health, authenticated WebSocket, quote freshness and a read-only account snapshot through the public routes. Record the cutover evidence and then enable the OVH writer and customer-facing trading.
6. If a probe fails before OVH accepts its first write, return clients to the frozen Railway source, then reopen its writer. If OVH has already accepted writes, freeze both sides and reconcile the destination writes before reopening either side.

## Rehearsal

Use the isolated OVH acceptance replica set. Export the disposable acceptance namespace, transfer and restore it into a new disposable namespace, and compare collection inventories, counts and indexes. Capture a source snapshot manifest during the final freeze so mutable candles and expiring sessions can be reconciled at a known cutoff.
