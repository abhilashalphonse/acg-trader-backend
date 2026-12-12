'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { TradingAccount } = require('../../src/modules/accounts/trading-account.model');
const { AccountLifecycleEvent } = require('../../src/modules/accounts/account-lifecycle-event.model');
const { AccountLedger } = require('../../src/modules/trading/account-ledger.model');
const { AccountControlService } = require('../../src/modules/trading/account-control.service');
const { AccountRiskEvent } = require('../../src/modules/trading/account-risk-event.model');
const { AccountBreachCleanupJob } = require('../../src/modules/trading/account-breach-cleanup-job.model');
const { evaluateRiskContext } = require('../../src/modules/trading/challenge-risk-engine');
const { RiskStreamService } = require('../../src/modules/trading/risk-stream.service');
const { instantAccountFields } = require('./fixtures/instant-risk');

const uri = process.env.INSTANT_TRADER_RISK_TEST_MONGODB_URI;

async function connectLocalReplicaSet() {
  const target = new URL(uri);
  assert.equal(target.hostname, '127.0.0.1');
  assert.equal(target.pathname, '/acg_instant_trader_risk_test');
  await mongoose.connect(uri);
}

test('Instant hard-breach lifecycle and cleanup roll back with a failed outbox write and retry once on MongoDB', { skip: !uri }, async () => {
  await connectLocalReplicaSet();
  try {
    await Promise.all([TradingAccount, AccountLifecycleEvent, AccountRiskEvent, AccountBreachCleanupJob].map(model => model.init()));
    const now = new Date('2026-09-26T14:00:00Z');
    const account = await TradingAccount.create({
      ...instantAccountFields('2026-09-26', { originalAllocation: '5000' }),
      tenantId: new mongoose.Types.ObjectId(),
      externalRef: 'instant-risk-transaction-fixture',
      accountCode: 'RISK-FIXTURE',
      ownerExternalRef: 'risk-fixture-owner',
      state: { initialBalance: '5000', balance: '5000', equity: '5000', freeMargin: '5000', dailyStartEquity: '5000' },
    });
    const filter = { accountId: account._id };
    const accountId = String(account._id);
    let restoreOutbox = false;
    const service = new RiskStreamService({
      now: () => now,
      platformEventRelay: { async enqueueControl() {
        if (!restoreOutbox) throw new Error('injected outbox failure');
      } },
    });
    const ingress = await service.ingestValuation({
      accountId, complete: true, valuationStatus: 'LIVE', financialRevision: 0,
      balance: '5000', equity: '4850', floatingPnl: '-150',
      usedMargin: '100', freeMargin: '4750', sequence: 10, valuedAtMs: now.getTime(),
    });
    const outcome = evaluateRiskContext(ingress.event.context);
    const decision = { state: 'BREACHED', result: outcome };
    await assert.rejects(() => service.complete(accountId, 1, decision), /injected outbox failure/);
    assert.equal((await TradingAccount.findById(account._id)).status, 'ACTIVE');
    assert.equal((await AccountRiskEvent.findOne(filter)).state, 'RECEIVED');
    assert.equal(await AccountLifecycleEvent.countDocuments(filter), 0);
    assert.equal(await AccountBreachCleanupJob.countDocuments(filter), 0);

    restoreOutbox = true;
    await service.complete(accountId, 1, decision);
    await service.complete(accountId, 1, decision);
    const breached = await TradingAccount.findById(account._id);
    assert.equal(breached.status, 'BREACHED');
    assert.equal(breached.instantRisk.dailyPausedRiskDayKey, '2026-09-26');
    assert.equal(breached.lastEvaluatedRiskSequence, 1);
    assert.equal((await AccountRiskEvent.findOne(filter)).state, 'BREACHED');
    assert.equal(await AccountLifecycleEvent.countDocuments(filter), 1);
    assert.equal(await AccountBreachCleanupJob.countDocuments(filter), 1);
  } finally {
    await mongoose.disconnect();
  }
});

test('separate Trader workers converge on one staged Instant account and one opening ledger on MongoDB', { skip: !uri }, async () => {
  await connectLocalReplicaSet();
  try {
    await Promise.all([TradingAccount, AccountLedger, AccountLifecycleEvent].map(model => model.init()));
    const tenantId = new mongoose.Types.ObjectId().toString();
    const eventBus = new EventEmitter();
    const emitted = [];
    eventBus.on('trading.account.provisioned', event => emitted.push(event));
    const flags = { legacyFundedTenantId: tenantId, instantStagedProvisioningEnabled: true, eventBus };
    const firstWorker = new AccountControlService(flags);
    const secondWorker = new AccountControlService(flags);
    const hash = 'b'.repeat(64);
    const payload = {
      tenantId,
      externalRef: `acg-instant:${hash}:1`,
      ownerExternalRef: 'instant-owner',
      initialBalance: '5000',
      metadata: {
        commercialProduct: 'ACG_INSTANT',
        riskPolicyVersion: 'ACG_INSTANT_V5',
        fundedAccountId: `ACGI-${hash}-1`,
      },
    };
    const receipts = await Promise.all([
      firstWorker.provisionInstantStaged(payload),
      secondWorker.provisionInstantStaged(payload),
    ]);
    assert.equal(receipts.filter(receipt => !receipt.idempotentReplay).length, 1);
    const [first, second] = receipts;
    assert.equal(first.account.id, second.account.id);
    assert.equal(first.account.instantRisk.permanentFloor, '4700');
    assert.equal(first.account.federationEnabled, false);
    assert.equal(first.account.tradingEnabled, false);
    const filter = { accountId: first.account.id };
    assert.equal(await AccountLedger.countDocuments(filter), 1);
    assert.equal(await AccountLifecycleEvent.countDocuments(filter), 1);
    assert.equal(emitted.length, 1);
    await assert.rejects(() => secondWorker.activate(first.account.id), { code: 'INSTANT_ACTIVATION_UNAVAILABLE' });
  } finally {
    await mongoose.disconnect();
  }
});

test('local Instant activation requires trusted proof, rolls back a failed lifecycle write, and returns one committed clock', { skip: !uri }, async () => {
  await connectLocalReplicaSet();
  try {
    const tenantId = new mongoose.Types.ObjectId().toString();
    const paymentId = new mongoose.Types.ObjectId().toString();
    const paidOrderId = 'trader-instant-fixture-order';
    const hash = createHash('sha256').update(paidOrderId, 'utf8').digest('hex');
    const options = { legacyFundedTenantId: tenantId, instantStagedProvisioningEnabled: true, instantLocalActivationEnabled: true };
    const first = new AccountControlService({ ...options, now: () => new Date('2026-09-26T14:00:00Z') });
    const second = new AccountControlService({ ...options, now: () => new Date('2026-09-26T14:00:01Z') });
    const stage = await first.provisionInstantStaged({
      tenantId,
      externalRef: `acg-instant:${hash}:1`,
      ownerExternalRef: 'activation-owner',
      initialBalance: '5000',
      metadata: {
        commercialProduct: 'ACG_INSTANT', riskPolicyVersion: 'ACG_INSTANT_V5',
        fundedAccountId: `ACGI-${hash}-1`,
      },
    });
    const accountId = stage.account.id;
    const proof = {
      activationId: `${stage.account.externalRef}:activate`,
      paidOrderId,
      paymentId,
      ownerExternalRef: stage.account.ownerExternalRef,
      fundedAccountId: stage.account.challenge.fundedAccountId,
      provisioningContractHash: stage.account.provisioningContractHash,
    };
    const trusted = { clientId: 'test-paid-instant', tenantId, scopes: ['accounts:activate-instant'] };
    await assert.rejects(() => first.activateInstantLocal(accountId, proof, { ...trusted, scopes: ['accounts:write', '*'] }),
      { code: 'INSTANT_ACTIVATION_FORBIDDEN' });
    await assert.rejects(() => first.activateInstantLocal(accountId, { ...proof, paidOrderId: 'mismatched' }, trusted),
      { code: 'INSTANT_ACTIVATION_CONFLICT' });
    const disabled = new AccountControlService({ ...options, instantLocalActivationEnabled: false });
    await assert.rejects(() => disabled.activateInstantLocal(accountId, proof, trusted), { code: 'INSTANT_LOCAL_ACTIVATION_DISABLED' });

    const broken = new AccountControlService({
      ...options,
      lifecycleModel: class {
        static findOne(filter) { return AccountLifecycleEvent.findOne(filter); }
        async save() { throw new Error('injected lifecycle failure'); }
      },
    });
    await assert.rejects(() => broken.activateInstantLocal(accountId, proof, trusted), /injected lifecycle failure/);
    const unchanged = await TradingAccount.findById(accountId);
    assert.equal(unchanged.status, 'PAUSED');
    assert.equal(unchanged.instantActivation, undefined);

    const results = await Promise.all([
      first.activateInstantLocal(accountId, proof, trusted),
      second.activateInstantLocal(accountId, proof, trusted),
    ]);
    assert.equal(results.filter(result => !result.idempotentReplay).length, 1);
    const [opened, replay] = results;
    assert.deepEqual(opened.activation, replay.activation);
    assert.equal(opened.activation.paymentId, paymentId);
    assert.match(opened.activation.activatedAt, /^2026-09-26T14:00:0[01]\.000Z$/);
    assert.equal(opened.account.status, 'ACTIVE');
    assert.equal(opened.account.federationEnabled, true);
    assert.equal(opened.account.tradingEnabled, true);
    assert.equal(opened.account.instantRisk.permanentFloor, '4700');
    const lifecycle = await AccountLifecycleEvent.find({ accountId, type: 'INSTANT_ACTIVATED' });
    assert.equal(lifecycle.length, 1);
    assert.equal(lifecycle[0].eventId, opened.activation.lifecycleEventId);
    assert.equal(lifecycle[0].metadata.get('activatedAt'), opened.activation.activatedAt);
    await assert.rejects(
      () => second.activateInstantLocal(accountId, { ...proof, paymentId: 'b'.repeat(24) }, trusted),
      { code: 'INSTANT_ACTIVATION_CONFLICT' },
    );
    assert.equal((await second.activateInstantLocal(accountId, proof, trusted)).activation.activatedAt, opened.activation.activatedAt);
  } finally {
    await mongoose.disconnect();
  }
});
