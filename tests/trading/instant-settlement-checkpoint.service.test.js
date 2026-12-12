'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  InstantSettlementCheckpointService, buildInstantSettlementCheckpoint,
} = require('../../src/modules/trading/instant-settlement-checkpoint.service');
const { evaluateInstantRisk } = require('../../src/modules/trading/instant-risk-policy');
const { planInstantSettlement } = require('../../src/modules/trading/instant-settlement.service');
const { valuationAccountId, valuationContext, valuationEventKey } = require('../../src/modules/trading/risk-stream.service');

const date = (time = '12:00:00') => new Date(`2026-12-10T${time}Z`);
const policyVersion = 'ACG_INSTANT_V5';
const tenantId = '0123456789abcdef01234567';
const accountId = 'fedcba9876543210fedcba98';
const claimId = 'claim-1';
const command = { tenantId, accountId, claimId };

function fixture() {
  const account = {
    _id: accountId, tenantId, accountType: 'FUNDED', currency: 'USD',
    status: 'ACTIVE', tradingEnabled: true, marginStopOutState: 'NONE',
    metadata: {
      commercialProduct: 'ACG_INSTANT', riskPolicyVersion: policyVersion, fundedAccountId: 'ACGI-order-1',
    },
    ownerExternalRef: 'customer-1',
    instantRisk: { originalAllocation: '5000', highWaterBalance: '5600', dailyPausedRiskDayKey: '2026-12-10' },
    riskTimezone: 'UTC', riskDayKey: '2026-12-10', state: {
      initialBalance: '5000', balance: '5500', equity: '5500', usedMargin: '0',
      freeMargin: '5500', floatingPnl: '0', dailyStartEquity: '5700', realizedPnlToday: '-200',
    },
    financialRevision: 7, riskSequence: 11, lastEvaluatedRiskSequence: 11, riskProcessingState: 'RESOLVED',
  };
  const valuation = {
    accountId, valuedAtMs: date('11:59:58').getTime(), sequence: 91,
    balance: '5500', equity: '5500', usedMargin: '0', freeMargin: '5500', floatingPnl: '0', financialRevision: 7,
    complete: true, valuationStatus: 'LIVE',
  };
  assert.equal(valuationAccountId(valuation), accountId);
  const context = valuationContext(account, valuation, 7, account.riskDayKey, 'UTC');
  const event = {
    _id: '456789abcdef012345678901', accountId, valuedAtMs: valuation.valuedAtMs, sourceSequence: valuation.sequence,
    policyVersion, financialRevision: 7, riskDayKey: account.riskDayKey, riskTimezone: 'UTC',
    type: 'VALUATION', state: 'EVALUATED', sequence: 11,
    eventKey: valuationEventKey(valuation, 7, account.riskDayKey),
    context: { ...context, instantRisk: { ...context.instantRisk } },
    result: evaluateInstantRisk(context),
    evaluatedAt: date('11:59:59'),
  };
  return { ...command, account, event, hasOpenPosition: false, now: date(), valuationMaxAgeMs: 10_000 };
}

test('checkpoint binds verified ownership, exact risk floor and current evaluated live observation', () => {
  const input = fixture();
  const checkpoint = buildInstantSettlementCheckpoint(input);
  assert.equal(checkpoint.accountId, accountId);
  assert.equal(checkpoint.tenantId, tenantId);
  assert.equal(checkpoint.fundedAccountId, 'ACGI-order-1');
  assert.equal(checkpoint.customerId, 'customer-1');
  assert.equal(checkpoint.financialRevision, 7);
  assert.equal(checkpoint.riskSequence, 11);
  assert.equal(checkpoint.riskEventId, input.event._id);
  assert.equal(checkpoint.riskEventKey, input.event.eventKey);
  assert.equal(checkpoint.permanentFloor, '5000');
  assert.equal(checkpoint.highWaterBalance, '5600');
  assert.equal(checkpoint.dailyPausedRiskDayKey, '2026-12-10');
  assert.equal(checkpoint.valuation.valuationStatus, 'LIVE');
  assert.equal(checkpoint.valuation.complete, true);
  assert.deepEqual(checkpoint.checkedAt, input.event.evaluatedAt);
  assert.deepEqual(checkpoint.expiresAt, date('12:00:08'));
  assert.match(checkpoint.evidenceHash, /^[a-f0-9]{64}$/);
  assert.equal(checkpoint.checkpointId, `instant-cp:${checkpoint.evidenceHash}`);
  assert.equal('eligibleProfitBeforeReservationsCents' in checkpoint, false);
  assert.equal('newsAdjustment' in checkpoint, false);
});

test('identical durable evidence has stable checkpoints across evaluations and binds the claim', () => {
  const input = fixture();
  const original = buildInstantSettlementCheckpoint(input);
  const reread = buildInstantSettlementCheckpoint({ ...input, now: date('12:00:03') });
  assert.deepEqual(reread, original);
  const differentClaim = buildInstantSettlementCheckpoint({ ...input, claimId: 'claim-2' });
  assert.notEqual(differentClaim.checkpointId, original.checkpointId);
});

test('checkpoint expires at midnight even when the observation is still within its freshness window', () => {
  const input = fixture();
  const valuedAtMs = date('23:59:57').getTime();
  input.event.valuedAtMs = valuedAtMs;
  input.event.context.valuedAtMs = valuedAtMs;
  input.event.evaluatedAt = date('23:59:58');
  input.event.eventKey = valuationEventKey({
    sequence: input.event.sourceSequence, valuedAtMs, equity: '5500', usedMargin: '0',
  }, 7, '2026-12-10');
  input.now = date('23:59:59');
  const checkpoint = buildInstantSettlementCheckpoint(input);
  assert.deepEqual(checkpoint.expiresAt, new Date('2026-12-11T00:00:00Z'));
});

test('requires a current evaluated Valuation tail, with complete reconciled Instant risk state', () => {
  for (const [modify, code] of [
    [input => { input.event = null; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.type = 'EXECUTION_RESULT'; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.state = 'RECEIVED'; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.state = 'IGNORED'; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.result.unresolved = true; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.result.breached = true; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.riskDayKey = '2026-12-09'; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.evaluatedAt = date('12:01:00'); }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.financialRevision--; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.context.valuationSequence--; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.eventKey = 'different-event'; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.event.accountId = tenantId; }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.account.lastEvaluatedRiskSequence--; }, 'INSTANT_RISK_SEQUENCE_UNSETTLED'],
    [input => { input.account.riskProcessingState = 'RISK_UNRESOLVED'; }, 'INSTANT_RISK_SEQUENCE_UNSETTLED'],
    [input => { input.now = date('12:00:08'); }, 'INSTANT_CHECKPOINT_VALUATION_REQUIRED'],
    [input => { input.now = new Date('2026-12-11T00:00:00Z'); }, 'INSTANT_RISK_DAY_PENDING'],
  ]) {
    const input = fixture();
    modify(input);
    assert.throws(() => buildInstantSettlementCheckpoint(input), { code });
  }
});

test('rejects open positions or changed exact financial and drawdown state', () => {
  for (const [modify, code] of [
    [input => { input.hasOpenPosition = true; }, 'INSTANT_OPEN_POSITIONS'],
    [input => { delete input.hasOpenPosition; }, 'INSTANT_OPEN_POSITIONS'],
    [input => { input.event.context.instantRisk.permanentFloor = '4999.9999'; }, 'INSTANT_CHECKPOINT_RISK_EVIDENCE_CHANGED'],
    [input => { input.event.context.instantRisk.highWaterBalance = '5599.9999'; }, 'INSTANT_CHECKPOINT_RISK_EVIDENCE_CHANGED'],
    [input => { input.event.context.balance = '5499.9999'; }, 'INSTANT_CHECKPOINT_RISK_EVIDENCE_CHANGED'],
    [input => { input.account.state.freeMargin = '5499.9999'; }, 'INSTANT_CHECKPOINT_RISK_EVIDENCE_CHANGED'],
    [input => { input.account.state.floatingPnl = '-0.0001'; }, 'INSTANT_CHECKPOINT_RISK_EVIDENCE_CHANGED'],
    [input => { input.account.state.dailyStartEquity = '5700.0001'; }, 'INSTANT_CHECKPOINT_RISK_EVIDENCE_CHANGED'],
    [input => { input.account.status = 'BREACHED'; }, 'INSTANT_ACCOUNT_NOT_SETTLEABLE'],
    [input => { input.account.metadata.commercialProduct = 'UNKNOWN'; }, 'INSTANT_ACCOUNT_NOT_SETTLEABLE'],
  ]) {
    const input = fixture();
    modify(input);
    assert.throws(() => buildInstantSettlementCheckpoint(input), { code });
  }
});

function readerFixture(input) {
  const session = { testSession: true };
  const queries = [];
  const service = new InstantSettlementCheckpointService({
    now: () => input.now,
    runTransaction: async (run) => run(session),
    accountModel: {
      findOne(filter) {
        queries.push(filter);
        return { session: (value) => {
          assert.equal(value, session);
          return { lean: async () => input.account };
        } };
      },
    },
    eventModel: {
      findOne(filter) {
        queries.push(filter);
        return { session: (value) => {
          assert.equal(value, session);
          return { lean: async () => input.event };
        } };
      },
    },
    positionModel: {
      exists(filter) {
        queries.push(filter);
        return { session: async (value) => {
          assert.equal(value, session);
          return input.hasOpenPosition ? {} : null;
        } };
      },
    },
  });
  return { service, session, queries };
}

test('issue and re-read use one scoped transaction and a stable checkpoint ID', async () => {
  const input = fixture();
  const { service, session, queries } = readerFixture(input);
  const issued = await service.createCheckpoint(command);
  assert.deepEqual(queries, [
    { tenantId, _id: accountId },
    { accountId, sequence: 11 },
    { tenantId, accountId, status: 'OPEN' },
  ]);
  assert.deepEqual(await service.readCheckpoint(issued, session), issued);
  assert.equal(await service.readCheckpoint({ ...issued, checkpointId: 'stale-id' }, session), null);
  await assert.rejects(service.readCheckpoint(issued), TypeError);
});

test('reader cannot be tricked into accepting caller-provided LIVE or flat state', async () => {
  const input = fixture();
  const { service, session, queries } = readerFixture(input);
  await assert.rejects(service.createCheckpoint({ ...command, tenantId: { $ne: null } }), { code: 'INSTANT_CHECKPOINT_SCOPE_REQUIRED' });
  assert.deepEqual(queries, []);
  const issued = await service.createCheckpoint(command);
  input.event = null;
  await assert.rejects(service.readCheckpoint(issued, session), { code: 'INSTANT_CHECKPOINT_VALUATION_REQUIRED' });
  input.event = fixture().event;
  input.hasOpenPosition = true;
  await assert.rejects(service.readCheckpoint({ ...issued, hasOpenPosition: false }, session), { code: 'INSTANT_OPEN_POSITIONS' });
});

test('the trusted checkpoint can be consumed without adapting live valuation flags or settlement metadata', async () => {
  const input = fixture();
  const { service, session } = readerFixture(input);
  const issued = await service.createCheckpoint(command);
  const request = { ...command, checkpointId: issued.checkpointId };
  const checkpoint = await service.readCheckpoint(request, session);
  const plan = planInstantSettlement({
    ...request, account: input.account, checkpoint, hasOpenPosition: false, settledAt: date(),
    authorization: {
      ...request, policyVersion, fundedAccountId: 'ACGI-order-1', customerId: 'customer-1',
      rewardPolicyVersion: 'ACG_INSTANT_REWARD_FIXTURE', cycleNumber: 1, rewardShareBps: 8000,
      expiresAt: issued.expiresAt, grossAmount: '300', newsAdjustment: '0',
      availableEligibleGross: '400', remainingCycleCapacity: '300',
      grossCents: '30000', walletCreditCents: '24000', reservationFinancialRevision: 7,
      reservationCheckpointDigest: issued.evidenceHash,
    },
  });
  assert.equal(plan.commitCheckpointDigest, issued.evidenceHash);
  assert.equal(plan.balanceAfter, '5200');
  assert.equal(plan.permanentFloor, '5000');
});
