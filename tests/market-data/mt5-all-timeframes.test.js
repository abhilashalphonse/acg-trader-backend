'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CandleEngine } = require('../../src/modules/market-data/candle-engine');
const { ClosedCandleReconciler } = require('../../src/modules/market-data/closed-candle-reconciler');
const { Mt5HistoryAudit, validMt5Bar } = require('../../src/modules/market-data/mt5-history-audit');
const { TIMEFRAME_MS } = require('../../src/modules/market-data/market.constants');

const frames = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'];
const boundary = Date.parse('2025-01-06T00:00:00Z'); // Monday UTC
const registry = {
  get: symbol => ({ symbol, provider: 'mt5', assetClass: 'CRYPTO', status: 'ACTIVE', configured: true, tradingSessions: [] }),
  providerSymbol: symbol => symbol + '.s',
  providerSubscriptions: () => [{ symbol: 'BTCUSD', providerSymbol: 'BTCUSD.s', provider: 'mt5' }],
};
function rate(openTimeMs) {
  return { openTimeMs, open: 100, high: 102, low: 98, close: 99, brokerTickVolume: 42, providerVolume: null };
}
function stored(openTimeMs) {
  return { ...rate(openTimeMs), openTime: new Date(openTimeMs), closeTime: new Date(openTimeMs + 60000),
    close: 100, _id: String(openTimeMs), updatedAt: new Date(openTimeMs + 61000), symbol: 'BTCUSD',
    timeframe: '1m', provider: 'mt5', tickCount: 9, synthetic: false, complete: true };
}

test('84 MT5 symbols at a Monday rollover drain all eight frames, including rechecks and new minutes', async () => {
  let now = boundary;
  const eventBus = new EventEmitter(), writes = [], requests = [];
  const engine = new CandleEngine({ eventBus, timeframes: frames, persistTimeframes: frames,
    maxSyntheticGapBars: 0, instrumentRegistry: registry, persistCandle: async c => writes.push(c) });
  const worker = new ClosedCandleReconciler({ eventBus, instrumentRegistry: registry, candleEngine: engine,
    now: () => now, setIntervalImpl: () => null, clearIntervalImpl() {},
    audit: { runNext: async () => {}, status: () => ({}) },
    adapter: { fetchHistorical: async ({provider,providerSymbol,timeframe,beforeMs}) => {
      requests.push({provider,providerSymbol,timeframe,beforeMs,now});
      return [rate(beforeMs - TIMEFRAME_MS[timeframe])];
    } } });
  worker.start();
  try {
    const symbols = Array.from({length:84}, (_,i) => 'SYM' + i);
    const seed = t => symbols.forEach(symbol => engine.processTick({symbol, timeMs: t, price: 105, source:'mt5'}));
    seed(boundary - 1);
    seed(boundary);
    assert.equal(worker.status().pending, 672);
    for (let ms = 0; ms <= 360000; ms += 125) {
      now = boundary + ms;
      if (ms && ms <= 240000 && ms % 60000 === 0) seed(now);
      await worker.runDue();
    }
    const status = worker.status();
    assert.equal(status.pending + status.failed + status.dropped + status.exhausted, 0);
    assert.equal(status.corrected, 84 * 12);
    assert.equal(status.reconciled, 84 * 12 * 2);
    assert.equal(writes.filter(c => c.source === 'CORRECTION').length, 84 * 12);
    assert(requests.every((r,i) => r.provider === 'mt5' && r.providerSymbol.endsWith('.s')
      && r.now >= r.beforeMs + 15000 && (!i || r.now - requests[i-1].now >= 125)));
    for (const timeframe of frames) {
      assert.equal(status.checkedByTimeframe[timeframe], 168 * (timeframe === '1m' ? 5 : 1));
      assert.equal(engine.getCurrent('SYM0',timeframe).open,105);
      assert.equal(engine.getLastClosed('SYM0',timeframe).close,99);
    }
  } finally { await worker.stop(); await engine.stop(); }
});

test('restart audit corrects only stored closed MT5 rows and never creates live state', async () => {
  const eventBus = new EventEmitter(), writes = [], events = [], invalidated = [];
  eventBus.on('market.candle.corrected', c => events.push(c));
  const engine = new CandleEngine({eventBus, instrumentRegistry:registry, timeframes:frames,
    persistTimeframes:frames, maxSyntheticGapBars:0, persistCandle: async (bar,doc) => {
      writes.push([bar,doc._id]);
      return doc.openTimeMs !== boundary - 120000;
    }});
  const pending = new Map([['BTCUSD:1m:' + (boundary - 180000), {}]]);
  const rows = Array.from({length:7},(_,i) => stored(boundary - (i+1)*60000));
  rows[4].synthetic = true;
  rows[5].provider = 'twelve-data';
  const audit = new Mt5HistoryAudit({instrumentRegistry:registry, candleEngine:engine,
    load:async()=>rows, now:()=>boundary+20000, invalidateHistory:(...args)=>invalidated.push(args),
    adapter:{fetchHistorical:async()=>rows.map(r=>rate(r.openTimeMs)).slice(0,6)
      .map((r,i)=>i===3?{...r,complete:false}:r)}});
  await audit.runNext(()=>true,pending);
  assert.equal(writes.length,2);
  assert.equal(writes[0][0].close,99);
  assert.equal(writes[0][0].tickCount,42);
  assert.equal(writes[0][1],rows[0]._id);
  assert.equal(audit.status().corrected,1);
  assert.equal(audit.status().conflicts,1);
  assert.deepEqual(invalidated,[['BTCUSD','1m']]);
  assert.equal(events.length,0);
  assert.equal(engine.getCurrent('BTCUSD','1m'),null);
  assert.equal(engine.getLastClosed('BTCUSD','1m'),null);
  await engine.stop();
});

test('audit isolates failures, resumes on the next series and ignores responses on shutdown', async () => {
  const visited = [];
  const audit = new Mt5HistoryAudit({instrumentRegistry:registry,
    load:async(s,tf)=>{visited.push(tf); if(tf==='1m')throw Error('offline');return [stored(boundary-60000)];},
    adapter:{fetchHistorical:async()=>{throw Error('not running')}}});
  await audit.runNext(()=>true,new Map());
  await audit.runNext(()=>false,new Map());
  assert.deepEqual(visited,['1m','5m']);
  assert.equal(audit.status().failed,1);
  assert.equal(audit.status().corrected,0);
});

test('rejects unfinished, misaligned, cross-provider and invalid rates and accepts genuine flat bars', () => {
  const check=(bar,tf='1m')=>validMt5Bar(bar,tf,bar.openTimeMs,boundary+61000);
  assert(check({...rate(boundary),high:100,low:100,close:100}));
  for(const delta of [{high:99},{low:101},{high:Infinity},{low:0},{close:null},{complete:false},
    {snapshotComplete:false},{openTimeMs:boundary+1},{openTimeMs:boundary+60000},{provider:'other'},
    {synthetic:true},{closeTimeMs:boundary+70000}]) assert(!check({...rate(boundary),...delta}));
  assert(!check(rate(boundary),'1s'));
  assert(!check(rate(boundary-86400000*8),'1w'));
});

test('historical rates must agree across independent reads', async () => {
  let calls = 0, writes = 0;
  const audit = new Mt5HistoryAudit({instrumentRegistry:registry,
    load:async()=>[stored(boundary-60000)], now:()=>boundary+20000,
    candleEngine:{reconcileCompletedCandle:async()=>{writes++;}},
    adapter:{fetchHistorical:async()=>[{...rate(boundary-60000),close:++calls===1?98:99}]}});
  await audit.runNext(()=>true,new Map());
  assert.equal(writes,0);
  assert.equal(audit.status().conflicts,1);
});

const localTest = 'mongodb://127.0.0.1:27017/acg_trader_test?replicaSet=rs0';
test('MongoDB MT5 repair saves the first before-image, rejects races, and never inserts a bar', {
  skip: process.env.NODE_ENV !== 'test' || process.env.MONGODB_URI !== localTest,
}, async () => {
  const mongoose = require('mongoose');
  const { Candle } = require('../../src/modules/market-data/candle.model');
  const { persistCandleToMongo } = require('../../src/modules/market-data/candle-engine');
  await mongoose.connect(localTest, {dbName:'mt5_candle_test_' + process.pid,serverSelectionTimeoutMS:3000});
  try {
    const row = {...stored(boundary - 60000), expiresAt: new Date(Date.now()+3600000), source:'LIVE'};
    delete row._id;
    const original = await Candle.create(row);
    const get = () => Candle.collection.findOne({_id:original._id});
    const snapshot = await get();
    const update = {...row,source:'CORRECTION',closeTimeMs:boundary,close:99,tickCount:42};
    assert.equal(await persistCandleToMongo(update,snapshot),true);
    let revised=await get();
    assert.equal(+revised.close,99);
    assert.equal(+revised.mt5Original.close,100);
    assert.equal(revised.mt5Original.tickCount,9);
    assert.equal(revised.tickCount,42);
    assert.equal((await Candle.findById(original._id).lean()).mt5Original,undefined);
    assert.equal(await persistCandleToMongo({...update,close:98},revised),true);
    assert.equal(+(await get()).mt5Original.close,100);
    assert.equal(await persistCandleToMongo(update,{...snapshot,updatedAt:new Date(0)}),false);
    assert.equal(+(await get()).close,98);
    assert.equal(await persistCandleToMongo({...update,symbol:'NOTSTORED'}),false);
    assert.equal(await Candle.countDocuments(),1);
    await Candle.collection.updateOne({_id:original._id},{$set:{expiresAt:new Date(0)}});
    assert.equal(await persistCandleToMongo(update),false);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
