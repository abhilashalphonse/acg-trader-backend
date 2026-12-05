'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { collect } = require('../scripts/mongo-resource-diagnostics');

test('Phase 1A real MongoDB smoke (isolated localhost replica set only)', {
  skip: process.env.ACG_MONGO_DIAGNOSTIC_SMOKE !== '1',
  timeout: 60000,
}, async () => {
  // Never reuse MONGODB_URI or arbitrary hostnames for fixture writes.
  const uri = 'mongodb://127.0.0.1:27017/acg_trader_staging?replicaSet=rs0&directConnection=true';
  const { MongoClient } = require('mongoose').mongo;
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  try {
    const db = client.db();
    const hello = await db.admin().command({ hello: 1 });
    assert.equal(hello.setName, 'rs0');
    assert.equal(hello.isWritablePrimary, true);
    // Refuse to touch a non-empty fixture database.
    assert.equal((await db.listCollections({}, { nameOnly: true }).toArray()).length, 0);
    const candles = db.collection('candles');
    await candles.createIndex({ symbol: 1, timeframe: 1, openTime: 1 }, { unique: true });
    await candles.insertOne({ symbol: 'EURUSD', timeframe: '1m', openTime: new Date(0), fixture: true });
    const before = await candles.find({}).toArray();
    const indexesBefore = await candles.indexes();
    const report = await collect(db, { sampleMs: 1000 });
    assert.equal(report.status.ok, true);
    assert.equal(report.database.ok, true);
    assert.ok(report.status.data.cache['maximum bytes configured'] > 0);
    assert.ok(report.status.data.connections.current > 0);
    assert.ok(report.ratesPerSecond.operationCounters.command >= 0);
    const c = report.collections.find(c => c.name === 'candles');
    assert.equal(c.stats.ok, true);
    assert.equal(c.stats.data.count, 1);
    assert.equal(c.indexes.ok, true);
    assert.ok(c.indexes.data.some(i => i.name === 'symbol_1_timeframe_1_openTime_1'));
    assert.equal(report.candleQueryPlan.ok, true);
    assert.ok(report.candleQueryPlan.data.stages.includes('IXSCAN'));
    assert.deepEqual(await candles.find({}).toArray(), before);
    assert.deepEqual(await candles.indexes(), indexesBefore);
    assert.ok(!JSON.stringify(report).includes('fixture":true'));
    console.log('PHASE_1A_REAL_MONGO_SMOKE_PASSED');
  } finally { await client.close(); }
});
