'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { subtractDecimal } = require('../../src/shared/decimal/decimal');
const { InstantSettlementReceipt } = require('../../src/modules/trading/instant-settlement-receipt.model');
const { InstantSettlementService, planInstantSettlement } = require('../../src/modules/trading/instant-settlement.service');

const scope = { tenantId: '0123456789abcdef01234567', accountId: 'fedcba9876543210fedcba98' };
const command = { ...scope, claimId: 'claim-1', checkpointId: 'checkpoint-1' };
const date = (time = '12:00:00') => new Date(`2026-12-10T${time}Z`);
const policyVersion = 'ACG_INSTANT_V5';
const rewardPolicyVersion = 'ACG_INSTANT_REWARD_FIXTURE';
const fundedAccountId = 'ACGI-order-1';
const customerId = 'customer-1';

function fixture() {
  const account = {
    _id: scope.accountId, tenantId: scope.tenantId, accountType: 'FUNDED', currency: 'USD',
    status: 'ACTIVE', tradingEnabled: true, marginStopOutState: 'NONE',
    ownerExternalRef: customerId,
    metadata: { commercialProduct: 'ACG_INSTANT', riskPolicyVersion: policyVersion, fundedAccountId },
    instantRisk: { originalAllocation: '5000', highWaterBalance: '5600', dailyPausedRiskDayKey: '2026-12-10' },
    riskTimezone: 'UTC', riskDayKey: '2026-12-10', state: {
      balance: '5500', equity: '5500', usedMargin: '0', freeMargin: '5500',
      floatingPnl: '0', dailyStartEquity: '5700', realizedPnlToday: '-200',
    },
    financialRevision: 7, riskSequence: 11, lastEvaluatedRiskSequence: 11, riskProcessingState: 'RESOLVED',
  };
  const boundary = { ...command, policyVersion };
  return {
    ...command, settledAt: date(), account, hasOpenPosition: false,
    checkpoint: {
      ...boundary, financialRevision: 7, riskSequence: 11, riskDayKey: '2026-12-10',
      permanentFloor: '5000', evidenceHash: 'b'.repeat(64), expiresAt: date('12:01:00'), valuation: {
        complete: true, valuationStatus: 'LIVE', valuedAt: date('11:59:58'), financialRevision: 7,
        balance: '5500', equity: '5500', usedMargin: '0', floatingPnl: '0',
      },
    },
    authorization: {
      ...boundary, expiresAt: date('12:01:00'),
      grossAmount: '300', newsAdjustment: '100', availableEligibleGross: '400', remainingCycleCapacity: '300',
      newsBatchId: 'news-1',
      fundedAccountId, customerId, rewardPolicyVersion, cycleNumber: 1, rewardShareBps: 8000,
      grossCents: '30000', walletCreditCents: '24000', reservationFinancialRevision: 6,
      reservationCheckpointDigest: 'a'.repeat(64),
    },
  };
}

test('plan debits gross and news exactly, preserving the loss used, pause and permanent floor', () => {
  const input = fixture();
  const plan = planInstantSettlement(input);
  assert.equal(plan.grossAmount, '300');
  assert.equal(plan.newsAdjustment, '100');
  assert.equal(plan.balanceAfter, '5100');
  assert.equal(plan.dailyStartEquityAfter, '5300');
  assert.equal(plan.dailyPausedRiskDayKey, '2026-12-10');
  assert.equal(plan.highWaterBalance, '5600');
  assert.equal(plan.permanentFloor, '5000');
  assert.equal(plan.financialRevisionAfter, 8);
  assert.equal(subtractDecimal(plan.dailyStartEquityBefore, plan.balanceBefore),
    subtractDecimal(plan.dailyStartEquityAfter, plan.balanceAfter));
  assert.equal(input.account.state.balance, '5500');
});

test('a debit that reaches the floor is rejected even when the approved cap permits it', () => {
  const input = fixture();
  input.authorization = { ...input.authorization, grossAmount: '400', grossCents: '40000', remainingCycleCapacity: '400' };
  assert.throws(() => planInstantSettlement(input), { code: 'INSTANT_SETTLEMENT_REACHES_FLOOR' });
  input.authorization.newsAdjustment = '99.99999999';
  assert.equal(planInstantSettlement(input).balanceAfter, '5000.00000001');
});

test('requires a current verified checkpoint, authorization, valuation and fully settled UTC risk state', () => {
  for (const [update, code] of [
    [input => { input.checkpoint = null; }, 'INSTANT_CHECKPOINT_STALE'],
    [input => { input.checkpoint.financialRevision--; }, 'INSTANT_CHECKPOINT_STALE'],
    [input => { input.checkpoint.riskSequence--; }, 'INSTANT_CHECKPOINT_STALE'],
    [input => { input.checkpoint.expiresAt = date(); }, 'INSTANT_CHECKPOINT_STALE'],
    [input => { input.checkpoint.claimId = 'different-claim'; }, 'INSTANT_CHECKPOINT_STALE'],
    [input => { input.checkpoint.evidenceHash = ''; }, 'INSTANT_CHECKPOINT_STALE'],
    [input => { input.checkpoint.permanentFloor = '4900'; }, 'INSTANT_VALUATION_UNRESOLVED'],
    [input => { input.authorization = null; }, 'INSTANT_SETTLEMENT_NOT_AUTHORIZED'],
    [input => { input.authorization.accountId = scope.tenantId; }, 'INSTANT_SETTLEMENT_NOT_AUTHORIZED'],
    [input => { input.authorization.expiresAt = date(); }, 'INSTANT_SETTLEMENT_NOT_AUTHORIZED'],
    [input => { input.checkpoint.valuation.valuationStatus = 'STALE'; }, 'INSTANT_VALUATION_UNRESOLVED'],
    [input => { input.checkpoint.valuation.complete = false; }, 'INSTANT_VALUATION_UNRESOLVED'],
    [input => { input.checkpoint.valuation.valuedAt = date('12:00:01'); }, 'INSTANT_VALUATION_UNRESOLVED'],
    [input => { input.checkpoint.valuation.valuedAt = new Date('2026-12-09T23:59:59Z'); }, 'INSTANT_VALUATION_UNRESOLVED'],
    [input => { input.checkpoint.valuation.equity = '5501'; }, 'INSTANT_VALUATION_UNRESOLVED'],
    [input => { input.account.state.dailyStartEquity = null; }, 'INSTANT_VALUATION_UNRESOLVED'],
    [input => { input.account.state.usedMargin = '0.01'; }, 'INSTANT_VALUATION_UNRESOLVED'],
    [input => { input.account.riskSequence++; }, 'INSTANT_RISK_SEQUENCE_UNSETTLED'],
    [input => { input.account.riskProcessingState = 'RISK_UNRESOLVED'; }, 'INSTANT_RISK_SEQUENCE_UNSETTLED'],
    [input => { input.settledAt = new Date('2026-12-11T00:00:00Z'); }, 'INSTANT_RISK_DAY_PENDING'],
    [input => { input.hasOpenPosition = true; }, 'INSTANT_OPEN_POSITIONS'],
    [input => { delete input.hasOpenPosition; }, 'INSTANT_OPEN_POSITIONS'],
    [input => { input.account.status = 'BREACHED'; }, 'INSTANT_ACCOUNT_NOT_SETTLEABLE'],
    [input => { input.account.metadata.riskPolicyVersion = 'ACG_INSTANT_V6'; }, 'INSTANT_ACCOUNT_NOT_SETTLEABLE'],
    [input => { input.account.marginStopOutState = 'ACTIVE'; }, 'INSTANT_ACCOUNT_NOT_SETTLEABLE'],
  ]) {
    const input = fixture();
    update(input);
    assert.throws(() => planInstantSettlement(input), { code });
  }
});

test('approval must authorize exact eligible and capped gross and identify any news adjustment', () => {
  for (const bad of [
    { remainingCycleCapacity: '299.999999999' },
    { availableEligibleGross: '299' },
    { grossAmount: 300 },
    { grossAmount: '0' },
    { grossAmount: '299.999999' },
    { newsAdjustment: undefined },
    { newsAdjustment: '-0.01' },
    { newsBatchId: null },
    { newsBatchId: { $ne: null } },
  ]) {
    const input = fixture();
    Object.assign(input.authorization, bad);
    assert.throws(() => planInstantSettlement(input), { code: 'INSTANT_SETTLEMENT_AMOUNTS_UNAUTHORIZED' });
  }
});

test('receipt binds original reservation evidence separately from the commit checkpoint', () => {
  const input = fixture();
  const receipt = planInstantSettlement(input);
  assert.equal(receipt.reservationFinancialRevision, 6);
  assert.equal(receipt.financialRevisionBefore, 7);
  assert.equal(receipt.reservationCheckpointDigest, 'a'.repeat(64));
  assert.equal(receipt.commitCheckpointDigest, 'b'.repeat(64));
  for (const overrides of [
    { customerId: 'other-customer' },
    { fundedAccountId: 'other-funded-account' },
    { rewardPolicyVersion: '' },
    { cycleNumber: 0 },
    { walletCreditCents: '30001' },
    { rewardShareBps: 10000 },
    { reservationFinancialRevision: 8 },
    { reservationCheckpointDigest: null },
  ]) {
    const changed = fixture();
    Object.assign(changed.authorization, overrides);
    assert.throws(() => planInstantSettlement(changed), { code: 'INSTANT_REWARD_RESERVATION_INVALID' });
  }
});

function transactionHarness() {
  const input = fixture();
  let state = { account: structuredClone(input.account), entries: [], receipts: [] };
  let authReads = 0;
  const writes = [];
  const conditions = { corruptReceiptSave: false, loseCommitResponse: false };
  const scoped = (filter, row) => Object.entries(filter).every(([key, value]) => value === row?.[key]);
  const receiptModel = class {
    constructor(record) { this.record = { _id: 'receipt-1', ...record }; }
    toObject() { return this.record; }
    async save({ session }) {
      writes.push('receipt');
      if (conditions.corruptReceiptSave) throw new Error('test receipt failure');
      session.state.receipts.push(this.record);
    }
    static async createIndexes() { writes.push('indexes'); }
    static findOne(filter) {
      return {
        session: session => ({ lean: async () => session.state.receipts.find(row => scoped(filter, row)) }),
        readConcern: level => {
          assert.equal(level, 'majority');
          return { lean: async () => state.receipts.find(row => scoped(filter, row)) };
        },
      };
    }
  };
  const ledgerModel = class {
    constructor(record) { Object.assign(this, { entryId: record.reason, ...record }); }
    async save({ session }) { writes.push(this.reason); session.state.entries.push({ ...this }); }
    static exists(filter) {
      return { session: async session => session.state.entries.find(row => scoped(filter, row)) };
    }
  };
  const service = new InstantSettlementService({
    accountModel: {
      findOne(filter) {
        return { session: async session => {
          if (!scoped(filter, session.state.account)) return null;
          const current = session.state.account;
          return { ...current, async save(options) {
            writes.push('account');
            assert.equal(options.session, session);
            session.state.account = { ...current, financialRevision: this.financialRevision, state: { ...this.state } };
          } };
        } };
      },
    },
    receiptModel,
    ledgerModel,
    positionModel: {
      exists(filter) {
        assert.deepEqual(filter, { ...scope, status: 'OPEN' });
        return { session: async () => input.hasOpenPosition ? {} : null };
      },
    },
    readCheckpoint: async () => input.checkpoint,
    readAuthorization: async () => { authReads++; return input.authorization; },
    now: () => input.settledAt,
    runTransaction: async (run) => {
      const session = { state: structuredClone(state) };
      const result = await run(session);
      state = session.state;
      if (conditions.loseCommitResponse) throw Object.assign(new Error('test commit response lost'), { transactionCommitUnknown: true });
      return result;
    },
  });
  return { service, input, conditions, writes, get state() { return state; }, get authReads() { return authReads; } };
}

test('transaction writes one account update, distinct immutable ledger lines and one exact receipt', async () => {
  const h = transactionHarness();
  await assert.rejects(h.service.settle(command), { code: 'INSTANT_SETTLEMENT_UNAVAILABLE' });
  await h.service.prepareStorage();
  const receipt = await h.service.settle(command);
  assert.deepEqual(h.writes, ['indexes', 'account', 'INSTANT_NEWS_ADJUSTMENT', 'INSTANT_GROSS_REWARD_DISTRIBUTION', 'receipt']);
  assert.equal(receipt.receiptId, 'receipt-1');
  assert.equal(receipt.grossAmount, '300');
  assert.equal(receipt.newsAdjustment, '100');
  assert.equal(receipt.balanceAfter, '5100');
  assert.equal(receipt.settledAt, date().toISOString());
  assert.equal(receipt.accountId, fundedAccountId);
  assert.equal(receipt.traderAccountId, scope.accountId);
  assert.equal(receipt.customerId, customerId);
  assert.equal(receipt.riskPolicyVersion, policyVersion);
  assert.equal(receipt.rewardPolicyVersion, rewardPolicyVersion);
  assert.equal(receipt.cycleNumber, 1);
  assert.equal(receipt.rewardShareBps, 8000);
  assert.equal(receipt.grossCents, '30000');
  assert.equal(receipt.walletCreditCents, '24000');
  assert.equal(receipt.reservationFinancialRevision, 6);
  assert.equal(receipt.reservationCheckpointDigest, 'a'.repeat(64));
  assert.equal(receipt.committedFromFinancialRevision, 7);
  assert.equal(receipt.resultingFinancialRevision, 8);
  assert.match(receipt.evidenceHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(receipt.committedAt, date());
  assert.equal(h.state.account.financialRevision, 8);
  assert.equal(h.state.account.state.dailyStartEquity, '5300');
  assert.equal(h.state.account.state.realizedPnlToday, '-200');
  assert.equal(h.state.account.instantRisk.highWaterBalance, '5600');
  assert.equal(h.state.account.instantRisk.dailyPausedRiskDayKey, '2026-12-10');
  assert.deepEqual(h.state.entries.map(({ type, amount, balanceBefore, balanceAfter }) => ({ type, amount, balanceBefore, balanceAfter })), [
    { type: 'ADJUSTMENT', amount: '-100', balanceBefore: '5500', balanceAfter: '5400' },
    { type: 'WITHDRAWAL', amount: '-300', balanceBefore: '5400', balanceAfter: '5100' },
  ]);
  assert.equal(h.state.receipts.length, 1);
  assert.deepEqual(await h.service.getReceipt(command), receipt);
  h.input.checkpoint = null;
  h.input.authorization = null;
  assert.deepEqual(await h.service.settle(command), receipt);
  assert.equal(h.authReads, 1);
  assert.equal(h.state.entries.length, 2);
  await assert.rejects(h.service.settle({ ...command, checkpointId: 'replacement' }), { code: 'INSTANT_SETTLEMENT_REPLAY_CONFLICT' });
});

test('idempotent receipt recovery handles a lost commit response', async () => {
  const h = transactionHarness();
  await h.service.prepareStorage();
  h.conditions.loseCommitResponse = true;
  const recovered = await h.service.settle(command);
  assert.equal(recovered.receiptId, 'receipt-1');
  assert.equal(h.state.entries.length, 2);
  assert.equal(h.state.receipts.length, 1);
});

test('receipt failure leaves the account, journal and durable receipt unchanged', async () => {
  const h = transactionHarness();
  await h.service.prepareStorage();
  h.conditions.corruptReceiptSave = true;
  await assert.rejects(h.service.settle(command), /test receipt failure/);
  assert.equal(h.state.account.state.balance, '5500');
  assert.deepEqual(h.state.entries, []);
  assert.deepEqual(h.state.receipts, []);
});

test('a later claim cannot apply a previously debited news batch again', async () => {
  const h = transactionHarness();
  await h.service.prepareStorage();
  await h.service.settle(command);
  const next = { ...command, claimId: 'claim-2', checkpointId: 'checkpoint-2' };
  Object.assign(h.input.checkpoint, next, { financialRevision: 8 });
  Object.assign(h.input.checkpoint.valuation, { financialRevision: 8, equity: '5100', balance: '5100' });
  Object.assign(h.input.authorization, next, { grossAmount: '10', newsAdjustment: '5', grossCents: '1000', walletCreditCents: '800' });
  await assert.rejects(h.service.settle(next), { code: 'INSTANT_NEWS_BATCH_APPLIED' });
  assert.equal(h.state.account.state.balance, '5100');
  assert.equal(h.state.entries.length, 2);
});

test('an authorization with zero news adjustment emits exactly one journal line', async () => {
  const h = transactionHarness();
  await h.service.prepareStorage();
  Object.assign(h.input.authorization, { newsAdjustment: '0', newsBatchId: null });
  const receipt = await h.service.settle(command);
  assert.equal(receipt.newsLedgerEntryId, null);
  assert.equal(receipt.newsAdjustment, '0');
  assert.equal(h.state.entries.length, 1);
  assert.equal(h.state.entries[0].reason, 'INSTANT_GROSS_REWARD_DISTRIBUTION');
});

test('receipt has a persistent tenant and claim uniqueness guarantee', () => {
  assert.ok(InstantSettlementReceipt.schema.indexes().some(([key, options]) => key.tenantId === 1
    && key.claimId === 1 && options.unique === true));
});
