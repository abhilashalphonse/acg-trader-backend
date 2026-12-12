'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const { ACG_INSTRUMENT_CATALOG } = require('../../src/modules/instruments/instrument-catalog');
const { planMarketOpen, planMarketClose, validateAccountForOpen, calculateRequiredMargin } = require('../../src/modules/trading/execution-planner');
const { planPendingOrder } = require('../../src/modules/trading/pending-order-planner');
const {
  normalizeInstantCalendarEvent, resolveStagingEventRelevance, INSTANT_RELEVANCE_VERSION,
} = require('../../src/modules/trading/instant-news-publication');
const { instantAccountFields } = require('./fixtures/instant-risk');

const nowMs = Date.parse('2026-10-02T12:00:00Z');
const configuredInstruments = new Map(ACG_INSTRUMENT_CATALOG.map(spec => [spec.symbol, spec]));

function tradingAccount(overrides = {}) {
  return {
    _id: '507f1f77bcf86cd799439011', status: 'ACTIVE', tradingEnabled: true, currency: 'USD', leverage: 50,
    riskPolicy: { allowedSymbols: [] },
    state: {
      balance: '1000', equity: '1000', freeMargin: '1000', usedMargin: '0',
      floatingPnl: '0', dailyStartEquity: '1000',
    },
    ...instantAccountFields('2026-10-02'),
    ...overrides,
  };
}

function eventFor(currency, title = 'Rate decision') {
  return normalizeInstantCalendarEvent({ currency, title, timestamp: new Date(nowMs).toISOString(), impact: 'high' });
}

function relevant(symbol, event) {
  return resolveStagingEventRelevance({ symbol, event, relevanceVersion: INSTANT_RELEVANCE_VERSION });
}

test('Instant uses the Trader catalogue and FX news continues to match both currency legs', () => {
  const account = tradingAccount();
  for (const { symbol, assetClass, baseCurrency, quoteCurrency } of ACG_INSTRUMENT_CATALOG) {
    assert.doesNotThrow(() => validateAccountForOpen(account, symbol, nowMs));
    if (assetClass !== 'FOREX') continue;
    assert.equal(relevant(symbol, eventFor(baseCurrency)), true, symbol + ' base currency');
    assert.equal(relevant(symbol, eventFor(quoteCurrency)), true, symbol + ' quote currency');
  }
  assert.doesNotThrow(() => validateAccountForOpen(account, ' eur/usd ', nowMs));
  assert.equal(relevant('EURCNH', eventFor('CNY')), true);
  assert.equal(relevant('EURUSD', eventFor('CNY')), false);
  assert.equal(relevant('USDZAR', eventFor('ZAR')), true);
  assert.equal(relevant('EURUSD', eventFor('USD', 'EIA oil inventories')), false);
  assert.equal(relevant('USDZAR', eventFor(null)), null);
  assert.equal(relevant('XAUUSD', eventFor('USD')), true);
  assert.equal(relevant('WTIUSD', eventFor('USD', 'EIA oil inventories')), true);
  assert.equal(relevant('BTCUSD', eventFor('USD')), false);
});

test('shared execution accepts platform-enabled metal orders and retains generic instrument checks', () => {
  const account = tradingAccount();
  const instrument = { ...configuredInstruments.get('XAUUSD'), status: 'ACTIVE', executionEnabled: true };
  const quote = { symbol: instrument.symbol, bid: 2050, ask: 2051, sequence: 12, receivedAtMs: nowMs, isStale: false };
  const order = { account, instrument, quote, side: 'BUY', volume: '0.01', nowMs };
  assert.equal(planMarketOpen(order).symbol, 'XAUUSD');
  assert.equal(planPendingOrder({ ...order, type: 'LIMIT', limitPrice: '2040' }).symbol, 'XAUUSD');
  const disabled = { ...order, instrument: { ...instrument, executionEnabled: false } };
  assert.throws(() => planMarketOpen(disabled), { code: 'INSTRUMENT_EXECUTION_DISABLED' });
  assert.throws(() => planPendingOrder({ ...disabled, type: 'LIMIT', limitPrice: '2040' }), { code: 'INSTRUMENT_EXECUTION_DISABLED' });
  const position = {
    accountId: account._id, status: 'OPEN', symbol: instrument.symbol, side: 'BUY',
    openVolume: '0.01', entryPrice: '2025', margin: '135',
  };
  assert.equal(planMarketClose({ ...order, position }).volume, '0.01');
  const stricter = tradingAccount({ riskPolicy: { allowedSymbols: ['USDJPY'] } });
  assert.throws(() => validateAccountForOpen(stricter, 'EURUSD', nowMs), { code: 'SYMBOL_NOT_ALLOWED' });
});

test('equities use the existing 1:10 ceiling and honour stricter account limits', () => {
  const instrument = ACG_INSTRUMENT_CATALOG.find(row => row.assetClass === 'EQUITY');
  assert.equal(instrument.defaultLeverage, 10);
  const inputs = { instrument, volume: '1', fillPrice: '100' };
  assert.equal(calculateRequiredMargin({ ...inputs, account: tradingAccount() }), '10');
  assert.equal(calculateRequiredMargin({ ...inputs, account: tradingAccount({ leverage: 5 }) }), '20');
});

test('production activation retains the explicit opt-in with a named Mongo service', () => {
  function liveEnabled(deployment, enabled) {
    return execFileSync(process.execPath, ['-p', "require('./src/config/env').env.instantLiveEnabled"], {
      encoding: 'utf8',
      env: { ...process.env, MONGODB_URI: 'mongodb://mongo.test/acg_trader', ACG_MONGO_RAILWAY_CUTOVER: 'false',
        ACG_DEPLOYMENT_ENV: deployment, INSTANT_LIVE_ENABLED: enabled, MARKET_GATEWAY_ENABLED: 'false' },
    }).trim();
  }
  assert.equal(liveEnabled('production', 'false'), 'false');
  assert.equal(liveEnabled('staging', 'true'), 'false');
  assert.equal(liveEnabled('production', 'true'), 'true');
});
