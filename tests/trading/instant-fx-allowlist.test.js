'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ACG_INSTRUMENT_CATALOG } = require('../../src/modules/instruments/instrument-catalog');
const { planMarketOpen, planMarketClose, validateAccountForOpen } = require('../../src/modules/trading/execution-planner');
const { planPendingOrder } = require('../../src/modules/trading/pending-order-planner');
const { INSTANT_FX_SYMBOLS } = require('../../src/modules/trading/instant-execution-policy');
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

test('Instant restricts new exposure to 46 listed pairs and maps both calendar currencies', () => {
  const account = tradingAccount();
  assert.equal(new Set(INSTANT_FX_SYMBOLS).size, 46);
  for (const symbol of INSTANT_FX_SYMBOLS) {
    const { assetClass, baseCurrency, quoteCurrency } = configuredInstruments.get(symbol);
    assert.equal(assetClass, 'FOREX');
    assert.doesNotThrow(() => validateAccountForOpen(account, symbol, nowMs));
    assert.equal(relevant(symbol, eventFor(baseCurrency)), true, symbol + ' base currency');
    assert.equal(relevant(symbol, eventFor(quoteCurrency)), true, symbol + ' quote currency');
  }
  assert.doesNotThrow(() => validateAccountForOpen(account, ' eur/usd ', nowMs));
  assert.equal(relevant('EURCNH', eventFor('CNY')), true);
  assert.equal(relevant('EURUSD', eventFor('CNY')), false);
  assert.equal(relevant('USDZAR', eventFor('ZAR')), true);
  assert.equal(relevant('EURUSD', eventFor('USD', 'EIA oil inventories')), false);
  assert.equal(relevant('USDZAR', eventFor(null)), null);
});

test('Instant rejects excluded market and pending entries and permits closing existing exposure', () => {
  const excluded = ['USDHKD', 'XAUUSD', 'BTCUSD', 'US30'];
  const account = tradingAccount();
  for (const symbol of excluded) {
    assert.throws(() => validateAccountForOpen(account, symbol, nowMs), { code: 'SYMBOL_NOT_ALLOWED' });
    const otherProduct = tradingAccount({ metadata: { commercialProduct: 'ACG_CHALLENGE' } });
    assert.doesNotThrow(() => validateAccountForOpen(otherProduct, symbol, nowMs));
  }
  const instrument = { ...configuredInstruments.get('XAUUSD'), status: 'ACTIVE', executionEnabled: true };
  const quote = { symbol: instrument.symbol, bid: 2050, ask: 2051, sequence: 12, receivedAtMs: nowMs, isStale: false };
  const order = { account, instrument, quote, side: 'BUY', volume: '0.01', nowMs };
  assert.throws(() => planMarketOpen(order), { code: 'SYMBOL_NOT_ALLOWED' });
  assert.throws(() => planPendingOrder({ ...order, type: 'LIMIT', limitPrice: '2040' }), { code: 'SYMBOL_NOT_ALLOWED' });
  const position = {
    accountId: account._id, status: 'OPEN', symbol: instrument.symbol, side: 'BUY',
    openVolume: '0.01', entryPrice: '2025', margin: '135',
  };
  assert.equal(planMarketClose({ ...order, position }).volume, '0.01');
  const stricter = tradingAccount({ riskPolicy: { allowedSymbols: ['USDJPY'] } });
  assert.throws(() => validateAccountForOpen(stricter, 'EURUSD', nowMs), { code: 'SYMBOL_NOT_ALLOWED' });
});
