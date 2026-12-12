'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { classifyInstantNewsEvidence } = require('../../src/modules/trading/instant-news-evidence');

const releaseDate = Date.parse('2026-12-10T12:00:00.000Z');
const at = (minutes) => new Date(releaseDate + minutes * 60_000).toISOString();
const event = (id = 'release-a', minutes = 0, overrides = {}) => (
  { id, timestamp: at(minutes), impact: 'HIGH', allDay: false, ...overrides }
);
const deal = (openedAt, closedAt, dealId = 'close-1') => (
  { dealId, positionId: 'position-1', symbol: 'EURUSD', openedAt: at(openedAt), closedAt: at(closedAt) }
);
const segment = (events, overrides = {}) => ({
  snapshotVersion: 'calendar-a',
  symbol: 'EURUSD',
  dataStatus: 'FRESH',
  coverageFrom: at(-60),
  coverageTo: at(60),
  events,
  ...overrides,
});
const classify = (slice, calendarSegments, evaluatedAt = at(45)) => (
  classifyInstantNewsEvidence({ deal: slice, calendarSegments, evaluatedAt })
);

test('opening and closing fills on the exact five-minute boundaries both qualify', () => {
  const result = classify(deal(-5, 5), [segment([event()])]);
  assert.equal(result.status, 'QUALIFYING');
  assert.equal(result.dealId, 'close-1');
  assert.deepEqual(result.matchedEvents, [{
    eventId: 'release-a',
    releaseAt: at(0),
    windowStart: at(-5),
    windowEnd: at(5),
    openedInWindow: true,
    closedInWindow: true,
    heldAcrossRelease: true,
  }]);

  const openingOnly = classify(deal(5, 6), [segment([event()])]).matchedEvents[0];
  assert.deepEqual([openingOnly.openedInWindow, openingOnly.closedInWindow, openingOnly.heldAcrossRelease], [true, false, false]);
  const closingOnly = classify(deal(-6, -5), [segment([event()])]).matchedEvents[0];
  assert.deepEqual([closingOnly.openedInWindow, closingOnly.closedInWindow, closingOnly.heldAcrossRelease], [false, true, false]);
});

test('a held position qualifies with both fills outside the window', () => {
  const { status, matchedEvents: [match] } = classify(deal(-20, 20), [segment([event()])]);
  assert.equal(status, 'QUALIFYING');
  assert.deepEqual([match.openedInWindow, match.closedInWindow, match.heldAcrossRelease], [false, false, true]);
});

test('each partial close keeps its own identity and realised interval', () => {
  const evidence = [segment([event()])];
  const beforeRelease = classify(deal(-20, -6, 'partial-before'), evidence);
  const afterRelease = classify(deal(-20, 10, 'partial-after'), evidence);
  assert.equal(beforeRelease.positionId, afterRelease.positionId);
  assert.equal(beforeRelease.dealId, 'partial-before');
  assert.equal(beforeRelease.status, 'NON_QUALIFYING');
  assert.equal(afterRelease.dealId, 'partial-after');
  assert.equal(afterRelease.status, 'QUALIFYING');
});

test('overlapping windows and calendar versions retain one sorted match per release', () => {
  const alpha = event('release-alpha');
  const beta = event('release-beta', 2);
  const first = segment([beta, alpha, beta]);
  const second = segment([alpha, beta], { snapshotVersion: 'calendar-b' });
  const slice = deal(-2, 1);
  const result = classify(slice, [first, second, first]);
  const replay = classify(slice, [second, first]);
  assert.deepEqual(result, replay);
  assert.deepEqual(result.matchedEvents.map((match) => match.eventId), ['release-alpha', 'release-beta']);
  assert.deepEqual(result.snapshots.map((snapshot) => snapshot.snapshotVersion), ['calendar-a', 'calendar-b']);
});

test('full coverage spans contiguous snapshot slices, including releases during long holds', () => {
  const evidence = [
    segment([], { coverageFrom: at(-60), coverageTo: at(-15) }),
    segment([event()], { snapshotVersion: 'calendar-b', coverageFrom: at(-15), coverageTo: at(10) }),
    segment([], { snapshotVersion: 'calendar-c', coverageFrom: at(10), coverageTo: at(60) }),
  ];
  assert.equal(classify(deal(-30, 30), evidence).status, 'QUALIFYING');
  const gap = classify(deal(-30, 30), [evidence[0], evidence[2]]);
  assert.equal(gap.status, 'REVIEW');
  assert.deepEqual(gap.reviewReasons, ['CALENDAR_COVERAGE_INCOMPLETE']);
});

test('an exclusive calendar boundary must include a release exactly five minutes after the close', () => {
  const slice = deal(-12, -5);
  const beforeRelease = segment([], { coverageTo: at(0) });
  assert.deepEqual(classify(slice, [beforeRelease]).reviewReasons, ['CALENDAR_COVERAGE_INCOMPLETE']);
  const afterRelease = segment([event()], { snapshotVersion: 'calendar-b', coverageFrom: at(0) });
  assert.equal(classify(slice, [beforeRelease, afterRelease]).status, 'QUALIFYING');
});

test('matched release must be past its full window before evidence is final', () => {
  const slice = deal(-11, -4);
  const evidence = [segment([event()])];
  assert.deepEqual(classify(slice, evidence, at(5)).reviewReasons, ['NEWS_WINDOW_OPEN']);
  assert.equal(classify(slice, evidence, new Date(releaseDate + 300_001)).status, 'QUALIFYING');
});

test('missing, expired and unvalidated calendar evidence enter review', () => {
  const slice = deal(-15, 15);
  assert.deepEqual(classify(slice, []).reviewReasons, ['CALENDAR_COVERAGE_INCOMPLETE']);
  for (const dataStatus of ['EXPIRED', 'VALID_GRACE', 'PENDING_VALIDATION']) {
    const result = classify(slice, [segment([event()], { dataStatus })]);
    assert.equal(result.status, 'REVIEW');
    assert.ok(result.reviewReasons.includes('CALENDAR_NOT_FRESH'));
    assert.equal(result.snapshots[0].dataStatus, dataStatus);
  }
});

test('missing or rescheduled releases in overlapping authoritative projections enter review', () => {
  const first = segment([event()]);
  const slice = deal(-15, 15);
  for (const events of [[], [event('release-a', 1)]]) {
    const second = segment(events, { snapshotVersion: 'calendar-b' });
    const result = classify(slice, [first, second]);
    assert.deepEqual(result, classify(slice, [second, first]));
    assert.equal(result.status, 'REVIEW');
    assert.deepEqual(result.reviewReasons, ['CALENDAR_EVENT_CONFLICT']);
    assert.deepEqual(result.matchedEvents, []);
  }
});

test('a high-impact relevant release without a reliable timestamp enters review', () => {
  const evidence = [segment([event('untimed', 0, { timestamp: null, allDay: true })])];
  const result = classify(deal(-15, 15), evidence);
  assert.equal(result.status, 'REVIEW');
  assert.deepEqual(result.reviewReasons, ['CALENDAR_EVENT_INCOMPLETE']);
});

test('an unrelated instrument or lower-impact event does not qualify a close', () => {
  const unrelated = segment([event()], { snapshotVersion: 'calendar-other', symbol: 'USDJPY' });
  const relevant = segment([event('medium', 0, { impact: 'MEDIUM' })]);
  const result = classify(deal(-20, 20), [unrelated, relevant]);
  assert.equal(result.status, 'NON_QUALIFYING');
  assert.deepEqual(result.matchedEvents, []);
  assert.deepEqual(result.snapshots.map((snapshot) => snapshot.snapshotVersion), ['calendar-a']);
});

test('missing, non-UTC and chronologically invalid fill evidence requires review', () => {
  const slice = deal(-1, 1);
  const evidence = [segment([event()])];
  for (const invalid of [{ openedAt: null }, { openedAt: '2026-12-10T11:58:00' }, { openedAt: at(6) }, { dealId: null }]) {
    assert.deepEqual(classify({ ...slice, ...invalid }, evidence).reviewReasons, ['DEAL_EVIDENCE_INCOMPLETE']);
  }
  assert.deepEqual(classify(slice, evidence, at(0)).reviewReasons, ['DEAL_EVIDENCE_INCOMPLETE']);
});
