'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  combineInstantEvents, createInstantCombinedCalendar, normalizeOfficialSchedule, OFFICIAL_CALENDAR_PUBLISHERS,
} = require('../../src/modules/trading/instant-combined-calendar');
const { scopedCalendarIntervals } = require('../../src/modules/trading/calendar-evidence-scope');
const { loadNorgesRateDecisions } = require('../../src/modules/trading/official-norges-calendar');
const officialSample = require('./fixtures/instant-official-schedule-2026-12.json');

const now = Date.parse('2026-12-12T10:00:00Z');
const from = Date.parse('2026-12-12T05:00:00Z');
const through = Date.parse('2026-12-19T10:00:00Z');
const date = '2026-12-17';
const official = {
  id: 'official:norges-decision-2026-12-17', date, status: 'scheduled', currency: 'NOK',
  series: 'rate-decision', timestamp: date + 'T09:00:00.000Z', title: 'Norges Bank rate decision',
  qualifies: true, sourceUrl: 'https://www.norges-bank.no/en/news-events/calendar/policy-rate-decisions/26-12-17/',
};
const biquote = {
  id: 'biquote:rate', source: 'biquote', currency: 'NOK', date, title: 'Norges Bank Interest Rate Decision',
  status: 'scheduled', timestamp: official.timestamp, impact: 'MEDIUM',
};

function merge(options) {
  return combineInstantEvents({ from, through, now, freeEvents: [], officialEvents: [], ...options });
}

test('the official benchmark keeps tentative dates and does not attest completeness', () => {
  const record = normalizeOfficialSchedule(officialSample, now);
  assert.equal(record.coverage.size, 0);
  assert.equal(record.events.find(event => event.currency === 'SGD').timestamp, null);
  assert.equal(record.events.find(event => event.currency === 'JPY').timestamp, null);
  assert.equal(record.events.find(event => event.currency === 'NOK').qualifies, true);
  assert.equal(record.events.find(event => event.currency === 'JPY').qualifies, false);
  assert.throws(() => normalizeOfficialSchedule({
    ...officialSample, events: [{ ...officialSample.events[0], sourceUrl: 'https://cnb.cz.example.com/' }],
  }, now), /publisher/);
});

test('an exact reviewed release replaces its free-feed duplicate and retains provenance', () => {
  const result = merge({ freeEvents: [biquote], officialEvents: [official] });
  assert.deepEqual(result.disputes, []);
  assert.deepEqual(result.events.map(event => [event.id, event.timestamp, event.instantFxCurrency, event.provenance]), [
    [official.id, official.timestamp, 'NOK', [official.sourceUrl, 'biquote']],
  ]);
  const pending = merge({ freeEvents: [biquote], officialEvents: [{ ...official, qualifies: false }] });
  assert.deepEqual(pending.disputes, [official.id]);
  assert.equal(pending.events[0].calendarStatus, 'impact-review');
  const confirmedHigh = merge({
    freeEvents: [{ ...biquote, impact: 'HIGH' }], officialEvents: [{ ...official, qualifies: false }],
  });
  assert.deepEqual(confirmedHigh.disputes, []);
});

test('time conflicts, date-only events and missing upcoming entries cannot certify a combined publication', () => {
  const conflict = merge({
    freeEvents: [{ ...biquote, impact: 'HIGH', timestamp: date + 'T10:00:00Z' }], officialEvents: [official],
  });
  assert.deepEqual(conflict.disputes, [official.id]);
  assert.equal(conflict.events.length, 1);
  assert.equal(conflict.events[0].timestamp, official.timestamp);
  assert.deepEqual(conflict.gaps, [{ scope: 'currency:NOK', from: Date.parse(official.timestamp), to: Date.parse(date + 'T10:00:00Z') + 1 }]);
  const tentative = merge({ officialEvents: [{ ...official, status: 'tentative', timestamp: null }] });
  assert.deepEqual(tentative.disputes, [official.id]);
  assert.equal(tentative.events[0].timestamp, null);
  assert.equal(tentative.events[0].allDay, true);
  const missing = merge({ previousEvents: conflict.events });
  assert.deepEqual(missing.disputes, [official.id]);
  assert.equal(missing.events[0].id, official.id);
});

test('an explicit official cancellation prevents reintroducing a free-feed release', () => {
  const high = { ...biquote, impact: 'HIGH' };
  const previous = merge({ freeEvents: [high] });
  const cancelled = merge({
    previousEvents: previous.events, freeEvents: [high], officialEvents: [{ ...official, status: 'cancelled' }],
  });
  assert.deepEqual(cancelled.events, []);
  assert.deepEqual(cancelled.disputes, []);
  const replay = merge({ freeEvents: [high], priorCancelled: cancelled.cancelled });
  assert.deepEqual(replay.events, []);
});

test('Norges Bank reads the release clock in Oslo time during winter and summer', async () => {
  for (const [slug, day, time] of [['26-12-17', '2026-12-17', '09:00'], ['26-06-18', '2026-06-18', '08:00']]) {
    const midnight = Date.parse(day + 'T00:00:00Z');
    const result = await loadNorgesRateDecisions({
      from: midnight, through: midnight + 86400000,
      getText: async url => url.includes('?tab=')
        ? `<a href="/en/news-events/calendar/policy-rate-decisions/${slug}/">`
        : `<time datetime="${day}T10:00:00">`,
    });
    assert.equal(result[0].timestamp, `${day}T${time}:00.000Z`);
  }
});

test('missing publishers and timing disputes invalidate only their scopes and release intervals', async () => {
  const coverage = ['USD', 'EUR', 'GBP', 'CHF', 'NOK'].map(currency => ({
    currency, from: new Date(from).toISOString(), through: new Date(through).toISOString(),
    bank: 'https://' + OFFICIAL_CALENDAR_PUBLISHERS[currency][0],
    statistics: 'https://' + OFFICIAL_CALENDAR_PUBLISHERS[currency][1],
  }));
  const schedule = {
    version: 1, reviewedAt: new Date(now).toISOString(), coverage,
    events: [{ ...official, id: official.id.replace('official:', '') }, {
      id: 'eur-date-only', currency: 'EUR', series: 'rate-decision', date, status: 'tentative',
      title: 'Unconfirmed announcement', sourceUrl: 'https://www.ecb.europa.eu/',
    }],
  };
  let outage = false;
  const service = createInstantCombinedCalendar({
    readSchedule: async () => schedule,
    fetchImpl: async url => {
      const { hostname, search, pathname } = new URL(url);
      if (hostname === 'showmytrades.com') return Response.json({ events: [], server_time: now / 1000 });
      if (hostname === 'biquote.io') return Response.json([]);
      if (hostname === 'www.bls.gov') return outage ? new Response('', { status: 503 }) : new Response(
        'BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Employment Situation\nDTSTART:20261204T133000Z\nEND:VEVENT\nEND:VCALENDAR',
      );
      if (search) return new Response('<a href="/en/news-events/calendar/policy-rate-decisions/26-12-17/">');
      assert.match(pathname, /26-12-17/);
      return new Response('<time datetime="2026-12-17T10:00:00">');
    },
  });
  const ready = await service.load({ now });
  assert.equal(ready.ready, true);
  assert.ok(ready.verification.uncoveredCurrencies.includes('DKK'));
  assert.ok(ready.events.some(event => event.id === official.id));
  const sample = Date.parse(date + 'T10:00:00Z');
  const project = (result, symbol, start = sample) => scopedCalendarIntervals({
    verification: result.verification, symbol, from: start, to: start + 3600000,
  });
  assert.deepEqual(project(ready, 'EURUSD'), []);
  assert.ok(project(ready, 'EURUSD', sample - 86400000).length);
  assert.ok(project(ready, 'GBPCHF').length);
  outage = true;
  const degraded = await service.load({ now });
  assert.equal(degraded.ready, true);
  assert.equal(degraded.verification.sourceStatus.bls, 'UNAVAILABLE');
  assert.deepEqual(project(degraded, 'GBPUSD'), []);
  assert.ok(project(degraded, 'GBPCHF').length);
});
