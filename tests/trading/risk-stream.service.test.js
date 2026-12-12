'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RiskStreamService } = require('../../src/modules/trading/risk-stream.service');
const { evaluateRiskContext } = require('../../src/modules/trading/challenge-risk-engine');
const { instantAccountFields } = require('./fixtures/instant-risk');

function sessionQuery(value) {
  return {
    session() { return this; },
    lean: async () => value,
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
}

function createFixture({ now = () => new Date('2026-09-26T12:00:00.000Z') } = {}) {
  const events = [];
  const lifecycle = [];
  const cleanup = [];
  const outbox = [];
  const account = {
    _id: '64b000000000000000000001',
    financialRevision: 7,
    riskSequence: 0,
    lastEvaluatedRiskSequence: 0,
    riskProcessingState: 'RESOLVED',
    riskDayKey: '2026-09-25',
    riskTimezone: 'UTC',
    tradingEnabled: true,
    status: 'ACTIVE',
    state: {
      initialBalance: '100000',
      dailyStartEquity: '100000',
      realizedPnlToday: '0',
    },
    riskPolicy: {
      dailyLoss: { limit: '3000' },
      maxLoss: { limit: '6000' },
    },
    metadata: new Map([['riskPolicyVersion', 'ACG_FUNDED_V1']]),
    async save() { return this; },
  };

  class EventDoc {
    constructor(input) { Object.assign(this, input); this._id = `e-${events.length + 1}`; }
    async save() {
      if (!events.includes(this)) events.push(this);
      return this;
    }
  }
  EventDoc.findOne = filter => {
    const row = events.find(event =>
      String(event.accountId) === String(filter.accountId)
      && (filter.eventKey == null || event.eventKey === filter.eventKey)
      && (filter.sequence == null || Number(event.sequence) === Number(filter.sequence))
    ) || null;
    return sessionQuery(row);
  };
  EventDoc.find = filter => ({
    select() { return this; },
    async lean() {
      return events.filter(event => !filter?.state || event.state === filter.state);
    },
  });

  const accountModel = {
    findById() { return sessionQuery(account); },
  };

  const recordTo = rows => class {
    constructor(input) { Object.assign(this, input); }
    async save({ session }) { this.session = session; rows.push(this); }
  };
  const service = new RiskStreamService({
    accountModel,
    eventModel: EventDoc,
    runTransaction: async work => work({ id: 'fake-session' }),
    lifecycleModel: recordTo(lifecycle),
    cleanupJobModel: recordTo(cleanup),
    platformEventRelay: { async enqueueControl(record) { outbox.push(record); } },
    now,
  });

  return { service, account, events, lifecycle, cleanup, outbox };
}

test('Instant LIVE journal latches once, rolls to a fresh UTC baseline, and ignores late prior-day valuations', async () => {
  const { service, account, events } = createFixture();
  Object.assign(account, instantAccountFields('2026-09-25', { originalAllocation: '5000' }));
  account.state.dailyStartEquity = '5000';
  const valuation = {
    accountId: account._id, complete: true, valuationStatus: 'LIVE', financialRevision: 7,
    balance: '4850', equity: '4850', floatingPnl: '0', usedMargin: '0',
    freeMargin: '4850', valuedAtMs: Date.parse('2026-09-25T23:59:59Z'), sequence: 12,
  };
  const dailyHit = await service.ingestValuation(valuation);
  assert.equal(account.instantRisk.dailyPausedRiskDayKey, '2026-09-25');
  assert.equal(evaluateRiskContext(dailyHit.event.context).dailyPaused, true);
  assert.equal((await service.ingestValuation(valuation)).duplicate, true);
  assert.equal(events.length, 1);
  const nextDay = await service.ingestValuation({
    ...valuation, valuedAtMs: Date.parse('2026-09-26T00:00:01Z'), sequence: 13,
  });
  assert.deepEqual(nextDay.created.map(item => item.type), ['RISK_DAY_ROLLOVER', 'VALUATION']);
  assert.equal(account.riskDayKey, '2026-09-26');
  assert.equal(account.state.dailyStartEquity, '4850');
  assert.equal(evaluateRiskContext(nextDay.event.context).dailyPaused, false);
  assert.equal((await service.ingestValuation(valuation)).code, 'STALE_RISK_DAY');
  assert.equal(account.riskDayKey, '2026-09-26');
});

test('Instant floating breach completes the valuation event, terminal state, cleanup and outbox exactly once', async () => {
  const { service, account, events, lifecycle, cleanup, outbox } = createFixture();
  Object.assign(account, instantAccountFields('2026-09-26', { originalAllocation: '5000' }), { status: 'PAUSED' });
  account.tenantId = 'tenant';
  account.state.dailyStartEquity = '5100';
  const result = await service.ingestValuation({
    accountId: account._id, complete: true, valuationStatus: 'LIVE', financialRevision: 7,
    balance: '5100', equity: '4950', floatingPnl: '-150', usedMargin: '120',
    freeMargin: '4830', valuedAtMs: Date.parse('2026-09-26T12:00:00Z'), sequence: 12,
  });
  const outcome = evaluateRiskContext(result.event.context);
  assert.equal(outcome.reason, 'FLOATING_LOSS_LIMIT_REACHED');
  const completion = { state: 'BREACHED', result: outcome };
  await service.complete(account._id, 1, completion);
  await service.complete(account._id, 1, completion);
  assert.equal(account.status, 'BREACHED');
  assert.equal(account.tradingEnabled, false);
  assert.equal(events[0].state, 'BREACHED');
  assert.equal(lifecycle.length, 1);
  assert.equal(lifecycle[0].metadata.sourceRiskEventId, 'e-1');
  assert.equal(cleanup.length, 1);
  assert.equal(cleanup[0].breachAction, 'LIQUIDATE_AND_LOCK');
  assert.equal(cleanup[0].sourceRiskEventId, 'e-1');
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].session, lifecycle[0].session);
});

test('risk-day rollover and valuation receive consecutive sequences in one transaction boundary', async () => {
  const { service, account, events } = createFixture();

  const result = await service.ingestValuation({
    accountId: String(account._id),
    complete: true,
    valuationStatus: 'LIVE',
    financialRevision: 7,
    balance: '100000',
    equity: '98000',
    floatingPnl: '-2000',
    usedMargin: '1200',
    freeMargin: '96800',
    marginLevel: '8166.6667',
    sequence: 55,
    valuedAtMs: Date.parse('2026-09-26T12:00:00.000Z'),
  });

  assert.equal(result.accepted, true);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'RISK_DAY_ROLLOVER');
  assert.equal(events[0].sequence, 1);
  assert.equal(events[1].type, 'VALUATION');
  assert.equal(events[1].sequence, 2);
  assert.equal(account.riskSequence, 2);
  assert.equal(account.riskDayKey, '2026-09-26');
  assert.equal(String(account.state.dailyStartEquity), '98000');
  assert.equal(events[1].context.financialRevision, 7);
  assert.equal(events[1].context.policyVersion, 'ACG_FUNDED_V1');
});

test('duplicate valuation is idempotent and does not allocate another sequence', async () => {
  const { service, account, events } = createFixture();
  account.riskDayKey = '2026-09-26';

  const valuation = {
    accountId: String(account._id),
    complete: true,
    valuationStatus: 'LIVE',
    financialRevision: 7,
    balance: '100000',
    equity: '99000',
    floatingPnl: '-1000',
    usedMargin: '1000',
    freeMargin: '98000',
    marginLevel: '9900',
    sequence: 77,
    valuedAtMs: 123456,
  };

  const first = await service.ingestValuation(valuation);
  const second = await service.ingestValuation(valuation);

  assert.equal(first.accepted, true);
  assert.equal(second.accepted, true);
  assert.equal(second.duplicate, true);
  assert.equal(events.length, 1);
  assert.equal(account.riskSequence, 1);
});

test('valuation calculated from an older financial revision is rejected before risk sequencing', async () => {
  const { service, account, events } = createFixture();
  account.riskDayKey = '2026-09-26';

  const result = await service.ingestValuation({
    accountId: String(account._id),
    complete: true,
    valuationStatus: 'LIVE',
    financialRevision: 6,
    equity: '93000',
    sequence: 99,
    valuedAtMs: 999,
  });

  assert.equal(result.accepted, false);
  assert.equal(result.stale, true);
  assert.equal(result.code, 'STALE_VALUATION_REVISION');
  assert.equal(events.length, 0);
  assert.equal(account.riskSequence, 0);
});

test('missing durable sequence marks account RISK_UNRESOLVED instead of skipping ahead', async () => {
  const { service, account } = createFixture();
  account.riskDayKey = '2026-09-26';
  account.riskSequence = 3;
  account.lastEvaluatedRiskSequence = 1;

  const next = await service.getNext(String(account._id));

  assert.equal(next.gap, true);
  assert.equal(next.expectedSequence, 2);
  assert.equal(account.riskProcessingState, 'RISK_UNRESOLVED');
  assert.equal(account.riskUnresolvedReason, 'RISK_SEQUENCE_GAP');
});


test('already committed event replay is idempotent during deployment handover', async () => {
  const { service, account, events } = createFixture();
  account.riskDayKey = '2026-09-26';
  account.riskSequence = 1;
  account.lastEvaluatedRiskSequence = 1;
  const committed = {
    accountId: String(account._id), sequence: 1, state: 'EVALUATED',
    result: { breached: false },
  };
  events.push(committed);
  const result = await service.complete(String(account._id), 1, {
    state: 'BREACHED', result: { breached: true },
  });
  assert.equal(result, committed);
  assert.equal(committed.state, 'EVALUATED');
  assert.equal(account.lastEvaluatedRiskSequence, 1);
  assert.equal(account.riskProcessingState, 'RESOLVED');
});

test('out-of-order replay with unprocessed journal entry is not acknowledged', async () => {
  const { service, account, events } = createFixture();
  account.riskDayKey = '2026-09-26';
  account.riskSequence = 2;
  account.lastEvaluatedRiskSequence = 2;
  events.push({ accountId: String(account._id), sequence: 1, state: 'RECEIVED' });
  await assert.rejects(() => service.complete(String(account._id), 1), {
    code: 'RISK_SEQUENCE_OUT_OF_ORDER',
  });
});
