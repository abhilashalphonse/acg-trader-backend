'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { puPrimeSessionProfile } = require('../../src/modules/instruments/mt5-session-profiles');
const { isInstrumentSessionOpen } = require('../../src/modules/instruments/session-calendar');
const { planMarketOpen } = require('../../src/modules/trading/execution-planner');
const { planPendingOrder } = require('../../src/modules/trading/pending-order-planner');
const { assertManualCloseSessionOpen } = require('../../src/modules/trading/market-order.service');

const symbols = ['AUS200', 'GER40', 'JPN225', 'US100', 'US2000', 'US30', 'US500'];
function index(symbol) {
  return {
    symbol, status: 'ACTIVE', assetClass: 'INDEX', executionEnabled: true, timezone: 'UTC', tradingSessions: [],
    ...(symbol === 'US500' ? puPrimeSessionProfile(symbol, 'SP500.s') : {}),
  };
}

for (const [season, friday, sunday, monday, close, reopen] of [
  ['winter', '2026-12-18', '2026-12-20', '2026-12-21', 22, 23],
  ['summer', '2026-07-17', '2026-07-19', '2026-07-20', 21, 22],
  ['US spring transition', '2026-03-06', '2026-03-08', '2026-03-09', 22, 22],
  ['US autumn transition', '2026-10-30', '2026-11-01', '2026-11-02', 21, 23],
]) {
  test('index session respects Friday close and first reopening minute in ' + season, () => {
    for (const symbol of symbols) {
      const instrument = index(symbol);
      const end = Date.parse(friday + 'T' + (symbol === 'GER40' ? close - 1 : close) + ':00Z');
      const start = Date.parse(symbol === 'GER40' ? monday + 'T00:15Z' : sunday + 'T' + reopen + ':00Z');
      for (const t of [end, end + 14 * 3600000, start - 1]) assert.equal(isInstrumentSessionOpen(instrument,t), false, symbol);
      for (const t of [end - 1, start]) assert.equal(isInstrumentSessionOpen(instrument,t), true, symbol);
    }
  });
}

test('a fresh or replayed quote cannot enable market, pending or manual index orders on Saturday', () => {
  const nowMs = Date.parse('2026-12-19T00:30Z');
  const account = { status:'ACTIVE', tradingEnabled:true, currency:'USD', leverage:100, state:{ balance:'10000', equity:'10000' } };
  for (const symbol of symbols) {
    const instrument = index(symbol);
    const quote = { symbol, bid:100, ask:101, providerTimestampMs:nowMs, receivedAtMs:nowMs, isStale:false, sessionOpen:true };
    const args = { account, instrument, quote, nowMs, volume:'0.01', side:'BUY' };
    const closed = { code:'MARKET_SESSION_CLOSED' };
    assert.throws(() => planMarketOpen(args), closed);
    assert.throws(() => planPendingOrder({ ...args, type:'LIMIT', limitPrice:'99' }), closed);
    assert.throws(() => assertManualCloseSessionOpen({ instrument, nowMs }), closed);
  }
});

test('continuous crypto, explicit hours, holidays, overrides and disabled markets retain their own rules', () => {
  const now = Date.parse('2026-12-19T12:00Z');
  const i = index('US100');
  const saturday = { days:[6], open:'11:00', close:'13:00' };
  assert.equal(isInstrumentSessionOpen({ ...i, symbol:'BTCUSD', assetClass:'CRYPTO' },now), true);
  assert.equal(isInstrumentSessionOpen({ ...i, tradingSessions:[saturday] },now), true);
  assert.equal(isInstrumentSessionOpen({ ...i, sessionOverrides:[{ date:'2026-12-19',sessions:[saturday] }] },now), true);
  assert.equal(isInstrumentSessionOpen({ ...i, sessionOverrides:[{ date:'2026-12-25',closed:true }] },now), false);
  const weekday = Date.parse('2026-12-21T12:00Z');
  assert.equal(isInstrumentSessionOpen(i,weekday), true);
  assert.equal(isInstrumentSessionOpen({ ...i, tradingHolidays:['2026-12-21'] },weekday), false);
  assert.equal(isInstrumentSessionOpen({ ...i, status:'HALTED' },weekday), false);
});
