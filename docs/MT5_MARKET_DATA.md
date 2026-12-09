# MT5 market data on OVH

Run the pilot with a dedicated Wine prefix and a separate ACG Trader test database. Set `TRADING_API_ENABLED=false` in that backend. The Market Gateway stores candles by canonical symbol and timeframe, so a separate database keeps the pilot's candles out of the existing series.

## Terminal and bridge

1. Install MT5 and 64-bit Windows Python in the same Wine prefix. Start MT5 with `/portable` on a private display under a regular Linux user. On a headless server, use a virtual display and forward its desktop over SSH for sign-in. The OVH pilot uses MetaQuotes' terminal installer, Wine 12.0-rc1 Staging, and MT5 build 6380.
2. Sign in directly in MT5 with the investor password. The bridge checks that the terminal is connected to the expected broker server and that the account reports trading disabled.
3. Use the same Wine prefix, display and Linux user for Windows Python. The pilot uses Python 3.13 with `MetaTrader5==5.0.6231` and `numpy==2.2.1`. Run `scripts/mt5/bridge.py` with `--terminal` set to the Windows path of `terminal64.exe` and `--server` set to the exact MT5 server name.
4. Add `--diagnose` to list broker symbols. Include `--symbols` to inspect bid, ask and quote age for selected symbols. The bridge converts PU Prime timestamps from its US daylight-saving clock to UTC. The optional fixed offset supports a terminal whose clock was independently verified. Ambiguous timestamps in the autumn overlap fail closed and increment the adapter's error reporting when read after the boundary.
5. Start `scripts/mt5/run-workers.sh` under the existing Wine terminal supervisor. Pass a file containing the broker server on line one and the comma-separated broker symbols on line two. Supply a random `MARKET_MT5_BRIDGE_TOKEN` via the process environment. The live worker listens on loopback port 8765 and the history worker on 8766. Each worker uses its own Python process and MT5 IPC session.

Both workers expose `/v1/health`. The live worker exposes `/v1/ticks` and `/v1/quotes`. The history worker exposes `/v1/bars`. All endpoints require the same bearer token. MT5 credentials stay in the terminal.

## ACG Trader configuration

Set `MARKET_PROVIDER=mt5` and `MARKET_MT5_SYMBOL_MAP` to comma-separated `CANONICAL=brokerSymbol` pairs. Broker symbols are case-sensitive. MT5-only catalog mode exposes the mapped catalog instruments. Explicit mode requires a mapping for every selected symbol. Set `MARKET_MT5_BRIDGE_URL`, `MARKET_MT5_HISTORY_URL` and `MARKET_MT5_BRIDGE_TOKEN`. Set `MARKET_MT5_CURSOR_FILE` to a writable file on the backend's persistent volume. Use one cursor file per backend instance.

The adapter reads incremental batches of MT5 ticks. The cursor includes the timestamp and ordinal of the last row processed at that timestamp. A restart reloads the cursor and resumes from the broker's retained tick history. On first startup without a saved cursor, collection starts near the live edge. The gateway applies its existing price sanity, spread and quote freshness policy. The bridge supplies native MT5 bars through hourly timeframes. The adapter builds UTC 4-hour, daily and weekly candles from hourly history.

## Acceptance

- Confirm `/v1/market/status` reports the MT5 provider and the expected canonical symbol mapping.
- Compare the live terminal bid and ask, provider timestamp and gateway receipt time. Check the source and quote age in the ACG Trader quote or tick stream.
- Compare ACG Trader history with the broker's chart on the same UTC window and price basis. Check history pagination and rollovers.
- Disconnect the terminal, verify stale quotes and provider status, then reconnect and confirm fresh quotes and candle updates resume.
