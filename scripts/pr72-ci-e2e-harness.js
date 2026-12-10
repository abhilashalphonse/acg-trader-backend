'use strict';
// Disposable, real-server integration harness. NEVER point at production MongoDB.
// Runs actual ACG auth, trading, market gateway and WebSocket code.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');
const mongoose = require('mongoose');

if (process.env.CI !== 'true' || process.env.PR72_E2E_DISPOSABLE !== '1') {
  throw Error('Disposable CI guard required');
}
const url = new URL(process.env.MONGODB_URI || '');
const nativeMt5 = process.env.MARKET_PROVIDER === 'mt5';
const databaseName = url.pathname.slice(1);
const hostedMt5 = nativeMt5 && process.env.PR72_MT5_HOSTED_ACCEPTANCE === '1';
const hostedUri = 'mongodb://127.0.0.1:27017/acg_pr72_browser_e2e?replicaSet=rs0';
if (nativeMt5) {
  // Private OVH pilot or explicitly selected disposable GitHub-hosted CI. Never initialize or drop the pilot replica set or
  // connect to the production database. Require a fresh per-run namespace.
  if (!(hostedMt5 ? process.env.MONGODB_URI === hostedUri && process.env.GITHUB_ACTIONS === 'true' : /^mongodb:\/\/acg-mt5-pilot-mongo:27017\/acg_mt5_acceptance_\d+\?replicaSet=acg-mt5$/.test(process.env.MONGODB_URI || ''))
      || process.env.PLATFORM_EVENTS_ENABLED !== 'false'
      || process.env.ACG_MONGO_RAILWAY_CUTOVER !== 'false'
      || process.env.TRADING_API_ENABLED !== 'true'
      || process.env.TWELVE_DATA_API_KEY !== undefined) {
    throw Error('Refusing non-isolated MT5 browser acceptance');
  }
  if (!process.env.MARKET_MT5_BRIDGE_URL || !process.env.MARKET_MT5_HISTORY_URL || !process.env.MARKET_MT5_BRIDGE_TOKEN)
    throw Error('Acceptance MT5 bridge configuration required');
  if (hostedMt5 && [process.env.MARKET_MT5_BRIDGE_URL,process.env.MARKET_MT5_HISTORY_URL].some(value=>new URL(value).protocol!=='https:')) throw Error('Hosted MT5 acceptance requires dedicated HTTPS read-only relay lanes');
} else {
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)
    || url.port !== '27017' || url.pathname !== '/acg_pr72_browser_e2e') {
    throw Error('Refusing non-disposable MongoDB URI');
  }
  if (!process.env.TWELVE_DATA_API_KEY) throw Error('Provider credential not configured');
}
if (!process.env.PR72_E2E_PRIVATE_DATA) throw Error('Private runner data path required');

// Optional private acceptance diagnostics: only stage names and durations.
if (nativeMt5 && process.env.PR72_TRACE_CLOSE === '1') {
  const timing = require('../src/shared/observability/execution-timing');
  const original = timing.timeAsync;
  timing.timeAsync = async (context, stage, work) => {
    if (context?.operation !== 'MARKET_CLOSE') return original(context, stage, work);
    const started = Date.now();
    console.log(JSON.stringify({ closeTrace: 'start', stage }));
    try {
      const result = await original(context, stage, work);
      console.log(JSON.stringify({ closeTrace: 'end', stage, ms: Date.now() - started }));
      return result;
    } catch (error) {
      console.log(JSON.stringify({ closeTrace: 'error', stage, ms: Date.now() - started,
        code: typeof error.code === 'number' ? error.code : null,
        labels: error.errorLabels?.filter(label => ['TransientTransactionError', 'UnknownTransactionCommitResult'].includes(label)) || [] }));
      throw error;
    }
  };
}

const { ensureCriticalIndexes } = require('../src/config/indexes');
const { syncInstrumentCatalog, enforceCatalogLeveragePolicy } = require('../src/modules/instruments/instrument-catalog.service');
const { Tenant } = require('../src/modules/tenancy/tenant.model');
const { Instrument } = require('../src/modules/instruments/instrument.model');
const { AccountControlService } = require('../src/modules/trading/account-control.service');
const { createMarketRuntime } = require('../src/modules/market-data/market.runtime');
const { createTradingRuntime } = require('../src/modules/trading/trading.runtime');
const { createAuthRuntime } = require('../src/modules/auth/auth.runtime');
const { createApp } = require('../src/app');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const secret = crypto.randomBytes(32).toString('hex');
let marketRuntime, tradingRuntime, server;
const originalSetter = { current: null };
const outages = new Set();

async function initReplicaSet() {
  const direct = new mongoose.mongo.MongoClient('mongodb://127.0.0.1:27017/admin', { directConnection: true });
  await direct.connect();
  try {
    const hello = await direct.db('admin').command({ hello: 1 });
    if (!hello.setName) await direct.db('admin').command({ replSetInitiate: {
      _id: 'rs0', members: [{ _id: 0, host: '127.0.0.1:27017' }],
    } });
  } finally { await direct.close(); }
  let ready = false;
  for (let i = 0; i < 35; i++) {
    try {
      const probe = new mongoose.mongo.MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 1000 });
      await probe.connect(); const hello = await probe.db('admin').command({ hello: 1 });
      await probe.close();
      if (hello.isWritablePrimary) { ready = true; break; }
    } catch { /* electing primary */ }
    await sleep(400);
  }
  if (!ready) throw Error('Disposable replica set did not elect a primary');
}

async function main() {
  if (nativeMt5) {
    if (hostedMt5) await initReplicaSet();
    // Check before Mongoose model initialization can auto-create collections.
    const probe = new mongoose.mongo.MongoClient(process.env.MONGODB_URI);
    try {
      await probe.connect();
      const db = probe.db(databaseName);
      const hello = await db.admin().command({ hello: 1 });
      if (hello.setName !== (hostedMt5 ? 'rs0' : 'acg-mt5') || hello.isWritablePrimary !== true) throw Error('Isolated replica set unavailable');
      if ((await db.listCollections().toArray()).length) throw Error('MT5 browser database must be fresh');
    } finally { await probe.close(); }
  } else {
    await initReplicaSet();
  }
  await mongoose.connect(process.env.MONGODB_URI);
  if (mongoose.connection.name !== databaseName) throw Error('Database isolation lost');
  if (!nativeMt5) await mongoose.connection.dropDatabase();
  await ensureCriticalIndexes();
  await syncInstrumentCatalog();
  await enforceCatalogLeveragePolicy();
  const spec = await Instrument.findOne({ symbol: 'BTCUSD' });
  if (!spec) throw Error('Crypto instrument unavailable');
  // Eligible products in the disposable database only; never override real sessions.
  await Instrument.updateMany({ symbol: mongoose.trusted({ $in: ['BTCUSD', 'EURUSD'] }) },
    { $set: { executionEnabled: true, status: 'ACTIVE' } });
  const tenant = await Tenant.create({
    name: 'PR72 Browser CI', slug: 'acg-pr72-ci', authModes: ['PASSWORD', 'FEDERATED'],
    allowedOrigins: ['http://127.0.0.1:5174'],
  });
  const owner = 'pr72-ci-owner';
  const provisioner = new AccountControlService();
  const provision = async (code, currency, ownerRef = owner) => {
    const result = await provisioner.provision({
      tenantId: String(tenant._id), externalRef: code, ownerExternalRef: ownerRef,
      accountCode: code, accountType: 'DEMO', currency, initialBalance: '100000',
      leverage: 100, riskPolicy: {},
      tradingPermissionsVersion: 1,
      tradingPermissions: { newsTrading: true, weekendHolding: true },
    });
    return result.account;
  };
  const native = await provision('ACI-NATIVE', 'USD', 'pr72-native-only');
  const primary = await provision('ACI-USD-A', 'USD');
  const secondary = await provision('ACI-USD-B', 'USD');
  const eur = await provision('ACI-EUR', 'EUR');
  const authRuntime = createAuthRuntime();
  const nativePassword = crypto.randomBytes(30).toString('base64url') + 'aA1!';
  await authRuntime.authService.createNativeCredential({
    tenantId: String(tenant._id), accountId: String(native.id),
    login: 'pr72-native', password: nativePassword, mustChangePassword: false,
  });

  marketRuntime = createMarketRuntime();
  // Controlled outage only in isolated CI: gateway receives genuine provider
  // quotes, but its quoteStore deliberately discards new ticks while paused.
  originalSetter.current = marketRuntime.quoteStore.set.bind(marketRuntime.quoteStore);
  marketRuntime.quoteStore.set = quote => outages.has(String(quote.symbol).toUpperCase())
    ? marketRuntime.quoteStore.get(quote.symbol) : originalSetter.current(quote);

  tradingRuntime = createTradingRuntime({ marketRuntime });
  await tradingRuntime.start();
  await marketRuntime.start();
  const actualApp = createApp({ marketRuntime, tradingRuntime, authRuntime });
  const controller = express();
  controller.use('/__pr72_ci', express.json(), (req, res, next) => {
    if (req.ip !== '127.0.0.1' && req.ip !== '::ffff:127.0.0.1') return res.sendStatus(403);
    if (req.headers['x-pr72-ci-control'] !== secret) return res.sendStatus(403);
    next();
  });
  controller.post('/__pr72_ci/federation', async (_req, res, next) => {
    try {
      const ticket = await authRuntime.authService.createFederationTicket({
        tenantId: String(tenant._id), ownerExternalRef: owner,
        accountIds: [primary, secondary, eur].map(a => String(a.id)),
        selectedAccountId: String(primary.id),
      });
      res.json(ticket); // Only to localhost, with private runner token.
    } catch (e) { next(e); }
  });
  controller.post('/__pr72_ci/outage', (req, res) => {
    const symbol = String(req.body?.symbol || '').toUpperCase();
    if (!['BTCUSD', 'EURUSD'].includes(symbol)) return res.sendStatus(400);
    const current = marketRuntime.quoteStore.get(symbol);
    if (!current) return res.sendStatus(409);
    outages.add(symbol);
    originalSetter.current({ ...current, receivedAtMs: Date.now() - 180000, isStale: true });
    marketRuntime.eventBus.emit('market.tick', { ...current, receivedAtMs: Date.now() - 180000, isStale: true });
    res.json({ state: 'PAUSED', symbol });
  });
  controller.post('/__pr72_ci/recover', (req, res) => {
    const symbol = String(req.body?.symbol || '').toUpperCase();
    outages.delete(symbol);
    res.json({ state: 'RESUMED', symbol });
  });
  controller.use(actualApp);
  server = http.createServer(controller);
  marketRuntime.attachWebSocket(server, authRuntime.authService, tradingRuntime);
  await new Promise((resolve, reject) => server.listen(4000, '127.0.0.1', error => error ? reject(error) : resolve()));

  const privateData = {
    controlToken: secret, nativeLogin: 'pr72-native', nativePassword,
    tenant: 'acg-pr72-ci',
    accounts: { native: String(native.id), primary: String(primary.id),
      secondary: String(secondary.id), eur: String(eur.id) },
    accountCodes: { primary:primary.accountCode, secondary:secondary.accountCode, eur:eur.accountCode },
  };
  fs.writeFileSync(process.env.PR72_E2E_PRIVATE_DATA, JSON.stringify(privateData), { mode: 0o600, flag: 'wx' });
  console.log('PR72_E2E_HARNESS_READY'); // No credentials, tickets or user records in logs.
}

async function stop() {
  if (server) await new Promise(resolve => server.close(resolve));
  if (marketRuntime) await marketRuntime.stop();
  if (tradingRuntime) await tradingRuntime.stop();
  await mongoose.disconnect();
}
process.on('SIGTERM', () => { void stop().finally(() => process.exit(0)); });
process.on('SIGINT', () => { void stop().finally(() => process.exit(0)); });
main().catch(async error => {
  console.error('PR72_E2E_HARNESS_ERROR', error.message);
  try { await stop(); } catch { /* startup already failed */ }
  process.exit(1);
});
