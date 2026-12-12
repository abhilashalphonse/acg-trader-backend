'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { InstantNewsEvidenceReader } = require('../../src/modules/trading/instant-news-evidence.reader');
const { calendarSnapshotChecksum } = require('../../src/modules/trading/news-calendar-snapshot.model');
const { CALENDAR_SCOPE_VERSION } = require('../../src/modules/trading/calendar-evidence-scope');
const { resolveStagingEventRelevance } = require('../../src/modules/trading/instant-news-publication');

const time = Date.parse('2026-12-10T12:00:00.000Z');
const at = (minutes) => new Date(time + minutes * 60_000);
const scope = { tenantId: '0123456789abcdef01234567', accountId: 'fedcba9876543210fedcba98' };
const close = {
  dealId: 'partial-1',
  positionId: '00aa11bb22cc33dd44ee55ff',
  symbol: 'EURUSD',
  type: 'PARTIAL_CLOSE',
  executedAt: at(10),
};
const opening = { dealId: 'open-1', orderId: 'order-1', symbol: 'EURUSD', executedAt: at(-10) };
const position = { sourceOrderId: opening.orderId, symbol: 'EURUSD', openedAt: at(-10), closedAt: at(25) };
const release = { id: 'release-1', timestamp: at(0).toISOString(), impact: 'HIGH', currency: 'USD', allDay: false };
const snapshot = (events = [release], overrides = {}) => ({
  _id: 'calendar-v1',
  provider: 'financecalendar-high-impact',
  fetchedAt: at(-50),
  coverageFrom: at(-60),
  coverageTo: at(60),
  events,
  checksum: createHash('sha256').update(JSON.stringify(events)).digest('hex'),
  ...overrides,
});
const reference = (overrides = {}) => ({
  snapshotVersion: 'calendar-v1',
  symbol: 'EURUSD',
  observedAt: at(12),
  coverageFrom: at(-20),
  coverageTo: at(20),
  dataStatus: 'FRESH',
  ...overrides,
});

function fixture({
  closeRow = close,
  openingRows = [opening],
  positionRow = position,
  snapshots = [snapshot()],
  coverageReader = async () => ({ relevanceVersion: 'fixture-fx-v1', references: [reference()] }),
  relevanceResolver = ({ event }) => event.currency === 'USD',
} = {}) {
  const calls = [];
  const reader = new InstantNewsEvidenceReader({
    dealModel: {
      findOne(filter) {
        calls.push({ operation: 'close', filter });
        return { lean: async () => closeRow };
      },
      find(filter) {
        calls.push({ operation: 'open', filter });
        return { limit: (limit) => {
          assert.equal(limit, 2);
          return { lean: async () => openingRows };
        } };
      },
    },
    positionModel: {
      findOne(filter) {
        calls.push({ operation: 'position', filter });
        return { lean: async () => positionRow };
      },
    },
    snapshotModel: {
      find(filter) {
        calls.push({ operation: 'calendar', filter });
        return { lean: async () => snapshots.filter(item => filter._id.$in.includes(item._id)) };
      },
    },
    readCoverage: coverageReader,
    resolveEventRelevance: relevanceResolver,
  });
  return { calls, evaluate: (overrides = {}) => reader.evaluate({ ...scope, dealId: close.dealId, evaluatedAt: at(40), ...overrides }) };
}

test('a scoped gap protects the affected claim and leaves unrelated instruments settleable', async () => {
  const instrumentScopes = { EURUSD: ['currency:EUR', 'currency:USD'], GBPCHF: ['currency:GBP', 'currency:CHF'] };
  const coverage = Object.values(instrumentScopes).flat().map(scope => ({ scope, from: +at(-60), to: +at(60) }));
  const verification = {
    relevanceVersion: CALENDAR_SCOPE_VERSION, instrumentScopes, coverage,
    gaps: [{ scope: 'currency:USD', from: +at(0), to: +at(1) }],
  };
  const scopedSnapshot = snapshot([release], { verification, checksum: calendarSnapshotChecksum([release], verification) });
  const forSymbol = symbol => fixture({
    closeRow: { ...close, symbol }, openingRows: [{ ...opening, symbol }], positionRow: { ...position, symbol },
    snapshots: [scopedSnapshot], relevanceResolver: resolveStagingEventRelevance,
    coverageReader: async () => ({ requireScoped: true, relevanceVersion: CALENDAR_SCOPE_VERSION, references: [reference({ symbol })] }),
  });
  assert.equal((await forSymbol('EURUSD').evaluate()).status, 'REVIEW');
  assert.equal((await forSymbol('GBPCHF').evaluate()).status, 'NON_QUALIFYING');
  scopedSnapshot.verification = { ...verification, gaps: [] };
  assert.equal((await forSymbol('GBPCHF').evaluate()).status, 'REVIEW');
});

test('authoritative reconciliation resolves a held trade without backdating the publication', async () => {
  const verification = {
    relevanceVersion: CALENDAR_SCOPE_VERSION,
    instrumentScopes: { EURUSD: ['currency:EUR', 'currency:USD'] },
    coverage: [], gaps: [],
    history: {
      reviewedAt: +at(20),
      coverage: ['currency:EUR', 'currency:USD'].map(scope => ({ scope, from: +at(-20), to: +at(19) })),
      gaps: [], events: [release],
    },
  };
  const snapshots = [snapshot([], { verification, checksum: calendarSnapshotChecksum([], verification) })];
  const historical = { _id: 'calendar-v1', publishedAt: at(22), freshUntil: at(50), dataStatus: 'FRESH' };
  const { evaluate } = fixture({
    snapshots, relevanceResolver: resolveStagingEventRelevance,
    coverageReader: async () => ({ requireScoped: true, relevanceVersion: CALENDAR_SCOPE_VERSION, references: [], historical }),
  });
  const result = await evaluate();
  assert.equal(result.status, 'QUALIFYING');
  assert.equal(result.matchedEvents[0].heldAcrossRelease, true);
  assert.equal(result.captureReferences[0].kind, 'AUTHORITATIVE_REVIEW');
  assert.equal(result.captureReferences[0].observedAt, at(22).toISOString());
  assert.equal((await evaluate({ evaluatedAt: at(21) })).status, 'REVIEW');
});

test('joins the scoped immutable close and opening fill to captured calendar evidence', async () => {
  const { calls, evaluate } = fixture({
    coverageReader: async (input) => {
      assert.deepEqual(input.deal.openedAt, opening.executedAt);
      assert.deepEqual(input.deal.closedAt, close.executedAt);
      return { relevanceVersion: 'fixture-fx-v1', references: [reference()] };
    },
  });
  const result = await evaluate();
  assert.equal(result.status, 'QUALIFYING');
  assert.equal(result.dealId, close.dealId);
  assert.equal(result.openingDealId, opening.dealId);
  assert.equal(result.closedAt, close.executedAt.toISOString());
  assert.equal(result.positionId, close.positionId);
  assert.equal(result.matchedEvents[0].eventId, release.id);
  assert.equal(result.matchedEvents[0].heldAcrossRelease, true);
  assert.equal(result.relevanceVersion, 'fixture-fx-v1');
  assert.equal(result.captureReferences[0].checksum, snapshot().checksum);
  assert.deepEqual(calls.map(call => call.operation), ['close', 'position', 'open', 'calendar']);
  for (const { filter } of calls.slice(0, 3)) {
    assert.equal(filter.tenantId, scope.tenantId);
    assert.equal(filter.accountId, scope.accountId);
  }
  assert.equal(calls[0].filter.dealId, close.dealId);
  assert.equal(calls[1].filter._id, close.positionId);
  assert.equal(calls[2].filter.positionId, close.positionId);
  assert.deepEqual(calls[2].filter.type.$in, ['OPEN', 'REVERSE_OPEN']);
  assert.deepEqual(calls[3].filter._id.$in, ['calendar-v1']);
});

test('raw calendar rows alone provide no historical authority', async () => {
  const { calls, evaluate } = fixture({ coverageReader: null });
  const result = await evaluate();
  assert.equal(result.status, 'REVIEW');
  assert.ok(result.reviewReasons.includes('CALENDAR_CAPTURE_PROVENANCE_MISSING'));
  assert.equal(calls.some(call => call.operation === 'calendar'), false);
});

test('missing or altered close attribution requires review before any calendar read', async () => {
  for (const overrides of [
    { closeRow: null },
    { closeRow: { ...close, type: 'OPEN' } },
    { positionRow: { ...position, sourceOrderId: 'other-order' } },
    { positionRow: { ...position, openedAt: at(-11) } },
    { openingRows: [] },
    { openingRows: [opening, { ...opening, dealId: 'open-2' }] },
  ]) {
    const { evaluate, calls } = fixture(overrides);
    assert.equal((await evaluate()).status, 'REVIEW');
    assert.equal(calls.some(call => call.operation === 'calendar'), false);
  }
});

test('an absent, tampered, future or wrong-symbol snapshot reference cannot prove coverage', async () => {
  for (const overrides of [
    { snapshots: [] },
    { snapshots: [snapshot([release], { checksum: 'invalid' })] },
    { coverageReader: async () => ({
      relevanceVersion: 'fixture-fx-v1', references: [reference({ observedAt: at(-51) })],
    }) },
    { coverageReader: async () => ({
      relevanceVersion: 'fixture-fx-v1', references: [reference({ observedAt: at(41) })],
    }) },
    { coverageReader: async () => ({
      relevanceVersion: 'fixture-fx-v1', references: [reference({ symbol: 'USDJPY' })],
    }) },
    { coverageReader: async () => ({
      relevanceVersion: 'fixture-fx-v1', references: [reference({ coverageTo: at(90) })],
    }) },
  ]) {
    const result = await fixture(overrides).evaluate();
    assert.equal(result.status, 'REVIEW');
    assert.ok(result.reviewReasons.includes('CALENDAR_SNAPSHOT_REFERENCE_UNVERIFIED'));
  }
});

test('captured freshness and bounded time coverage carry through to the classification', async () => {
  const stale = fixture({ coverageReader: async () => ({
    relevanceVersion: 'fixture-fx-v1', references: [reference({ dataStatus: 'VALID_GRACE' })],
  }) });
  assert.ok((await stale.evaluate()).reviewReasons.includes('CALENDAR_NOT_FRESH'));
  const gap = fixture({ coverageReader: async () => ({
    relevanceVersion: 'fixture-fx-v1', references: [reference({ coverageTo: at(12) })],
  }) });
  assert.ok((await gap.evaluate()).reviewReasons.includes('CALENDAR_COVERAGE_INCOMPLETE'));
});

test('unresolved instrument relevance enters review while an explicitly irrelevant event does not qualify', async () => {
  const unknown = await fixture({ relevanceResolver: () => undefined }).evaluate();
  assert.equal(unknown.status, 'REVIEW');
  assert.ok(unknown.reviewReasons.includes('CALENDAR_INSTRUMENT_RELEVANCE_UNRESOLVED'));
  const irrelevant = await fixture({ relevanceResolver: () => false }).evaluate();
  assert.equal(irrelevant.status, 'NON_QUALIFYING');
});

test('outside-interval events never require a relevance decision', async () => {
  const old = { ...release, id: 'outside', timestamp: at(-45).toISOString() };
  const result = await fixture({
    snapshots: [snapshot([old, release])],
    relevanceResolver: ({ event }) => event.id === release.id ? true : undefined,
  }).evaluate();
  assert.equal(result.status, 'QUALIFYING');
  assert.equal(result.matchedEvents[0].eventId, release.id);
});

test('repeating a captured version does not duplicate evidence or calendar lookups', async () => {
  const { calls, evaluate } = fixture({ coverageReader: async () => ({
    relevanceVersion: 'fixture-fx-v1', references: [reference(), reference()],
  }) });
  const result = await evaluate();
  assert.equal(result.status, 'QUALIFYING');
  assert.equal(result.captureReferences.length, 1);
  assert.equal(result.matchedEvents.length, 1);
  assert.deepEqual(calls.at(-1).filter._id.$in, ['calendar-v1']);
});

test('invalid ownership selectors fail before querying the models', async () => {
  const { calls, evaluate } = fixture();
  await assert.rejects(evaluate({ tenantId: { $ne: null } }), TypeError);
  assert.deepEqual(calls, []);
});
