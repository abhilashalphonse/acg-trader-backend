'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ACG_INSTRUMENT_CATALOG } = require('../../src/modules/instruments/instrument-catalog');
const { SUPPORTED_DAILY_BREAK_SYMBOLS, SUPPORTED_COMMODITY_SESSION_SYMBOLS, commoditySessionProfile } = require('../../src/modules/instruments/commodity-session-profiles');
const { isInstrumentSessionOpen, candleOverlapsInstrumentSession } = require('../../src/modules/instruments/session-calendar');
const { filterBarsToTradingSession } = require('../../src/modules/market-data/history.service');

const ms = date => Date.parse(date);
const instrument = symbol => {
  const spec = ACG_INSTRUMENT_CATALOG.find(item => item.symbol === symbol);
  assert.ok(spec,symbol);
  return {...spec,status:'ACTIVE'};
};
const candle = (iso, extras={}) => ({openTimeMs:ms(iso),open:3500,high:3500,low:3500,close:3500,...extras});
const march='2026-03-09'; // New York on EDT, UTC-4
const november='2026-11-30'; // New York on EST, UTC-5

test('all 20 commodities use individually verified exchange-calendar product sessions',()=>{
  assert.deepEqual(SUPPORTED_DAILY_BREAK_SYMBOLS,[
    'XAUUSD','XAGUSD','XPTUSD','XPDUSD','COPPER','ALUMINUM',
    'WTIUSD','NGASUSD','GASOLINE','HEATOIL',
  ]);
  for(const symbol of SUPPORTED_DAILY_BREAK_SYMBOLS) {
    const item=instrument(symbol);
    assert.equal(item.timezone,'America/New_York',symbol);
    assert.ok(item.tradingSessions.length===4,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms(november+'T21:55:00Z')),true,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms(november+'T22:00:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms(november+'T22:55:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms(november+'T23:00:00Z')),true,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms(march+'T20:55:00Z')),true,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms(march+'T21:00:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms(march+'T21:55:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms(march+'T22:00:00Z')),true,symbol);
  }
  const catalogCommodities=ACG_INSTRUMENT_CATALOG.filter(item=>['METAL','ENERGY','OTHER'].includes(item.assetClass)).map(item=>item.symbol);
  assert.equal(catalogCommodities.length,20);
  assert.deepEqual(new Set(SUPPORTED_COMMODITY_SESSION_SYMBOLS),new Set(catalogCommodities));
  for(const symbol of catalogCommodities) assert.ok(commoditySessionProfile(symbol),symbol);
  assert.equal(commoditySessionProfile('EURUSD'),null);
  assert.equal(instrument('EURUSD').timezone,'UTC');
});

test('Sunday reopen, Friday close and DST shift are anchored to New York, not hardcoded UTC',()=>{
  for(const symbol of ['XAUUSD','WTIUSD','NGASUSD','COPPER']) {
    const item=instrument(symbol);
    for(const [t,open] of [
      ['2026-11-29T22:59:00Z',false],
      ['2026-11-29T23:00:00Z',true],
      ['2026-11-27T19:45:00Z',true],
      ['2026-07-05T21:59:00Z',false],
      ['2026-07-05T22:00:00Z',true],
      ['2026-07-10T20:59:00Z',true],
      ['2026-07-10T21:00:00Z',false],
    ]) {
      if(symbol==='XAUUSD' && t==='2026-11-27T19:45:00Z')
        assert.equal(isInstrumentSessionOpen(item,ms(t)),false,symbol);
      else assert.equal(isInstrumentSessionOpen(item,ms(t)),open,`${symbol} ${t}`);
    }
  }
});

test('provider and local historical flat bars are excluded only when fully outside verified product sessions',()=>{
  for(const symbol of ['XAUUSD','XAGUSD','XPTUSD','XPDUSD','WTIUSD','NGASUSD','COPPER','ALUMINUM']) {
    const item=instrument(symbol);
    const bars=[
      candle('2026-11-30T21:55:00Z'),
      candle('2026-11-30T22:00:00Z'),
      candle('2026-11-30T22:25:00Z'),
      candle('2026-11-30T22:55:00Z'),
      candle('2026-11-30T23:00:00Z',{open:3501,high:3502,low:3501,close:3502}),
    ];
    const filtered=filterBarsToTradingSession(bars,item,'5m');
    assert.deepEqual(filtered.map(row=>row.openTimeMs),[
      ms('2026-11-30T21:55:00Z'),ms('2026-11-30T23:00:00Z'),
    ],symbol);
    // A genuine unchanged-price bar before the break is not synthetic.
    assert.equal(filtered[0].open===filtered[0].high && filtered[0].high===filtered[0].low, true,symbol);
    assert.equal(candleOverlapsInstrumentSession(item,ms('2026-11-30T22:00:00Z'),ms('2026-11-30T22:05:00Z')),false);
    // Higher timeframe bars spanning any open minutes are preserved.
    assert.equal(candleOverlapsInstrumentSession(item,ms('2026-11-30T20:00:00Z'),ms('2026-12-01T00:00:00Z')),true);
  }
});

test('legacy fabricated commodity candles never reappear even during ICE Brent open hours',()=>{
  const unverified=instrument('XBRUSD');
  const rows=[
    candle('2026-11-30T12:00:00Z',{synthetic:true,source:'SYNTHETIC'}),
    candle('2026-11-30T12:05:00Z',{synthetic:false,source:'LIVE'}),
    candle('2026-11-30T12:10:00Z',{synthetic:false,source:'BACKFILL'}),
  ];
  assert.deepEqual(filterBarsToTradingSession(rows,unverified,'5m').map(r=>r.openTimeMs),
    [ms('2026-11-30T12:05:00Z'),ms('2026-11-30T12:10:00Z')]);
});

test('holiday early closes remain in effect after changing session timezone to New York',()=>{
  for(const symbol of ['XAUUSD','XAGUSD','XPTUSD','XPDUSD']) {
    const item=instrument(symbol);
    assert.equal(isInstrumentSessionOpen(item,ms('2026-11-26T19:25:00Z')),true,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms('2026-11-26T19:30:00Z')),false,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms('2026-11-26T23:00:00Z')),true,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms('2026-11-27T19:40:00Z')),true,symbol);
    assert.equal(isInstrumentSessionOpen(item,ms('2026-11-27T19:45:00Z')),false,symbol);
  }
});

test('ICE Brent London closing and opening times reject out-of-session provider bars',()=>{
  const brent=instrument('XBRUSD');
  assert.equal(brent.timezone,'Europe/London');
  for(const [utc,open] of [
    ['2026-11-30T00:59:00Z',false],['2026-11-30T01:00:00Z',true],
    ['2026-11-30T22:59:00Z',true],['2026-11-30T23:00:00Z',false],
    ['2026-12-01T00:59:00Z',false],['2026-12-01T01:00:00Z',true],
  ]) assert.equal(isInstrumentSessionOpen(brent,ms(utc)),open,utc);
});

test('CBOT grains trade split overnight and day sessions in Chicago timezone',()=>{
  for(const symbol of ['CORN','WHEAT','SOYBEAN']){
    const grain=instrument(symbol);
    assert.equal(grain.timezone,'America/Chicago');
    for(const [utc,open] of [
      ['2026-11-30T00:59:00Z',false],['2026-11-30T01:00:00Z',true],
      ['2026-11-30T13:44:00Z',true],['2026-11-30T13:45:00Z',false],
      ['2026-11-30T14:29:00Z',false],['2026-11-30T14:30:00Z',true],
      ['2026-11-30T19:19:00Z',true],['2026-11-30T19:20:00Z',false],
      ['2026-11-30T23:59:00Z',false],['2026-12-01T01:00:00Z',true],
    ]) assert.equal(isInstrumentSessionOpen(grain,ms(utc)),open,`${symbol} ${utc}`);
  }
});

test('ICE US agricultural and CME livestock symbols keep their separate daytime/overnight windows',()=>{
  const checks={
    SUGAR:[['2026-11-30T08:29:00Z',false],['2026-11-30T08:30:00Z',true],['2026-11-30T18:00:00Z',false]],
    COFFEE:[['2026-11-30T09:14:00Z',false],['2026-11-30T09:15:00Z',true],['2026-11-30T18:30:00Z',false]],
    COCOA:[['2026-11-30T09:44:00Z',false],['2026-11-30T09:45:00Z',true],['2026-11-30T18:30:00Z',false]],
    COTTON:[['2026-11-30T01:59:00Z',false],['2026-11-30T02:00:00Z',true],['2026-11-30T19:20:00Z',false]],
    CATTLE:[['2026-11-30T14:29:00Z',false],['2026-11-30T14:30:00Z',true],['2026-11-30T19:05:00Z',false]],
    HOGS:[['2026-11-30T14:29:00Z',false],['2026-11-30T14:30:00Z',true],['2026-11-30T19:05:00Z',false]],
  };
  for(const [symbol,entries] of Object.entries(checks)){
    const item=instrument(symbol);
    for(const [utc,open] of entries)
      assert.equal(isInstrumentSessionOpen(item,ms(utc)),open,`${symbol} ${utc}`);
  }
});
