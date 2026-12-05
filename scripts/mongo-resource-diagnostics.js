'use strict';

// Operator-only, on-demand diagnostics. No application startup, writes,
// profiling changes, index changes, query text, credentials or document data.
const { performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');

const COLLECTIONS = Object.freeze([
  'candles', 'tradingaccounts', 'positions', 'orders', 'deals',
  'accountledgers', 'idempotencyrecords', 'platformeventoutboxes',
  'reconciliationreports', 'tradersessions', 'accountaccessgrants',
]);
const LIMIT_MS = 3000;
const OPERATIONS = ['insert', 'query', 'update', 'delete', 'getmore', 'command'];
const CACHE_FIELDS = [
  'maximum bytes configured', 'bytes currently in the cache',
  'tracked dirty bytes in the cache', 'pages read into cache',
  'pages written from cache', 'unmodified pages evicted',
  'modified pages evicted', 'pages requested from the cache',
  'application threads page read from disk to cache count',
  'application threads page read from disk to cache time (usecs)',
];

function numberOrNull(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function pick(source, keys) {
  return Object.fromEntries(keys.map(key => [key, numberOrNull(source?.[key])]));
}
function safeError(error) {
  return { code: typeof error?.code === 'number' ? error.code : null };
}
async function attempt(fn) {
  try { return { ok: true, data: await fn() }; }
  catch (error) { return { ok: false, error: safeError(error) }; }
}
function summarizeStatus(s) {
  return {
    uptimeSeconds: numberOrNull(s.uptime),
    processMemoryMiB: pick(s.mem, ['resident', 'virtual']),
    connections: pick(s.connections, ['current', 'available', 'totalCreated', 'active']),
    operationCounters: pick(s.opcounters, OPERATIONS),
    network: pick(s.network, ['bytesIn', 'bytesOut', 'numRequests']),
    cache: pick(s.wiredTiger?.cache, CACHE_FIELDS),
    documentMetrics: pick(s.metrics?.document, ['returned', 'inserted', 'updated', 'deleted']),
    queryExecutor: pick(s.metrics?.queryExecutor, ['scanned', 'scannedObjects']),
    cacheActivity: pick(s.wiredTiger?.cache, CACHE_FIELDS.slice(3)),
  };
}
function rates(before, after, seconds) {
  const valid = before.uptimeSeconds != null && after.uptimeSeconds != null &&
    after.uptimeSeconds >= before.uptimeSeconds && seconds > 0;
  const out = {};
  for (const section of ['operationCounters', 'network', 'documentMetrics', 'queryExecutor', 'cacheActivity']) {
    out[section] = {};
    for (const key of Object.keys(before[section])) {
      const a = before[section][key], b = after[section][key];
      out[section][key] = valid && a != null && b != null && b >= a
        ? Math.round((b - a) / seconds * 1000) / 1000 : null;
    }
  }
  return out;
}
function planSummary(plan) {
  const stages = new Set(), indexes = new Set();
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (typeof node.stage === 'string') stages.add(node.stage);
    if (typeof node.indexName === 'string') indexes.add(node.indexName);
    for (const value of Object.values(node)) if (typeof value === 'object') visit(value);
  }
  visit(plan?.queryPlanner?.winningPlan);
  return { stages: [...stages], indexes: [...indexes] };
}
async function snapshot(db) {
  return attempt(async () => summarizeStatus(await db.admin().command({
    serverStatus: 1, maxTimeMS: LIMIT_MS,
  })));
}
async function collect(db, { sampleMs = 5000, delay = sleep, clock = () => performance.now() } = {}) {
  if (!Number.isInteger(sampleMs) || sampleMs < 1000 || sampleMs > 30000) {
    throw new Error('Sample interval must be 1000 to 30000 milliseconds');
  }
  const first = await snapshot(db);
  const started = clock();
  await delay(sampleMs);
  const second = await snapshot(db);
  const seconds = (clock() - started) / 1000;
  const database = await attempt(async () => {
    const s = await db.command({ dbStats: 1, scale: 1, maxTimeMS: LIMIT_MS });
    return pick(s, ['collections', 'objects', 'dataSize', 'storageSize', 'indexSize', 'totalSize']);
  });
  const collections = [];
  for (const name of COLLECTIONS) {
    const stats = await attempt(async () => {
      const s = await db.command({ collStats: name, scale: 1, maxTimeMS: LIMIT_MS });
      return pick(s, ['count', 'size', 'storageSize', 'totalIndexSize', 'nindexes']);
    });
    const indexes = stats.ok ? await attempt(async () => {
      const rows = await db.collection(name).aggregate([{ $indexStats: {} }],
        { maxTimeMS: LIMIT_MS, batchSize: 64 }).limit(64).toArray();
      return rows.map(row => ({
        name: row.name,
        operations: numberOrNull(row.accesses?.ops),
        since: row.accesses?.since instanceof Date ? row.accesses.since.toISOString() : null,
      }));
    }) : { ok: false, skipped: true };
    collections.push({ name, stats, indexes });
  }
  const candleQueryPlan = await attempt(async () => planSummary(await db.command({
    explain: { find: 'candles', filter: { symbol: 'EURUSD', timeframe: '1m' },
      sort: { openTime: -1 }, limit: 160 },
    verbosity: 'queryPlanner', maxTimeMS: LIMIT_MS,
  })));
  const cache = second.ok ? second.data.cache : null;
  const max = cache?.['maximum bytes configured'];
  const used = cache?.['bytes currently in the cache'];
  return {
    schemaVersion: 1, capturedAt: new Date().toISOString(), sampleSeconds: seconds,
    scope: 'server-wide counters; collection metrics for selected database',
    status: second, initialStatusAvailable: first.ok,
    ratesPerSecond: first.ok && second.ok ? rates(first.data, second.data, seconds) : null,
    cacheUtilizationPercent: max > 0 && used != null ? Math.round(10000 * used / max) / 100 : null,
    database, collections, candleQueryPlan,
    notes: [
      'Counters include all workloads and diagnostic commands; not per-user measurements.',
      'Index access counters reset on restart or index recreation; zero does not prove redundancy.',
      'Missing privileges or unsupported fields remain unavailable, never zero.',
      'Collection list is deliberately bounded; planner-only explain; no query execution or profiling changes.',
    ],
  };
}

async function main() {
  require('dotenv').config({ quiet: true });
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('Missing database connection configuration');
  const { MongoClient } = require('mongoose').mongo;
  const sampleMs = Number(process.env.ACG_DIAGNOSTIC_SAMPLE_MS || 5000);
  if (!Number.isInteger(sampleMs) || sampleMs < 1000 || sampleMs > 30000) throw new Error('Invalid sample interval');
  const client = new MongoClient(uri, {
    appName: 'acg-mongo-resource-diagnostics', maxPoolSize: 1, minPoolSize: 0,
    serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000, socketTimeoutMS: 5000,
    retryWrites: false, retryReads: false,
  });
  try {
    await client.connect();
    const db = client.db();
    if (!['acg_trader', 'acg_trader_staging'].includes(db.databaseName)) {
      throw new Error('Unexpected database; refusing to run diagnostics');
    }
    const report = await collect(db, { sampleMs });
    console.log(JSON.stringify(report, null, 2));
    if (!report.status.ok || !report.database.ok) process.exitCode = 2;
  } finally { await client.close(); }
}

if (require.main === module) main().catch(error => {
  // Never emit driver error text, hostnames or connection strings.
  console.error(JSON.stringify({ diagnosticFailed: true, ...safeError(error) }));
  process.exitCode = 1;
});
module.exports = { collect, rates, summarizeStatus, planSummary, COLLECTIONS };
