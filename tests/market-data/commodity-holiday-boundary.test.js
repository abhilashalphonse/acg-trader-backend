'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ACG_INSTRUMENT_CATALOG } = require('../../src/modules/instruments/instrument-catalog');
const { holidaySessionOverrides } = require('../../src/modules/instruments/holiday-session-overrides');
const {
  isInstrumentSessionOpen, candleOverlapsInstrumentSession,
  nextWeekendCloseTimeMs,
} = require('../../src/modules/instruments/session-calendar');
const { MarketHistoryService } = require('../../src/modules/market-data/history.service');
const { ProviderHistoryCache } = require('../../src/modules/market-data/history-cache');
const { Candle } = require('../../src/modules/market-data/candle.model');
const { candleOverlapsOpenSession } = require('../../scripts/cleanup-out-of-session-candles');

const ms = input => Date.parse(input);
const catalog = symbol => {
  const instrument = ACG_INSTRUMENT_CATALOG.find(item => item.symbol === symbol);
  assert.ok(instrument, symbol);
  return { ...instrument, status: 'ACTIVE', configured: true, provider: 'twelve-data' };
};

test('2026 Thanksgiving exceptions are instrument-specific and do not close FX or unreviewed commodities',()=>{
  for(const symbol of ['XAUUSD','XAGUSD','XPTUSD','XPDUSD']) {
    const instrument=catalog(symbol);
    assert.equal(instrument.timezone,'America/New_York');
    assert.equal(instrument.sessionOverrides.length,2);
    assert.equal(isInstrumentSessionOpen(instrument,ms('2026-11-26T19:25:00Z')),true,symbol);
    assert.equal(isInstrumentSessionOpen(instrument,ms('2026-11-26T19:30:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(instrument,ms('2026-11-26T22:55:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(instrument,ms('2026-11-26T23:00:00Z')),true,symbol);
    assert.equal(isInstrumentSessionOpen(instrument,ms('2026-11-27T19:40:00Z')),true,symbol);
    assert.equal(isInstrumentSessionOpen(instrument,ms('2026-11-27T19:45:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(instrument,ms('2026-11-28T12:00:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(instrument,ms('2026-11-29T21:55:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(instrument,ms('2026-11-29T22:00:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(instrument,ms('2026-11-29T23:00:00Z')),true,symbol);
    assert.equal(nextWeekendCloseTimeMs(instrument,ms('2026-11-27T17:00:00Z')),ms('2026-11-27T19:45:00Z'));
  }
  assert.deepEqual(holidaySessionOverrides('EURUSD'),[]);
  assert.equal(holidaySessionOverrides('XPTUSD').length,2);
  assert.equal(isInstrumentSessionOpen(catalog('EURUSD'),ms('2026-11-27T20:00:00Z')),true);
  assert.equal(isInstrumentSessionOpen(catalog('XPTUSD'),ms('2026-11-27T20:00:00Z')),false);
});

test('fully closed five-minute holiday flat bars are rejected while legitimate flat bars inside an open session remain valid',()=>{
  const gold=catalog('XAUUSD');
  assert.equal(candleOverlapsInstrumentSession(gold,ms('2026-11-27T19:40:00Z'),ms('2026-11-27T19:45:00Z')),true);
  assert.equal(candleOverlapsInstrumentSession(gold,ms('2026-11-27T19:45:00Z'),ms('2026-11-27T19:50:00Z')),false);
  assert.equal(candleOverlapsInstrumentSession(gold,ms('2026-11-27T21:55:00Z'),ms('2026-11-27T22:00:00Z')),false);
  assert.equal(candleOverlapsInstrumentSession(gold,ms('2026-11-29T21:55:00Z'),ms('2026-11-29T22:00:00Z')),false);
  assert.equal(candleOverlapsInstrumentSession(gold,ms('2026-11-29T22:00:00Z'),ms('2026-11-29T22:05:00Z')),false);
  assert.equal(candleOverlapsInstrumentSession(gold,ms('2026-11-29T23:00:00Z'),ms('2026-11-29T23:05:00Z')),true);
  // H4 spanning a reopen is not fully closed and must be preserved.
  assert.equal(candleOverlapsInstrumentSession(gold,ms('2026-11-29T20:00:00Z'),ms('2026-11-30T00:00:00Z')),true);
  assert.equal(candleOverlapsOpenSession(gold,ms('2026-11-27T19:45:00Z'),ms('2026-11-27T19:50:00Z')),false);
});

test('provider history filters stale flat candles after early close, preserving real open-session flat candles and Sunday reopen',async()=>{
  const instrument=catalog('XAUUSD');
  const at=[
    ['2026-11-27T19:35:00Z',3670,3670,3670,3670],
    ['2026-11-27T19:40:00Z',3670,3670,3670,3670],
    ['2026-11-27T19:45:00Z',3670,3670,3670,3670],
    ['2026-11-27T19:50:00Z',3670,3670,3670,3670],
    ['2026-11-27T20:00:00Z',3670,3670,3670,3670],
    ['2026-11-28T12:00:00Z',3670,3670,3670,3670],
    ['2026-11-29T21:55:00Z',3670,3670,3670,3670],
    ['2026-11-29T22:00:00Z',3670,3670,3670,3670],
    ['2026-11-29T23:00:00Z',3661,3664,3660,3663],
    ['2026-11-29T23:05:00Z',3663,3667,3662,3666],
  ];
  const source=at.map(([at,open,high,low,close])=>({
    openTimeMs:ms(at),closeTimeMs:ms(at)+300000,open,high,low,close,complete:true,
  }));
  const oldFind=Candle.find;
  Candle.find=()=>({ sort(){return this;}, limit(){return this;}, async lean(){return [];} });
  const history=new MarketHistoryService({
    adapter:{ supportsHistory(){return true;},async fetchHistorical(){return source;} },
    instrumentRegistry:{
      get(){return instrument;},provider(){return 'twelve-data';},providerSymbol(){return 'XAU/USD';},
    },
    historyCache:new ProviderHistoryCache(),
    logger:{warn(){},error(){}},
  });
  try {
    const bars=await history.getCandles({symbol:'XAUUSD',timeframe:'5m',limit:50});
    assert.deepEqual(bars.map(b=>b.openTimeMs),[
      ms('2026-11-27T19:35:00Z'),ms('2026-11-27T19:40:00Z'),
      ms('2026-11-29T23:00:00Z'),ms('2026-11-29T23:05:00Z'),
    ]);
    assert.ok(bars.some(b=>b.open===b.high&&b.high===b.low&&b.low===b.close),
      'a genuinely flat bar before closure is retained');
  }finally{Candle.find=oldFind;}
});
