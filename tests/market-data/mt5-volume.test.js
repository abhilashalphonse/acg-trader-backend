'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { Candle } = require('../../src/modules/market-data/candle.model');
const { CandleEngine } = require('../../src/modules/market-data/candle-engine');
const { MarketHistoryService } = require('../../src/modules/market-data/history.service');
const { TIMEFRAME_MS, candleBucketOpenTimeMs } = require('../../src/modules/market-data/market.constants');
const { aggregateCanonicalUtcBars } = require('../../src/modules/market-data/canonical-history');

const symbol = 'EURUSD';
const registry = {
  get: () => ({ symbol, provider: 'mt5', configured: true, status: 'ACTIVE', tradingSessions: [] }),
  provider: () => 'mt5', providerSymbol: () => symbol,
};
const logger = { warn() {}, error() {} };
const row = (openTimeMs, count) => ({
  openTimeMs, open: 10, high: 12, low: 8, close: 11,
  providerVolume: null, brokerTickVolume: count,
});
async function page(t, timeframe, bars) {
  t.mock.method(Candle, 'find', () => ({
    sort() { return this; }, limit() { return this; }, async lean() { return []; },
  }));
  const service = new MarketHistoryService({ instrumentRegistry: registry,
    adapter: { supportsHistory: () => true, fetchHistorical: async () => bars }, logger });
  return (await service.getCandlePage({ symbol, timeframe, limit: 50 })).candles;
}

for (const tf of ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w']) {
  test('MT5 ' + tf + ' preserves broker ticks through closed history and live updates', async t => {
    const start = candleBucketOpenTimeMs(Date.now(), tf);
    const step = TIMEFRAME_MS[tf];
    const current = { ...row(start, 90), brokerTicksThroughMs: start + 300 };
    const bars = await page(t, tf, [row(start - 2*step, 200), row(start - step, 320), current]);
    assert.deepEqual(bars.map(b => b.displayVolume), [200, 320, 90]);
    assert.ok(bars.every(b => b.volumeSource === 'tick' && b.providerVolume === null));
    assert.ok(!JSON.stringify(bars).includes('brokerTicksThroughMs'));
    const engine = new CandleEngine({ eventBus: new EventEmitter(), instrumentRegistry: registry,
      timeframes: [tf], persistTimeframes: [], maxSyntheticGapBars: 0, logger });
    const h = engine.beginHydration(symbol, tf);
    const tick = ms => engine.processTick({symbol, timeMs: start + ms, price: 11, source: 'mt5'});
    tick(200);
    tick(400);
    engine.completeHydration(h, bars.at(-1), bars);
    assert.equal(engine.getCurrent(symbol, tf).displayVolume, 91);
    tick(500);
    assert.equal(engine.getCurrent(symbol, tf).displayVolume, 92);
    engine.flushExpired(start + step + 1);
    const last = engine.getLastClosed(symbol, tf);
    const corrected = await engine.reconcileCompletedCandle(symbol, tf, { ...last, tickCount: 102 });
    assert.equal(corrected.displayVolume, 102);
  });
}

test('MT5 UTC aggregation counts each available source bar once and refuses incomplete volume', () => {
  const start = Date.UTC(2026, 11, 14), hour = TIMEFRAME_MS['1h'];
  for (const tf of ['4h', '1d', '1w']) {
    const n = TIMEFRAME_MS[tf] / hour;
    const bars = Array.from({length: n}, (_, i) => row(start + i * hour, i + 1));
    const [bar] = aggregateCanonicalUtcBars([...bars, bars[0]], tf);
    assert.equal(bar.brokerTickVolume, n * (n + 1) / 2);
    assert.equal(bar.providerVolume, null);
    bars[0].brokerTickVolume = null;
    assert.equal(aggregateCanonicalUtcBars(bars, tf)[0].brokerTickVolume, undefined);
  }
});

test('missing broker counts stay unavailable instead of producing false zeroes', async t => {
  const bars = await page(t, '1h', [row(3600000, 100), row(7200000, null), row(10800000, 25)]);
  assert.deepEqual(bars.map(b => b.displayVolume), [100, null, 25]);
});

test('a real exchange-volume feed still wins over tick counts', async t => {
  const bars = await page(t, '1h', [row(3600000, 100), row(7200000, 110)].map(b => ({ ...b, providerVolume: 12 })));
  assert.deepEqual(bars.map(b => b.displayVolume), [12, 12]);
  assert.ok(bars.every(b => b.volumeSource === 'provider'));
});

test('two-row MT5 socket hydration does not mix traded volume and price updates', async t => {
  const start = candleBucketOpenTimeMs(Date.now(), '1h');
  const bars = await page(t, '1h', [row(start - TIMEFRAME_MS['1h'], 100), row(start, 5)]
    .map(b => ({ ...b, providerVolume: 12 })));
  assert.equal(bars.at(-1).complete, false);
  assert.deepEqual(bars.map(b => b.displayVolume), [12, 12]);
  assert.ok(bars.every(b => b.volumeSource === 'provider'));
});
