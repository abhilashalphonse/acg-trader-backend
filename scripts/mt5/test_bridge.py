import sys
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

sys.modules.setdefault("MetaTrader5", SimpleNamespace(
    TIMEFRAME_M1=1, TIMEFRAME_M5=5, TIMEFRAME_M15=15, TIMEFRAME_M30=30, TIMEFRAME_H1=60,
    COPY_TICKS_ALL=0,
))

from bridge import BrokerClock, Terminal, parse_subscription


def milliseconds(value):
    return int(datetime.fromisoformat(value).replace(tzinfo=timezone.utc).timestamp() * 1000)


class ClockTest(unittest.TestCase):
    def test_pu_prime_clock_uses_us_dst_and_detects_ambiguous_wall_time(self):
        clock = BrokerClock()
        winter = milliseconds("2026-03-08T06:59:59")
        summer = milliseconds("2026-03-08T07:00:00")
        self.assertEqual(clock.offset_at(winter), 7200000)
        self.assertEqual(clock.offset_at(summer), 10800000)
        self.assertEqual(clock.utc_ms(clock.broker_ms(summer)), summer)
        self.assertIsNone(clock.utc_ms(milliseconds("2026-11-01T08:30:00")))
        after = milliseconds("2026-11-01T07:00:00")
        self.assertEqual(clock.utc_ms(clock.broker_ms(after)), after)


class VolumeTest(unittest.TestCase):
    def test_broker_tick_volume_is_separate_from_real_volume(self):
        stamp = milliseconds("2026-03-08T09:00:00")
        terminal = Terminal("terminal.exe", "test", BrokerClock(0))
        rows = [dict(time=stamp // 1000, open=10, high=11, low=9, close=10,
                     tick_volume=512, real_volume=0)]
        with patch("bridge.mt5.symbol_info_tick", return_value=SimpleNamespace(time_msc=stamp + 1100), create=True), patch("bridge.mt5.copy_rates_from_pos", return_value=rows, create=True):
            bar = terminal.bars("EURUSD", "1h", 1, None)[0]
            self.assertEqual(bar["brokerTickVolume"], 512)
            self.assertIsNone(bar["providerVolume"])
            self.assertEqual(bar["brokerTicksThroughMs"], stamp + 1100)
            rows[0].update(tick_volume=0, real_volume=15)
            bar = terminal.bars("EURUSD", "1h", 1, None)[0]
            self.assertIsNone(bar["brokerTickVolume"])
            self.assertEqual(bar["providerVolume"], 15)


class CursorTest(unittest.TestCase):
    def test_dense_second_paginates_without_losing_same_millisecond_ticks(self):
        second = 1796814424000
        repeated = [dict(time_msc=second + 201, bid=1.1 + i / 100000.0, ask=1.2, last=0)
                    for i in range(1400)]
        later = [dict(time_msc=second + 1100, bid=1.15, ask=1.2, last=0)]

        def copy_from(_symbol, start, count, _mode):
            return (repeated + later if start * 1000 == second else later)[:count]

        terminal = Terminal("terminal.exe", "test", BrokerClock(0))
        info = SimpleNamespace(chart_mode=0)
        cursor = parse_subscription({"symbol": "EURUSD.s", "cursor": {"ms": second + 201, "seen": 1100, "offset": 0}})[1]
        with patch("bridge.mt5.copy_ticks_from", side_effect=copy_from, create=True), \
             patch("bridge.mt5.copy_ticks_range", return_value=repeated, create=True), \
             patch("bridge.mt5.symbol_info_tick", return_value=SimpleNamespace(time_msc=second + 1100), create=True):
            first = terminal.ticks("EURUSD.s", info, cursor, second + 2000)
            last = terminal.ticks("EURUSD.s", info, first["cursor"], second + 2000)
        self.assertTrue(first["more"])
        self.assertEqual(first["ticks"][0]["ordinal"], 1101)
        self.assertEqual(first["cursor"]["seen"], 1356)
        self.assertEqual(last["ticks"][0]["ordinal"], 1357)
        self.assertEqual(len(first["ticks"] + last["ticks"]), 301)
        self.assertEqual(last["cursor"]["ms"], second + 1100)
        self.assertFalse(last["more"])


if __name__ == "__main__":
    unittest.main()
