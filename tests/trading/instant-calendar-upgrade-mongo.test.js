'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const mongoose = require('mongoose');
const { ensureCriticalIndexes } = require('../../src/config/indexes');
const { verifyTransactionSupport } = require('../../src/config/database');
const { NewsCalendarSnapshot, NewsCalendarPublication } = require('../../src/modules/trading/news-calendar-snapshot.model');
const { NewsCalendarSnapshotService } = require('../../src/modules/trading/news-calendar-snapshot.service');
const {
  createInstantPublicationCoverage, resolveStagingEventRelevance, normalizeInstantCalendarEvent,
  createInstantDashboardCalendar, INSTANT_RELEVANCE_VERSION,
} = require('../../src/modules/trading/instant-news-publication');
const { classifyInstantNewsEvidence } = require('../../src/modules/trading/instant-news-evidence');

const uri = process.env.INSTANT_TRADER_RISK_TEST_MONGODB_URI;
const minute = 60_000;
const epoch = Date.parse('2026-10-02T12:00:00Z');
const at = offset => new Date(epoch + offset);

test('Instant calendar upgrade and publication continuity on a Mongo replica', { skip: !uri }, async t => {
  const target = new URL(uri);
  assert.equal(target.hostname, '127.0.0.1');
  assert.equal(target.pathname, '/acg_instant_trader_risk_test');
  assert.ok(target.searchParams.get('replicaSet'));
  const dbName = 'acg_instant_calendar_' + randomUUID().replaceAll('-', '');
  await mongoose.connect(uri, { dbName, autoIndex: false, serverSelectionTimeoutMS: 5000 });
  t.after(async () => {
    try { await mongoose.connection.dropDatabase(); }
    finally { await mongoose.disconnect(); }
  });
  assert.equal(await verifyTransactionSupport(), true);

  const collection = NewsCalendarPublication.collection;
  const previousPublication = {
    _id: 'legacy-publication',
    feedKey: 'legacy-feed',
    generation: 1,
    publishedAt: at(0),
    freshUntil: at(minute),
    dataStatus: 'FRESH',
  };

  await t.test('startup adds both missing indexes on an existing publication collection', async () => {
    await NewsCalendarPublication.create(previousPublication);
    assert.deepEqual((await collection.indexes()).map(index => index.name), ['_id_']);

    for (let attempt = 0; attempt < 2; attempt++) {
      const prepared = await ensureCriticalIndexes();
      assert.ok(prepared.includes('NewsCalendarPublication'));
    }

    const indexes = await collection.indexes();
    const generation = indexes.find(index => index.name === 'feedKey_1_generation_1');
    assert.deepEqual(Object.entries(generation.key), [['feedKey', 1], ['generation', 1]]);
    assert.equal(generation.unique, true);
    const coverage = indexes.find(index => index.name === 'feedKey_1_publishedAt_1_generation_1');
    assert.deepEqual(Object.entries(coverage.key), [['feedKey', 1], ['publishedAt', 1], ['generation', 1]]);
    assert.deepEqual(await collection.findOne({ _id: previousPublication._id }), previousPublication);
    await assert.rejects(NewsCalendarPublication.create({ ...previousPublication, _id: 'duplicate-generation' }), { code: 11000 });
  });

  await t.test('real publications overlap across normal polling and leave outages in review', async () => {
    let clock = epoch;
    let upstreamAvailable = true;
    const event = {
      id: 'release-1', title: 'Czech rate decision', impact: 'high', currency: 'CZK',
      timestamp: at(12 * minute).toISOString(),
    };
    const calendar = new NewsCalendarSnapshotService({
      config: {
        calendarProvider: 'financecalendar',
        financeCalendarBaseUrl: 'https://calendar.invalid',
        newsCalendarCacheTtlMs: minute,
        newsCalendarStaleMaxMs: 15 * minute,
        newsCalendarHttpTimeoutMs: 8000,
      },
      normalizeEvent: normalizeInstantCalendarEvent,
      publicationModel: NewsCalendarPublication,
      instantCalendarValidated: true,
      now: () => clock,
      fetchImpl: async () => {
        clock += 2000; // Virtual provider latency. The Mongo publication transaction is real.
        return upstreamAvailable ? { ok: true, json: async () => [event] } : { ok: false, status: 503 };
      },
    });

    async function pollBetween(startOffset, endOffset) {
      for (let offset = startOffset; offset <= endOffset; offset += 15000) {
        clock = epoch + offset;
        await calendar.tick();
      }
    }

    await pollBetween(0, 25 * minute);
    let rows = await collection.find({ feedKey: calendar.key }).sort({ generation: 1 }).toArray();
    assert.ok(rows.length > 10);
    for (const [index, next] of rows.slice(1).entries()) {
      assert.ok(next.publishedAt < rows[index].freshUntil, 'replacement must be published before the preceding snapshot expires');
    }

    const readCoverage = createInstantPublicationCoverage({ feedKey: calendar.key, relevanceVersion: INSTANT_RELEVANCE_VERSION });
    const readDashboard = createInstantDashboardCalendar({ feedKey: calendar.key, validated: true, now: () => clock });
    const calendarQuery = { from: '2026-10-02', to: '2026-10-08' };
    const displayed = await readDashboard(calendarQuery);
    assert.equal(displayed.dataStatus, 'LIVE');
    assert.equal(displayed.partialCoverage, true);
    assert.equal(displayed.snapshotVersion, rows.at(-1)._id);
    assert.deepEqual(displayed.freshUntil, rows.at(-1).freshUntil);
    assert.deepEqual(displayed.events.map(({ id, currency, symbols }) => ({ id, currency, symbols: [...symbols].sort() })), [
      { id: 'release-1', currency: 'CZK', symbols: ['EURCZK', 'GBPCZK', 'USDCZK'] },
    ]);
    assert.ok(displayed.currencyOptions.includes('CZK'));
    assert.ok(displayed.currencyOptions.includes('HKD'));
    const unavailable = createInstantDashboardCalendar({ feedKey: calendar.key, validated: false, now: () => clock });
    assert.equal((await unavailable(calendarQuery)).dataStatus, 'PENDING_VALIDATION');
    await assert.rejects(readDashboard({ from: '2026-02-31', to: '2026-03-08' }), { code: 'INVALID_CALENDAR_RANGE' });
    async function classify(dealId, openOffset, closeOffset, symbol = 'EURCZK') {
      const deal = {
        dealId, positionId: dealId + '-position', symbol,
        openedAt: at(openOffset), closedAt: at(closeOffset),
      };
      const evaluatedAt = new Date(clock);
      const { references, relevanceVersion } = await readCoverage({ deal, evaluatedAt });
      const calendarSegments = await Promise.all(references.map(async ref => ({
        ...ref,
        events: (await NewsCalendarSnapshot.findById(ref.snapshotVersion).lean()).events
          .filter(event => resolveStagingEventRelevance({ symbol, event, relevanceVersion })),
      })));
      return classifyInstantNewsEvidence({ deal, evaluatedAt, calendarSegments });
    }

    const ordinary = await classify('ordinary', 6 * minute, 6 * minute + 30000);
    assert.equal(ordinary.status, 'NON_QUALIFYING');

    const heldAcrossNews = await classify('news', 6 * minute, 18 * minute);
    assert.equal(heldAcrossNews.status, 'QUALIFYING');
    assert.equal(heldAcrossNews.matchedEvents[0].heldAcrossRelease, true);
    assert.equal(heldAcrossNews.matchedEvents[0].openedInWindow, false);
    assert.equal(heldAcrossNews.matchedEvents[0].closedInWindow, false);
    assert.equal((await classify('unaffected', 6 * minute, 18 * minute, 'EURUSD')).status, 'NON_QUALIFYING');

    const lastHealthy = rows.at(-1);
    upstreamAvailable = false;
    await pollBetween(25 * minute + 15000, 28 * minute);
    assert.equal(await collection.countDocuments({ feedKey: calendar.key }), rows.length);
    const expired = await readDashboard(calendarQuery);
    assert.equal(expired.dataStatus, 'UNAVAILABLE');
    assert.deepEqual(expired.events, []);
    upstreamAvailable = true;
    await pollBetween(28 * minute + 15000, 37 * minute);
    rows = await collection.find({ feedKey: calendar.key }).sort({ generation: 1 }).toArray();
    const recovered = rows.find(row => row.generation > lastHealthy.generation);
    assert.ok(recovered.publishedAt > lastHealthy.freshUntil);
    const acrossOutage = await classify('outage', 24 * minute, 31 * minute);
    assert.equal(acrossOutage.status, 'REVIEW');
    assert.ok(acrossOutage.reviewReasons.includes('CALENDAR_COVERAGE_INCOMPLETE'));
  });

  await t.test('a combined feed can supply evidence only after a complete publication commits', async () => {
    let clock = epoch;
    let ready = false;
    const event = normalizeInstantCalendarEvent({
      id: 'official:rate', title: 'Norges Bank rate decision', impact: 'high', currency: 'NOK',
      timestamp: at(8 * minute).toISOString(),
    });
    const source = {
      key: 'instant-combined-test', ttlMs: minute,
      async load() {
        return {
          ready, events: [event], coverageFrom: at(-minute), coverageTo: at(60 * minute),
          verification: { uncoveredCurrencies: ready ? [] : ['NOK'] },
        };
      },
    };
    const calendar = new NewsCalendarSnapshotService({
      config: { calendarProvider: 'financecalendar', newsCalendarHttpTimeoutMs: 2000, newsCalendarStaleMaxMs: 15 * minute },
      calendarSource: source, publicationModel: NewsCalendarPublication, instantCalendarValidated: true, now: () => clock,
    });
    const dashboard = createInstantDashboardCalendar({ feedKey: source.key, validated: true, now: () => clock });
    const query = { from: '2026-10-02', to: '2026-10-02' };
    await calendar.tick();
    assert.equal(calendar.read().dataStatus, 'PENDING_VALIDATION');
    assert.equal((await dashboard(query)).dataStatus, 'PENDING_VALIDATION');
    const first = await NewsCalendarPublication.findOne({ feedKey: source.key }).lean();
    assert.equal(first.dataStatus, 'PENDING_VALIDATION');

    ready = true;
    clock += 45000;
    await calendar.tick();
    const displayed = await dashboard(query);
    assert.equal(displayed.dataStatus, 'LIVE');
    assert.ok(displayed.events[0].symbols.includes('USDNOK'));
    const readCoverage = createInstantPublicationCoverage({ feedKey: source.key, relevanceVersion: INSTANT_RELEVANCE_VERSION });
    const { references } = await readCoverage({
      deal: { symbol: 'USDNOK', openedAt: at(10000), closedAt: at(20000) }, evaluatedAt: at(50000),
    });
    assert.deepEqual(references.map(ref => [ref.snapshotVersion, ref.dataStatus]), [
      [first._id, 'PENDING_VALIDATION'], [displayed.snapshotVersion, 'FRESH'],
    ]);
  });
});
