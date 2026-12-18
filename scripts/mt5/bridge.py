"""Read quotes and candles from a dedicated MetaTrader 5 terminal."""

import argparse
import hmac
import json
import math
import os
import re
import sys
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlsplit

import MetaTrader5 as mt5


TIMEFRAMES = {
    "1m": mt5.TIMEFRAME_M1,
    "5m": mt5.TIMEFRAME_M5,
    "15m": mt5.TIMEFRAME_M15,
    "30m": mt5.TIMEFRAME_M30,
    "1h": mt5.TIMEFRAME_H1,
}
MAX_SYMBOLS = 512
MAX_BATCH = 32
TICK_PAGE = 256
SECOND_PREFIX = 1024
SYMBOL_PATTERN = re.compile(r"[A-Za-z0-9._#+-]{1,64}\Z")
HOUR_MS = 3_600_000


def us_dst_boundaries(year):
    march = datetime(year, 3, 8, 7, tzinfo=timezone.utc)
    november = datetime(year, 11, 1, 6, tzinfo=timezone.utc)
    return tuple(int(day.timestamp() * 1000) + (6 - day.weekday()) * 86_400_000 for day in (march, november))


class BrokerClock:
    def __init__(self, offset_minutes=None):
        self.fixed = None if offset_minutes is None else offset_minutes * 60_000

    def offset_at(self, utc_ms):
        if self.fixed is not None:
            return self.fixed
        year = datetime.fromtimestamp(utc_ms / 1000, timezone.utc).year
        spring, autumn = us_dst_boundaries(year)
        return (3 if spring <= utc_ms < autumn else 2) * HOUR_MS

    def broker_ms(self, utc_ms):
        return utc_ms + self.offset_at(utc_ms)

    def utc_ms(self, broker_ms):
        if self.fixed is not None:
            return broker_ms - self.fixed
        candidates = [broker_ms - offset for offset in (2 * HOUR_MS, 3 * HOUR_MS)
                      if self.offset_at(broker_ms - offset) == offset]
        # A broker wall timestamp inside an autumn fold has two possible UTC instants.
        return candidates[0] if len(candidates) == 1 else None


class BrokerUnavailable(Exception):
    pass


class Terminal:
    def __init__(self, path, server, clock):
        self.path = path
        self.server = server
        self.clock = clock
        self.initialized = False
        self.retry_at = 0

    def check(self):
        if not self.initialized:
            if time.monotonic() < self.retry_at:
                raise BrokerUnavailable("Waiting for terminal IPC")
            self.initialized = mt5.initialize(self.path, timeout=1000, portable=True)
            if not self.initialized:
                self.retry_at = time.monotonic() + 2
                raise BrokerUnavailable("Terminal IPC connection failed")

        terminal = mt5.terminal_info()
        if terminal is None:
            self.close()
            raise BrokerUnavailable("Terminal IPC disconnected")
        if not terminal.connected:
            raise BrokerUnavailable("Terminal is waiting for its broker connection")
        account = mt5.account_info()
        if account is None or account.server != self.server:
            raise BrokerUnavailable("Terminal is waiting for the configured broker server")
        if account.trade_allowed:
            raise BrokerUnavailable("Sign in to the terminal with investor access")

    def close(self):
        if self.initialized:
            mt5.shutdown()
            self.initialized = False

    def select(self, symbol):
        info = mt5.symbol_info(symbol)
        if info is not None and (info.select or mt5.symbol_select(symbol, True)):
            return info
        return None

    def quote(self, symbol, info):
        tick = mt5.symbol_info_tick(symbol)
        if tick is None:
            return None
        return self.tick(symbol, info, tick.time_msc, tick.bid, tick.ask, tick.last)

    def tick(self, symbol, info, raw_ms, bid, ask, last):
        price = last if info.chart_mode == 1 else bid
        stamp = self.clock.utc_ms(raw_ms)
        if (stamp is None or stamp <= 0 or ask < bid or
                any(not math.isfinite(value) or value <= 0 for value in (price, bid, ask))):
            return None
        return {"symbol": symbol, "price": price, "bid": bid, "ask": ask, "timeMs": stamp}

    def ticks(self, symbol, info, cursor, now_ms):
        offset = self.clock.offset_at(now_ms)
        if cursor is None:
            start = now_ms - 2000
            cursor = {"ms": self.clock.broker_ms(start), "seen": 0, "offset": self.clock.offset_at(start)}
        if self.clock.utc_ms(self.clock.broker_ms(now_ms)) is None:
            raise BrokerUnavailable("Broker timestamps are ambiguous during the DST fold")
        if cursor["ms"] > self.clock.broker_ms(now_ms + 5000):
            raise BrokerUnavailable("Invalid broker tick cursor for the current clock")
        latest = mt5.symbol_info_tick(symbol)
        if latest is None or latest.time_msc <= 0:
            raise BrokerUnavailable("Broker tick stream is warming up")
        if latest.time_msc < cursor["ms"]:
            return {"ticks": [], "cursor": cursor, "more": False, "ambiguous": 0}

        second = cursor["ms"] // 1000
        rows = mt5.copy_ticks_from(symbol, second, SECOND_PREFIX + TICK_PAGE, mt5.COPY_TICKS_ALL)
        if rows is None:
            raise BrokerUnavailable("Broker tick history is unavailable")
        # MT5 truncates the Python start time to whole seconds. A dense first
        # second can otherwise fill the page with already consumed rows.
        if len(rows) == SECOND_PREFIX + TICK_PAGE and int(rows[-TICK_PAGE]["time_msc"]) <= cursor["ms"]:
            dense = mt5.copy_ticks_range(symbol, second, second + 1, mt5.COPY_TICKS_ALL)
            later = mt5.copy_ticks_from(symbol, second + 1, TICK_PAGE, mt5.COPY_TICKS_ALL)
            if dense is None or later is None:
                raise BrokerUnavailable("Broker dense tick page is unavailable")
            rows = [row for row in dense if int(row["time_msc"]) < (second + 1) * 1000] + list(later)

        ticks = []
        new_rows = 0
        previous_ms, ordinal = None, 0
        next_cursor = cursor
        ambiguous = 0
        for row in rows:
            raw_ms = int(row["time_msc"])
            if raw_ms < cursor["ms"]:
                continue
            ordinal = ordinal + 1 if raw_ms == previous_ms else 1
            previous_ms = raw_ms
            if raw_ms == cursor["ms"] and ordinal <= cursor["seen"]:
                continue
            if new_rows == TICK_PAGE:
                return {"ticks": ticks, "cursor": next_cursor, "more": True, "ambiguous": ambiguous}
            time_ms = self.clock.utc_ms(raw_ms)
            if time_ms is not None and time_ms > now_ms + 5000:
                raise BrokerUnavailable("Broker tick clock disagrees with UTC")
            next_cursor = {"ms": raw_ms, "seen": ordinal, "offset": offset}
            new_rows += 1
            if time_ms is None:
                ambiguous += 1
                continue
            tick = self.tick(symbol, info, raw_ms, float(row["bid"]), float(row["ask"]), float(row["last"]))
            if tick is not None:
                ticks.append({**tick, "ordinal": ordinal})
        return {"ticks": ticks, "cursor": next_cursor, "more": False, "ambiguous": ambiguous}

    def bars(self, symbol, timeframe, limit, before_ms):
        mt5_timeframe = TIMEFRAMES[timeframe]
        # Capture the quote already included in the live history snapshot
        # so the engine can replay buffered prices without counting it twice.
        through_ms = None
        if before_ms is None:
            latest = mt5.symbol_info_tick(symbol)
            if latest is not None and latest.time_msc > 0:
                through_ms = self.clock.utc_ms(latest.time_msc)
            rows = mt5.copy_rates_from_pos(symbol, mt5_timeframe, 0, limit)
        else:
            cutoff = datetime.fromtimestamp(self.clock.broker_ms(before_ms - 1) // 1000, timezone.utc)
            rows = mt5.copy_rates_from(symbol, mt5_timeframe, cutoff, limit)
        if rows is None:
            code = mt5.last_error()[0]
            if code <= -10000:
                self.close()
            raise BrokerUnavailable(f"Broker history is unavailable ({code})")
        bars = [
            {
                "openTimeMs": stamp,
                "open": float(row["open"]), "high": float(row["high"]),
                "low": float(row["low"]), "close": float(row["close"]),
                "providerVolume": int(row["real_volume"]) if row["real_volume"] > 0 else None,
                # Broker price updates, never traded quantity. A missing count
                # cannot be reconstructed from OHLC or a partial live session.
                "brokerTickVolume": int(row["tick_volume"]) if row["tick_volume"] > 0 else None,
            }
            for row in rows
            if (stamp := self.clock.utc_ms(int(row["time"]) * 1000)) is not None
            and (before_ms is None or stamp < before_ms)
        ]
        if bars and through_ms is not None and through_ms >= bars[-1]["openTimeMs"]:
            bars[-1]["brokerTicksThroughMs"] = through_ms
        return bars


class BridgeServer(HTTPServer):
    request_queue_size = 32

    def __init__(self, port, terminal, symbols, token, lane):
        self.terminal = terminal
        self.symbols = frozenset(symbols)
        self.authorization = f"Bearer {token}".encode("ascii")
        self.lane = lane
        super().__init__(("127.0.0.1", port), Handler)

    def get_request(self):
        connection, address = super().get_request()
        connection.settimeout(3)
        return connection, address


class Handler(BaseHTTPRequestHandler):
    def authorize(self):
        auth = self.headers.get("Authorization", "").encode("utf-8")
        if not hmac.compare_digest(self.server.authorization, auth):
            self.respond(401, {"error": "Unauthorized"})
            return False
        return True

    def do_GET(self):
        if not self.authorize():
            return

        try:
            target = urlsplit(self.path)
            query = parse_qs(target.query, max_num_fields=MAX_BATCH + 3)
            if target.path == "/v1/health":
                self.server.terminal.check()
                self.respond(200, {"connected": True})
            elif target.path == "/v1/quotes" and self.server.lane == "live":
                self.quotes(query)
            elif target.path == "/v1/bars" and self.server.lane == "history":
                self.bars(query)
            else:
                self.respond(404, {"error": "Unknown endpoint"})
        except (ValueError, KeyError, OverflowError):
            self.respond(400, {"error": "Invalid quote or candle request"})
        except BrokerUnavailable as error:
            self.respond(503, {"error": str(error)})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return

    def do_POST(self):
        if not self.authorize():
            return
        if self.path != "/v1/ticks" or self.server.lane != "live":
            self.respond(404, {"error": "Unknown endpoint"})
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 1 <= length <= 16_384:
                raise ValueError("Invalid payload length")
            entries = json.loads(self.rfile.read(length))["subscriptions"]
            if not isinstance(entries, list) or not 1 <= len(entries) <= MAX_BATCH:
                raise ValueError("Invalid subscription batch")
            parsed = [parse_subscription(entry) for entry in entries]
            if len({symbol for symbol, _ in parsed}) != len(parsed):
                raise ValueError("Duplicate subscription")
            terminal = self.server.terminal
            terminal.check()
            results, unavailable, retry = {}, [], []
            now_ms = round(time.time() * 1000)
            for symbol, cursor in parsed:
                info = terminal.select(symbol) if symbol in self.server.symbols else None
                if info is None:
                    unavailable.append(symbol)
                    continue
                try:
                    results[symbol] = terminal.ticks(symbol, info, cursor, now_ms)
                except BrokerUnavailable:
                    retry.append(symbol)
            self.respond(200, {"results": results, "unavailable": unavailable, "retry": retry})
        except (ValueError, KeyError, TypeError, OverflowError):
            self.respond(400, {"error": "Invalid tick cursor request"})
        except BrokerUnavailable as error:
            self.respond(503, {"error": str(error)})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return

    def quotes(self, query):
        symbols = list(dict.fromkeys(query.get("symbol", [])))
        if not 1 <= len(symbols) <= MAX_BATCH:
            raise ValueError("Invalid symbol count")
        terminal = self.server.terminal
        terminal.check()
        ticks = []
        unavailable = []
        for symbol in symbols:
            info = terminal.select(symbol) if symbol in self.server.symbols else None
            if info is None:
                unavailable.append(symbol)
                continue
            tick = terminal.quote(symbol, info)
            if tick is not None:
                ticks.append(tick)
        self.respond(200, {"ticks": ticks, "unavailable": unavailable})

    def bars(self, query):
        symbol = query["symbol"][0]
        timeframe = query["timeframe"][0]
        limit = int(query.get("limit", ["160"])[0])
        before_ms = int(query["beforeMs"][0]) if "beforeMs" in query else None
        if timeframe not in TIMEFRAMES or not 1 <= limit <= 5000 or (before_ms is not None and before_ms <= 0):
            raise ValueError("Invalid candle request")
        terminal = self.server.terminal
        terminal.check()
        if symbol not in self.server.symbols or terminal.select(symbol) is None:
            self.respond(404, {"error": "Symbol unavailable"})
            return
        self.respond(200, {"bars": terminal.bars(symbol, timeframe, limit, before_ms)})

    def respond(self, status, payload):
        body = json.dumps(payload, allow_nan=False, separators=(",", ":")).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return

    def log_message(self, _format, *args):
        pass


def parse_subscription(entry):
    symbol, cursor = entry["symbol"], entry.get("cursor")
    if not isinstance(symbol, str) or not SYMBOL_PATTERN.fullmatch(symbol):
        raise ValueError("Invalid symbol")
    if cursor is not None:
        if (type(cursor["ms"]) is not int or not 946684800000 <= cursor["ms"] <= 4102444800000 or
                type(cursor["seen"]) is not int or not 0 <= cursor["seen"] <= 1_000_000 or
                type(cursor["offset"]) is not int or not -14 * HOUR_MS <= cursor["offset"] <= 14 * HOUR_MS):
            raise ValueError("Invalid cursor")
    return symbol, cursor


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--terminal", required=True, help="Windows path to terminal64.exe")
    parser.add_argument("--server", required=True, help="Expected broker server name")
    parser.add_argument("--symbols", default="", help="Comma-separated broker symbol names")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--lane", choices=("live", "history"), default="live")
    parser.add_argument("--timestamp-offset-minutes", type=int, choices=range(-840, 841), metavar="MINUTES",
                        help="Fixed broker offset. Defaults to PU Prime's US DST clock.")
    parser.add_argument("--diagnose", action="store_true", help="Inspect symbol coverage or selected quotes")
    args = parser.parse_args()
    symbols = list(dict.fromkeys(value.strip() for value in args.symbols.split(",") if value.strip()))
    terminal = Terminal(args.terminal, args.server, BrokerClock(args.timestamp_offset_minutes))

    try:
        if args.diagnose:
            terminal.check()
            if not symbols:
                info = mt5.symbols_get()
                if info is None:
                    raise BrokerUnavailable("Symbol catalog is unavailable")
                print(json.dumps({"server": args.server, "symbols": [item.name for item in info]}))
                return 0
            diagnostics = []
            for symbol in symbols:
                info = terminal.select(symbol)
                tick = terminal.quote(symbol, info) if info is not None else None
                diagnostics.append({"symbol": symbol, "available": info is not None,
                                    "quote": tick, "quoteAgeMs": round(time.time() * 1000) - tick["timeMs"] if tick else None})
            print(json.dumps({"server": args.server, "symbols": diagnostics}))
            return 0

        token = os.environ.get("MARKET_MT5_BRIDGE_TOKEN", "")
        if len(token) < 32 or not token.isascii() or any(char.isspace() for char in token):
            parser.error("Set MARKET_MT5_BRIDGE_TOKEN to a random secret of at least 32 characters")
        if not 1 <= len(symbols) <= MAX_SYMBOLS or not all(SYMBOL_PATTERN.fullmatch(symbol) for symbol in symbols):
            parser.error(f"Configure 1 to {MAX_SYMBOLS} verified broker symbols")
        with BridgeServer(args.port, terminal, symbols, token, args.lane) as server:
            print(f"MT5 {args.lane} bridge listening on 127.0.0.1:{server.server_port}", flush=True)
            server.serve_forever()
    except BrokerUnavailable as error:
        print(str(error), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 0
    finally:
        terminal.close()


if __name__ == "__main__":
    sys.exit(main())
