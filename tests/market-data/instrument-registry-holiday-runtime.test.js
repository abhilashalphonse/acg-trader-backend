'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const { Instrument }=require('../../src/modules/instruments/instrument.model');
const { ACG_INSTRUMENT_CATALOG }=require('../../src/modules/instruments/instrument-catalog');
const { InstrumentRegistry }=require('../../src/modules/market-data/instrument-registry');
const { isInstrumentSessionOpen, candleOverlapsInstrumentSession }=require('../../src/modules/instruments/session-calendar');
const { filterBarsToTradingSession }=require('../../src/modules/market-data/history.service');

const when=iso=>Date.parse(iso);
const bySymbol=symbol=>ACG_INSTRUMENT_CATALOG.find(item=>item.symbol===symbol);

test('Mongo-catalog holiday overrides survive actual registry load and control REST and tick session checks',async()=>{
  const original=Instrument.findOne;
  const symbols=['XAUUSD','XAGUSD','XPTUSD','XPDUSD','EURUSD'];
  Instrument.findOne=({symbol})=>({lean:async()=>({...bySymbol(symbol),status:'ACTIVE',scheduleVersion:2})});
  const reg=new InstrumentRegistry({symbols,defaultMaxQuoteAgeMs:30000,logger:{warn(){}}});
  try {
    await reg.load();
    for(const symbol of symbols.slice(0,4)){
      const current=reg.get(symbol);
      assert.equal(current.timezone,'America/New_York');
      assert.equal(current.sessionOverrides.length,2,symbol);
      assert.ok(Object.isFrozen(current.sessionOverrides),symbol);
      assert.ok(Object.isFrozen(current.sessionOverrides[0].sessions),symbol);
      assert.equal(current.scheduleVersion,2);
      assert.equal(isInstrumentSessionOpen(current,when('2026-11-27T19:40:00Z')),true,symbol);
      assert.equal(isInstrumentSessionOpen(current,when('2026-11-27T19:45:00Z')),false,symbol);
      assert.equal(isInstrumentSessionOpen(current,when('2026-11-27T21:59:00Z')),false,symbol);
      assert.equal(isInstrumentSessionOpen(current,when('2026-11-29T22:55:00Z')),false,symbol);
      assert.equal(isInstrumentSessionOpen(current,when('2026-11-29T23:00:00Z')),true,symbol);
      const bars=[
        {openTimeMs:when('2026-11-27T19:40:00Z'),open:100,high:100,low:100,close:100},
        {openTimeMs:when('2026-11-27T19:45:00Z'),open:100,high:100,low:100,close:100},
        {openTimeMs:when('2026-11-27T20:00:00Z'),open:100,high:100,low:100,close:100},
        {openTimeMs:when('2026-11-29T22:00:00Z'),open:100,high:100,low:100,close:100},
        {openTimeMs:when('2026-11-29T23:00:00Z'),open:101,high:102,low:100,close:101},
      ];
      assert.deepEqual(filterBarsToTradingSession(bars,current,'5m').map(x=>x.openTimeMs),[
        when('2026-11-27T19:40:00Z'),when('2026-11-29T23:00:00Z'),
      ]);
    }
    assert.deepEqual(reg.get('EURUSD').sessionOverrides,[]);
    assert.equal(isInstrumentSessionOpen(reg.get('EURUSD'),when('2026-11-27T20:00:00Z')),true);
  }finally{Instrument.findOne=original;}
});

test('registry safely handles missing/invalid override documents without allowing stale holiday restrictions on other instruments',async()=>{
 const original=Instrument.findOne;
 Instrument.findOne=({symbol})=>({lean:async()=>symbol==='XAUUSD'
   ?{...bySymbol('XAUUSD'),sessionOverrides:[
       {date:'invalid',closed:true,sessions:[]},
       {date:'2026-11-27',closed:true,sessions:[]},
      ],status:'ACTIVE'}
   :null});
 const reg=new InstrumentRegistry({symbols:['XAUUSD','TEST'],defaultMaxQuoteAgeMs:30000,logger:{warn(){}}});
 try{
  await reg.load();
  assert.deepEqual(reg.get('XAUUSD').sessionOverrides.map(x=>x.date),['2026-11-27']);
  assert.equal(isInstrumentSessionOpen(reg.get('XAUUSD'),when('2026-11-27T15:00:00Z')),false);
  assert.deepEqual(reg.get('TEST').sessionOverrides,[]);
 }finally{Instrument.findOne=original;}
});
