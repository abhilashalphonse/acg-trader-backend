'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { CandleEngine } = require('../../src/modules/market-data/candle-engine');
const { Candle } = require('../../src/modules/market-data/candle.model');
const { MarketHistoryService } = require('../../src/modules/market-data/history.service');
const { ProviderHistoryCache } = require('../../src/modules/market-data/history-cache');

const registry = {
  get() { return { symbol: 'GBPUSD', configured: true, provider: 'mt5', assetClass: 'FOREX',
    timezone: 'UTC', tradingSessions: [{ days: [1,2,3,4,5], open: '00:00', close: '23:59' }] }; },
  provider() { return 'mt5'; },
  providerSymbol() { return 'GBPUSD.s'; },
};
const logger = { warn() {}, error() {} };
test('MT5 does not synthesize candles during an open-session feed gap', () => {
  const eventBus = new EventEmitter();
  const closed = [], updates = [];
  eventBus.on('market.candle.closed', bar => closed.push(bar));
  eventBus.on('market.candle.update', bar => updates.push(bar));
  const engine = new CandleEngine({ eventBus, instrumentRegistry: registry,
    timeframes: ['1m'], persistTimeframes: [], maxSyntheticGapBars: 12,
    flushIntervalMs: 60000, logger, persistCandle: async () => {} });
  const start = Date.parse('2026-12-08T22:00:00Z');
  engine.processTick({symbol:'GBPUSD',timeMs:start+1000,price:1.3000,source:'mt5'});
  engine.flushExpired(start+61000);
  assert.equal(engine.getCurrent('GBPUSD','1m'),null);
  engine.processTick({symbol:'GBPUSD',timeMs:start+301000,price:1.3010,source:'mt5'});
  assert.equal(engine.getCurrent('GBPUSD','1m').open,1.3010);
  assert.equal(closed.length,1);
  assert.equal([...closed,...updates].some(bar=>bar.synthetic),false);
});
test('MT5 history queries exclude legacy provider records on fallback', async () => {
  const originalFind = Candle.find;
  const filters = [];
  Candle.find = filter => ({
    sort() { return this; }, limit() { return this; },
    async lean() { filters.push(filter); return []; },
  });
  const service = new MarketHistoryService({ instrumentRegistry: registry,
    adapter: { supportsHistory() { return false; } },
    historyCache: new ProviderHistoryCache(), logger });
  try {
    const page = await service.getCandlePage({ symbol:'GBPUSD', timeframe:'1m', limit:10 });
    assert.equal(page.candles.length,0);
    assert.ok(filters.length>0);
    assert.ok(filters.every(filter=>filter.provider==='mt5'));
  } finally { Candle.find = originalFind; }
});
