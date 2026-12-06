'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { collect, rates, summarizeStatus, planSummary, COLLECTIONS } = require('../scripts/mongo-resource-diagnostics');

test('status summaries exclude host, query data and credentials; missing fields are null', () => {
  const s = summarizeStatus({ host: 'private-host', mem: { resident: 100 }, opcounters: { query: 5 }, wiredTiger: { cache: { 'maximum bytes configured': 100, 'bytes currently in the cache': 40 } } });
  assert.equal(s.processMemoryMiB.resident, 100);
  assert.equal(s.connections.current, null);
  assert.equal(s.operationCounters.query, 5);
  assert.equal(s.cache['bytes currently in the cache'], 40);
  assert.ok(!JSON.stringify(s).includes('private-host'));
});
test('rates use elapsed time and reject counter resets', () => {
  const a = summarizeStatus({ uptime: 10, opcounters: { query: 50, update: 20 } });
  const b = summarizeStatus({ uptime: 12, opcounters: { query: 60, update: 1 } });
  assert.equal(rates(a, b, 2).operationCounters.query, 5);
  assert.equal(rates(a, b, 2).operationCounters.update, null);
  assert.equal(rates(b, a, 2).operationCounters.query, null);
});
test('planner summary exposes stage/index names only', () => {
  assert.deepEqual(planSummary({ queryPlanner: { winningPlan: { stage: 'FETCH', filter: { secret: 'private' }, inputStage: { stage: 'IXSCAN', indexName: 'symbol_1' } } } }), { stages: ['FETCH', 'IXSCAN'], indexes: ['symbol_1'] });
});
test('collector uses only bounded metadata commands and planner-only explain', async () => {
  let calls = [], n = 0, t = 0;
  const db = {
    admin: () => ({ command: async cmd => {
      calls.push(cmd); n++;
      return { uptime: 100 + n, opcounters: { query: n * 10 },
        wiredTiger: { cache: { 'maximum bytes configured': 100, 'bytes currently in the cache': 25 } } };
    }}),
    command: async cmd => {
      calls.push(cmd);
      if (cmd.explain) return { queryPlanner: { winningPlan: { stage: 'IXSCAN', indexName: 'idx' } } };
      return { count: 4, storageSize: 10 };
    },
    collection: () => ({ aggregate: (pipeline, options) => {
      assert.deepEqual(pipeline, [{ $indexStats: {} }]);
      assert.equal(options.maxTimeMS, 3000);
      return { limit: n => { assert.equal(n, 64); return { toArray: async () => [{ name: 'idx', host: 'private-host', accesses: { ops: 7 } }] }; } };
    } }),
  };
  const out = await collect(db, { sampleMs: 2000, delay: async ms => { t += ms; }, clock: () => t });
  assert.equal(out.cacheUtilizationPercent, 25);
  assert.equal(out.ratesPerSecond.operationCounters.query, 5);
  assert.equal(out.collections.length, COLLECTIONS.length);
  assert.equal(out.candleQueryPlan.data.stages[0], 'IXSCAN');
  assert.equal(calls.filter(c => c.serverStatus).length, 2);
  assert.equal(calls.find(c => c.explain).verbosity, 'queryPlanner');
  assert.ok(calls.every(c => c.serverStatus || c.dbStats || c.collStats || c.explain));
  assert.ok(!JSON.stringify(out).includes('private-host'));
});
test('permission failures are explicit and raw errors never escape into report', async () => {
  const deny = async () => { throw Object.assign(new Error('mongodb://secret'), { code: 13 }); };
  const db = { admin: () => ({ command: deny }), command: deny };
  const out = await collect(db, { sampleMs: 1000, delay: async () => {}, clock: () => 0 });
  assert.equal(out.status.ok, false);
  assert.equal(out.status.error.code, 13);
  assert.equal(out.ratesPerSecond, null);
  assert.ok(!JSON.stringify(out).includes('secret'));
  assert.ok(out.collections.every(c => c.indexes.skipped));
});
test('invalid sampling interval rejected before accessing database', async () => {
  await assert.rejects(collect({}, { sampleMs: 0 }), /Sample interval/);
});
