'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const EventEmitter = require('node:events');
const express = require('express');
const mongoose = require('mongoose');
const { TradingAccount } = require('../../src/modules/accounts/trading-account.model');
const { Instrument } = require('../../src/modules/instruments/instrument.model');
const { Order } = require('../../src/modules/trading/order.model');
const { Deal } = require('../../src/modules/trading/deal.model');
const { Position } = require('../../src/modules/trading/position.model');
const { AccountLedger } = require('../../src/modules/trading/account-ledger.model');
const { IdempotencyRecord } = require('../../src/modules/trading/idempotency.model');
const { IdempotencyService } = require('../../src/modules/trading/idempotency.service');
const { MarketOrderService } = require('../../src/modules/trading/market-order.service');
const { PendingOrderService } = require('../../src/modules/trading/pending-order.service');
const { runMongoTransaction } = require('../../src/modules/trading/mongo-transaction');
const { executionStatus } = require('../../src/modules/trading/execution-recovery.service');
const { createTradingRouter } = require('../../src/modules/trading/trading.routes');

const uri = process.env.TEST_MONGODB_URI;
const tenantId = new mongoose.Types.ObjectId();
const options = {
  quoteStore: { get: () => ({ symbol: 'EURUSD', bid: 1.101, ask: 1.1012, receivedAtMs: Date.now(), isStale: false, sequence: 1, source: 'test' }) },
  logger: { info() {}, warn() {}, error() {} },
};
const pending = 'PENDING_CREATE';
const market = 'MARKET_OPEN';
const abandoned = 'CONFIRMED_NOT_EXECUTED';

async function fixture(scope = market) {
  const name = randomUUID().slice(0, 12);
  const a = await TradingAccount.create({ tenantId, externalRef: name, accountCode: name, ownerExternalRef: name,
    accountType: 'CHALLENGE', riskDayKey: new Date().toISOString().slice(0, 10),
    state: { initialBalance: '100000', balance: '100000', equity: '100000', freeMargin: '100000', dailyStartEquity: '100000' } });
  const accountId = a.id;
  const clientOrderId = (scope === market ? 'open-' : 'pending-') + randomUUID();
  const identity = { accountId, tenantId, scope, clientOrderId };
  const command = { accountId, clientOrderId, symbol: 'EURUSD', side: 'BUY', volume: '1',
    ...(scope === pending && { type: 'LIMIT', limitPrice: '1.09' }) };
  const eventBus = new EventEmitter();
  const events = [];
  for (const event of ['trading.order.pending', 'trading.deal.created', 'trading.position.opened', 'trading.order.filled']) {
    eventBus.on(event, () => events.push(event));
  }
  function submit(extra = {}, patch = {}) {
    const deps = { ...options, eventBus, ...extra };
    return scope === market ? new MarketOrderService(deps).openMarketOrder({ ...command, ...patch }, { tenantId })
      : new PendingOrderService(deps).placePendingOrder({ ...command, ...patch }, { tenantId });
  }
  const lookup = async (finalize = false) => (await executionStatus(identity, finalize)).state;
  async function check(expected, receipt = expected === abandoned ? 'FAILED' : 'COMPLETED', emitted = true) {
    const owner = { tenantId, accountId };
    const filled = Number(expected === 'EXECUTED');
    const accepted = Number(expected === 'PENDING_ACCEPTED');
    const [orders, deals, positions, ledger, records, account] = await Promise.all([
      ...[Order, Deal, Position, AccountLedger, IdempotencyRecord].map(model => model.find(owner).lean()),
      TradingAccount.findById(accountId).lean(),
    ]);
    assert.deepEqual([orders.length, deals.length, positions.length, ledger.length, records.length],
      [filled + accepted, filled, filled, filled, 1]);
    assert.equal(records[0].state, receipt);
    assert.equal(records[0].key, clientOrderId);
    if (expected === abandoned) {
      assert.equal(records[0].expiresAt, null);
      assert.equal(records[0].retryable, false);
    }
    assert.equal(Number(positions[0]?.openVolume || 0), filled);
    assert.equal(Number(deals[0]?.commission || 0), filled * 3);
    assert.equal(Number(account.state.balance), 100000 - filled * 3);
    assert.equal(Number(account.state.usedMargin), Number(positions[0]?.margin || 0));
    assert.equal(Number(account.state.usedMargin) > 0, Boolean(filled));
    assert.equal(events.length, emitted ? filled * 3 + accepted : 0);
    assert.equal(new Set(events).size, events.length);
    assert.equal(await lookup(), expected);
  }
  return { submit, lookup, check, identity, command };
}

test('Mongo placement recovery with real transactions and independent queues', { skip: !uri, timeout: 120000 }, async t => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/acg_policy_test(?:\?|$)/);
  mongoose.set('sanitizeFilter', true);
  await mongoose.connect(uri, { dbName: 'acg_recovery_test_' + randomUUID() });
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  await Promise.all([Order, Deal, Position, TradingAccount, Instrument, AccountLedger, IdempotencyRecord].map(model => model.createIndexes()));
  await Instrument.create({ symbol: 'EURUSD', displaySymbol: 'EUR/USD', name: 'Euro / US Dollar', assetClass: 'FOREX',
    baseCurrency: 'EUR', quoteCurrency: 'USD', digits: 5, tickSize: '0.00001', pipSize: '0.0001', contractSize: '100000',
    minVolume: '0.01', maxVolume: '100', volumeStep: '0.01', defaultLeverage: 100, executionEnabled: true,
    commissionPerLotPerSide: '3', tradingSessions: [] });

  for (const scope of [market, pending]) {
    const accepted = scope === market ? 'EXECUTED' : 'PENDING_ACCEPTED';
    await t.test(scope + ' normal commit, lost response, duplicate and changed payload', async () => {
      const f = await fixture(scope);
      await f.submit();
      assert.equal((await f.submit()).idempotentReplay, true);
      await assert.rejects(f.submit({}, { volume: '2' }), { code: 'IDEMPOTENCY_KEY_REUSED' });
      await f.check(accepted);
    });

    await t.test(scope + ' lost before delivery, competing finalizers and delayed packets', async () => {
      const f = await fixture(scope);
      assert.equal(await f.lookup(), 'UNKNOWN');
      assert.equal(await IdempotencyRecord.countDocuments({ accountId: f.command.accountId }), 0);
      await Promise.all(Array.from({ length: 5 }, () => f.lookup(true)));
      await assert.rejects(f.submit(), { code: abandoned });
      await f.check(abandoned);
    });

    await t.test(scope + ' blocked queue, abandoned worker, takeover and late completion', async () => {
      for (const takeover of [false, true]) {
        const f = await fixture(scope);
        const entered = Promise.withResolvers(), resume = Promise.withResolvers();
        const original = f.submit({ commandQueue: { async run(id, work) {
          entered.resolve(); await resume.promise; return work();
        } } });
        await entered.promise;
        assert.equal(await f.lookup(true), 'IN_PROGRESS');
        await IdempotencyRecord.updateOne({ accountId: f.command.accountId }, { $set: { leaseExpiresAt: new Date(0) } });
        assert.equal(await f.lookup(), 'UNKNOWN');
        if (takeover) await f.submit();
        else assert.equal(await f.lookup(true), abandoned);
        resume.resolve();
        await assert.rejects(original, { code: takeover ? (scope === market ? 'TRADING_DUPLICATE' : 11000) : 'IDEMPOTENCY_STATE_CONFLICT' });
        await f.check(takeover ? accepted : abandoned);
      }
    });

    await t.test(scope + ' actual commit followed by unknown commit result', async () => {
      const f = await fixture(scope);
      await assert.rejects(f.submit({ runTransaction: async work => {
        await runMongoTransaction(work);
        throw Object.assign(new Error('lost commit result'), { transactionCommitUnknown: true });
      } }));
      assert.equal(await f.lookup(true), accepted);
      // A process lost before post-commit emission produces no local events.
      await f.check(accepted, 'COMPLETED', false);
    });

    await t.test(scope + ' concurrent originals versus finalization, repeated', async () => {
      for (let i = 0; i < 12; i++) {
        const f = await fixture(scope);
        const start = () => Promise.allSettled([f.submit(), f.submit(), f.submit()]);
        await Promise.all(i % 2 ? [start(), f.lookup(true)] : [f.lookup(true), start()]);
        const outcome = await f.lookup(true);
        assert.ok([accepted, abandoned].includes(outcome), outcome);
        await f.check(outcome);
      }
    });
  }
  await t.test('reject, cancellation, expiry, retryable failure and TTL history beyond 100', async () => {
    const f = await fixture();
    await f.submit();
    const archived = await Order.findOne({ accountId: f.command.accountId }).lean();
    await Order.collection.insertMany(Array.from({ length: 105 }, () => ({
      ...archived, _id: new mongoose.Types.ObjectId(), orderId: randomUUID(), clientOrderId: randomUUID(),
      createdAt: new Date(), status: 'REJECTED', filledVolume: mongoose.Types.Decimal128.fromString('0'),
    })));
    await IdempotencyRecord.deleteOne({ accountId: f.command.accountId }); // fixture simulates normal receipt TTL
    assert.equal(await f.lookup(), 'EXECUTED');
    assert.equal(await Deal.countDocuments({ accountId: f.command.accountId }), 1);
    assert.equal(await Position.countDocuments({ accountId: f.command.accountId }), 1);
    assert.equal(await AccountLedger.countDocuments({ accountId: f.command.accountId }), 1);
    for (const status of ['REJECTED', 'EXPIRED', 'CANCELLED']) {
      const row = await fixture(pending);
      await row.submit();
      await row.check('PENDING_ACCEPTED');
      await Order.updateOne({ accountId: row.command.accountId }, { $set: { status } });
      assert.equal(await row.lookup(), status);
    }
    const failed = await fixture();
    await assert.rejects(failed.submit({runTransaction: async () => { throw new Error('test outage'); }}));
    assert.equal(await failed.lookup(), 'UNKNOWN');
    assert.equal(await failed.lookup(true), abandoned);
    await assert.rejects(failed.submit(), { code: abandoned });
    await failed.check(abandoned);
  });

  await t.test('uncommitted writes race a fence, then late commit rolls back entirely', async () => {
    const f = await fixture();
    const ready = Promise.withResolvers(), resume = Promise.withResolvers();
    const service = new IdempotencyService();
    const complete = service.complete.bind(service);
    service.complete = async (...args) => { ready.resolve(); await resume.promise; return complete(...args); };
    const delayed = f.submit({ idempotencyService: service });
    await ready.promise;
    assert.equal(await f.lookup(), 'IN_PROGRESS');
    await IdempotencyRecord.updateOne({ accountId: f.command.accountId }, { $set: { leaseExpiresAt: new Date(0) } });
    assert.equal(await f.lookup(true), abandoned);
    resume.resolve();
    await assert.rejects(delayed);
    await f.check(abandoned);
  });

  await t.test('expired without takeover, stale failure after takeover, and conflicting evidence', async () => {
    const f = await fixture();
    await assert.rejects(f.submit({ idempotencyService: new IdempotencyService({ leaseMs: -1 }) }), { code: 'IDEMPOTENCY_STATE_CONFLICT' });
    assert.equal(await f.lookup(), 'REJECTED');
    assert.equal(await Order.countDocuments({ accountId: f.identity.accountId }), 0);
    const g = await fixture();
    const service = new IdempotencyService({ leaseMs: -5 });
    const spec = { ...g.identity, key: g.identity.clientOrderId, payload: g.command };
    const old = await service.reserve(spec);
    const next = await new IdempotencyService().reserve(spec);
    assert.ok(next.recovered);
    assert.equal(await service.fail(old.record._id, {}, { leaseExpiresAt: old.record.leaseExpiresAt, placement: true }), null);
    assert.equal(await g.lookup(), 'IN_PROGRESS');
    await IdempotencyRecord.updateOne({ _id: next.record._id }, { $set: { state: 'COMPLETED', resourceId: 'missing' } });
    assert.equal(await g.lookup(true), 'CONFLICT');
  });

  await t.test('HTTP auth, grant, tenant, scope, exact lookup and no-store', async () => {
    const f = await fixture();
    const principal = { sessionId: randomUUID(), tenantId, accountIds: [f.identity.accountId] };
    const app = express();
    app.use(createTradingRouter({ enabled: true }, { authenticateSessionToken: async () => principal }));
    app.use((err, req, res, next) => res.status(err.statusCode || 500).end());
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const base = 'http://127.0.0.1:' + server.address().port + '/accounts/' + f.identity.accountId + '/execution-status/' + f.identity.clientOrderId;
      const headers = { authorization: 'Bearer fixture' };
      const path = base + '?scope=MARKET_OPEN';
      assert.equal((await fetch(path)).status, 401);
      principal.accountIds = [];
      assert.equal((await fetch(path, { headers })).status, 403);
      principal.accountIds = [f.identity.accountId];
      principal.tenantId = new mongoose.Types.ObjectId();
      assert.equal((await fetch(base + '/finalize?scope=MARKET_OPEN', { method: 'POST', headers })).status, 403);
      principal.tenantId = tenantId;
      assert.equal((await fetch(base + '?scope=MARKET_CLOSE', { headers })).status, 400);
      assert.equal((await (await fetch(base + '?scope=PENDING_CREATE', { headers })).json()).state, 'CONFLICT');
      const response = await fetch(path, { headers });
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal((await response.json()).state, 'UNKNOWN');
      assert.equal(await IdempotencyRecord.countDocuments({ accountId: f.identity.accountId }), 0);
      assert.equal((await (await fetch(base + '/finalize?scope=MARKET_OPEN', { headers, method: 'POST' })).json()).state, abandoned);
      await f.check(abandoned);
    } finally { server.close(); }
  });
  await t.test('process termination after reservation and independent service restart', async () => {
    const { spawn } = require('node:child_process');
    const { once } = require('node:events');
    const f = await fixture();
    const script = `
      const mongoose = require('mongoose');
      const { MarketOrderService } = require('./src/modules/trading/market-order.service');
      const command = JSON.parse(process.argv[1]);
      mongoose.connect(process.env.TEST_MONGODB_URI, {dbName:process.argv[2]}).then(() =>
        new MarketOrderService({ commandQueue:{ run:async()=>process.exit(41) } }).openMarketOrder(command)
      ).catch(()=>process.exit(42));`;
    const child = spawn(process.execPath, ['-e', script, JSON.stringify(f.command), mongoose.connection.name],
      { windowsHide: true, stdio: 'ignore' });
    const [exit] = await once(child, 'exit');
    assert.equal(exit, 41);
    assert.equal(await f.lookup(true), 'IN_PROGRESS');
    await IdempotencyRecord.updateOne({ accountId: f.command.accountId }, { $set: { leaseExpiresAt: new Date(0) } });
    assert.equal(await f.lookup(true), abandoned);
    await assert.rejects(f.submit(), { code: abandoned });
    await f.check(abandoned);
  });

  await t.test('forced concurrent same-key duplicate deliveries on independent instances', async () => {
    for (const scope of [market, pending]) {
      const f = await fixture(scope);
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => f.submit()));
      assert.equal(results.filter(r => r.status === 'fulfilled' && !r.value.idempotentReplay).length, 1);
      await f.check(scope === market ? 'EXECUTED' : 'PENDING_ACCEPTED');
      const otherScope = scope === market ? pending : market;
      await assert.rejects(new IdempotencyService().reserve({ ...f.identity, scope: otherScope,
        key: f.command.clientOrderId, payload: f.command }), { code: 'IDEMPOTENCY_KEY_REUSED' });
    }
  });

});
