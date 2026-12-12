'use strict';

const { readFile } = require('node:fs/promises');
const { normalizeShowMyTrades, parseBlsIcs, SHOW_MY_TRADES_CURRENCIES } = require('./free-calendar-sources');
const { normalizeInstantCalendarEvent } = require('./instant-news-publication');
const { loadNorgesRateDecisions } = require('./official-norges-calendar');
const { ACG_INSTRUMENT_CATALOG } = require('../instruments/instrument-catalog');
const {
  CALENDAR_SCOPE_VERSION, SCOPE_FORMAT, DAY_MS, newsCurrency, assetScope, currencyScope,
  instrumentCalendarScopes, eventCalendarScopes, disputedDateInterval,
} = require('./calendar-evidence-scope');

const HOUR_MS = 3_600_000;
const OFFICIAL_CALENDAR_PUBLISHERS = Object.freeze({
  AUD: ['rba.gov.au', 'abs.gov.au'], CAD: ['bankofcanada.ca', 'statcan.gc.ca'],
  CHF: ['snb.ch', 'bfs.admin.ch'], CNY: ['pbc.gov.cn', 'stats.gov.cn', 'chinamoney.com.cn'],
  CZK: ['cnb.cz', 'csu.gov.cz', 'czso.cz'], DKK: ['nationalbanken.dk', 'dst.dk'],
  EUR: ['ecb.europa.eu', 'ec.europa.eu'], GBP: ['bankofengland.co.uk', 'ons.gov.uk'],
  HUF: ['mnb.hu', 'ksh.hu'], JPY: ['boj.or.jp', 'stat.go.jp', 'esri.cao.go.jp'],
  HKD: ['hkma.gov.hk', 'censtatd.gov.hk'], INR: ['rbi.org.in', 'mospi.gov.in'],
  MXN: ['banxico.org.mx', 'inegi.org.mx'], NOK: ['norges-bank.no', 'ssb.no'],
  NZD: ['rbnz.govt.nz', 'stats.govt.nz'], SEK: ['riksbank.se', 'scb.se'],
  PLN: ['nbp.pl', 'stat.gov.pl'],
  SGD: ['mas.gov.sg', 'singstat.gov.sg', 'mti.gov.sg'], TRY: ['tcmb.gov.tr', 'tuik.gov.tr'],
  USD: ['federalreserve.gov', 'bls.gov', 'bea.gov'], ZAR: ['resbank.co.za', 'statssa.gov.za'],
});
const SERIES = Object.freeze({
  'rate-decision': /interest rate decision|policy rate decision|bank rate decision|monetary policy statement|rate announcement|cash rate decision/i,
  'consumer-prices': /consumer price index|inflation rate|\bcpi\b/i,
  'producer-prices': /producer price index|\bppi\b/i,
  employment: /employment situation|non.?farm|\bnfp\b|\bpayrolls\b|labour force survey/i,
  gdp: /gross domestic product|\bgdp\b/i,
  'asset-release': /$^/,
});
const EXACT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const OFFICIAL_QUALIFYING_SERIES = new Set(['rate-decision', 'consumer-prices']);
const ADDITIONAL_CURRENCIES = ['CZK', 'DKK', 'HUF', 'MXN', 'NOK', 'SEK', 'SGD', 'TRY', 'ZAR'];

function utc(value) {
  const ms = typeof value === 'string' && EXACT_TIME.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN;
}

function officialUrl(currency, value, role) {
  const url = evidenceUrl(value);
  const publishers = OFFICIAL_CALENDAR_PUBLISHERS[currency];
  const hosts = role === 'bank' ? publishers?.slice(0, 1) : role === 'statistics' ? publishers?.slice(1) : publishers;
  if (!hosts?.some(
    host => url.hostname === host || url.hostname.endsWith('.' + host),
  )) throw new Error('Unrecognized official calendar publisher');
  return url.href;
}

function evidenceUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port) throw new Error('Invalid calendar evidence URL');
  return url;
}

function scheduleScope(row) {
  if (row.asset && /^[A-Z0-9]{1,24}$/.test(row.asset) && !row.currency) return assetScope(row.asset);
  if (!row.asset && Object.hasOwn(OFFICIAL_CALENDAR_PUBLISHERS, row.currency)) return currencyScope(row.currency);
  throw new Error('Invalid official calendar scope');
}

function reviewedCoverage(rows, latest = Infinity) {
  const coverage = new Map();
  for (const row of rows) {
    const scope = scheduleScope(row);
    const from = utc(row.from);
    const through = utc(row.through);
    if (coverage.has(scope) || !Number.isFinite(from) || !Number.isFinite(through) || through <= from || through > latest) {
      throw new Error('Invalid official calendar coverage');
    }
    coverage.set(scope, {
      scope, from, to: through,
      authority: row.asset ? [evidenceUrl(row.source).href]
        : [officialUrl(row.currency, row.bank, 'bank'), officialUrl(row.currency, row.statistics, 'statistics')],
    });
  }
  return coverage;
}

function normalizeOfficialSchedule(payload, nowMs) {
  if (!payload || payload.version !== 1 || !Array.isArray(payload.events) || payload.events.length >= 500
    || !Array.isArray(payload.coverage) || payload.coverage.length >= 500
    || (payload.reconciledCoverage !== undefined && (!Array.isArray(payload.reconciledCoverage) || payload.reconciledCoverage.length >= 500))
    || !Number.isFinite(utc(payload.reviewedAt)) || utc(payload.reviewedAt) > nowMs) {
    throw new Error('Invalid official calendar schedule');
  }
  const reviewedAt = utc(payload.reviewedAt);
  const coverage = reviewedCoverage(payload.coverage);
  const reconciledCoverage = reviewedCoverage(payload.reconciledCoverage ?? [], reviewedAt);
  const eventIds = new Set();
  const events = payload.events.map(event => {
    const { id, currency, series, date, title, status, timestamp } = event;
    const scope = scheduleScope(event);
    const day = utc(date + 'T00:00:00Z');
    const at = utc(timestamp);
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,95}$/.test(id) || eventIds.has(id)
      || !Object.hasOwn(SERIES, series) || Boolean(event.asset) !== (series === 'asset-release') || typeof title !== 'string'
      || !title.trim() || title.length > 150 || !Number.isFinite(day)
      || !['scheduled', 'tentative', 'cancelled'].includes(status)
      || ((status === 'scheduled' || timestamp != null) && (!Number.isFinite(at) || timestamp.slice(0, 10) !== date))) {
      throw new Error('Invalid official calendar release');
    }
    const sourceUrl = event.asset ? evidenceUrl(event.sourceUrl).href : officialUrl(currency, event.sourceUrl);
    const historical = event.reconciled === true;
    const authority = (historical ? reconciledCoverage : coverage).get(scope);
    if (event.asset && !authority?.authority.some(source => new URL(source).origin === new URL(sourceUrl).origin)) {
      throw new Error('Asset release does not match the reviewed publisher');
    }
    if (historical && (!authority || (Number.isFinite(at)
      ? at < authority.from || at >= authority.to
      : day >= authority.to || day + DAY_MS <= authority.from))) throw new Error('Release outside reviewed historical scope');
    eventIds.add(id);
    return {
      id: 'official:' + id, currency, calendarScopes: [scope], series, date, title: title.trim(), status,
      timestamp: Number.isFinite(at) ? new Date(at).toISOString() : null,
      qualifies: status === 'scheduled' && Boolean(event.asset || OFFICIAL_QUALIFYING_SERIES.has(series) || (historical && event.impact === 'HIGH')),
      sourceUrl, historical,
    };
  });
  return { reviewedAt, events, coverage, reconciledCoverage };
}

function normalizeBiquote(raw) {
  if (!Array.isArray(raw) || raw.length >= 500) throw new Error('Invalid or truncated biquote calendar');
  const ids = new Set();
  return raw.flatMap(row => {
    if (row.type === 'holiday') return [];
    if (typeof row.id !== 'string' || !row.id || ids.has(row.id)
      || !/^[A-Z]{3}$/.test(row.currency) || !['low', 'medium', 'high'].includes(row.importance)
      || typeof row.name !== 'string' || !row.name.trim() || !Number.isFinite(utc(row.time))) {
      throw new Error('Invalid biquote calendar event');
    }
    ids.add(row.id);
    return [{
      id: 'biquote:' + row.id, currency: newsCurrency(row.currency), title: row.name.trim(),
      impact: row.importance.toUpperCase(), date: row.time.slice(0, 10),
      timestamp: row.timeMode === 'exact' ? new Date(utc(row.time)).toISOString() : null,
      source: 'biquote', status: row.timeMode === 'exact' ? 'scheduled' : 'tentative',
    }];
  });
}

function showMyTradesEvents(payload, nowMs) {
  const byId = new Map((payload?.events || []).map(event => ['smt:' + event.id, event]));
  return normalizeShowMyTrades(payload, nowMs).map(event => {
    const raw = byId.get(event.id);
    const tentative = !['official', 'sources_agree'].includes(raw.confidence) || raw.status === 'tentative';
    return {
      ...event, date: event.timestamp.slice(0, 10), source: 'showmytrades',
      status: tentative ? 'tentative' : 'scheduled',
    };
  });
}

function matchesRelease(row, official) {
  const sameDate = row.date === official.date || Math.abs(utc(row.timestamp) - utc(official.timestamp)) <= 12 * HOUR_MS;
  if (!sameDate) return false;
  if (official.series === 'asset-release') {
    return eventCalendarScopes(official).some(scope => eventCalendarScopes(row).includes(scope))
      && row.title.toLowerCase() === official.title.toLowerCase();
  }
  return row.currency === official.currency && eventCalendarScopes(row).includes(currencyScope(official.currency))
    && SERIES[official.series].test(row.title);
}

function disputeIntervals(events, from, to) {
  const times = events.map(disputedDateInterval);
  const missingDate = times.some(time => !time);
  const start = missingDate ? from : Math.max(from, Math.min(...times.map(time => time[0])));
  const end = missingDate ? to : Math.min(to, Math.max(...times.map(time => time[1])));
  if (start >= end) return [];
  const scopes = events.flatMap(event => {
    const known = eventCalendarScopes(event);
    return known.length ? known : [null];
  });
  return [...new Set(scopes)].map(scope => ({ scope, from: start, to: end }));
}

function combineInstantEvents({ freeEvents, officialEvents, previousEvents, from, through, now, priorCancelled = [] }) {
  const byId = new Map();
  const covered = row => {
    const time = utc(row.timestamp);
    const date = utc(row.date + 'T00:00:00Z');
    return Number.isFinite(time) ? time >= from && time < through : date < through && date + DAY_MS > from;
  };
  const candidates = freeEvents.filter(covered);
  const consumed = new Set();
  const cancelled = new Set(priorCancelled);
  const disputes = [];
  const gaps = [];
  const dispute = (id, ...events) => {
    disputes.push(id);
    gaps.push(...disputeIntervals(events, from, through));
  };

  for (const row of officialEvents.filter(covered)) {
    const matching = candidates.filter(event => matchesRelease(event, row));
    if (matching.some(event => consumed.has(event.id))) dispute(row.id, row, ...matching);
    for (const event of matching) consumed.add(event.id);
    if (row.status === 'cancelled') {
      cancelled.add(row.id);
      for (const event of matching) cancelled.add(event.id);
      continue;
    }
    if (row.status !== 'scheduled'
      || matching.some(event => event.impact === 'HIGH' && event.timestamp && utc(event.timestamp) !== utc(row.timestamp))) {
      dispute(row.id, row, ...matching);
    }
    if (cancelled.has(row.id)) dispute(row.id, row);
    const requiresImpactReview = !row.qualifies && !matching.some(event => event.impact === 'HIGH');
    if (requiresImpactReview) dispute(row.id, row);
    byId.set(row.id, {
      ...row, impact: 'HIGH', calendarStatus: requiresImpactReview ? 'impact-review' : row.status,
      provenance: [row.sourceUrl, ...new Set(matching.map(event => event.source))],
    });
  }
  for (const row of candidates) {
    if (consumed.has(row.id) || row.impact !== 'HIGH' || cancelled.has(row.id)) continue;
    if (row.status !== 'scheduled' || !eventCalendarScopes(row).length) dispute(row.id, row);
    byId.set(row.id, { ...row, provenance: [row.source] });
  }
  for (const row of previousEvents || []) {
    const time = utc(row.timestamp);
    if (time < now || time >= through || !Number.isFinite(time) || cancelled.has(row.id)) continue;
    const current = byId.get(row.id);
    if (!current) byId.set(row.id, row);
    if (!current || utc(current.timestamp) !== time) dispute(row.id, ...[row, current].filter(Boolean));
  }
  const events = [...byId.values()].filter(row => !cancelled.has(row.id))
    .map(row => ({
      ...normalizeInstantCalendarEvent({ ...row, all_day: row.status === 'tentative' }),
      provenance: row.provenance, calendarStatus: row.calendarStatus || row.status,
    })).sort((a, b) => (a.timestamp || a.date).localeCompare(b.timestamp || b.date) || a.id.localeCompare(b.id));
  if (events.length >= 500 || events.some(event => !event.id)) throw new Error('Combined calendar has invalid or excessive releases');
  return { events, disputes: [...new Set(disputes)].sort(), gaps, cancelled: [...cancelled].slice(-500) };
}

function createInstantCombinedCalendar({ officialSchedulePath, fetchImpl = globalThis.fetch, readSchedule,
  loadInstruments = async () => ACG_INSTRUMENT_CATALOG,
  timeoutMs = 8000, showMyTradesCalendarUrl = 'https://showmytrades.com/api/public/calendar/v1',
  blsReleaseCalendarUrl = 'https://www.bls.gov/schedule/news_release/bls.ics' } = {}) {
  const get = async (url, accept = 'application/json') => {
    const response = await fetchImpl(url, {
      redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { Accept: accept },
    });
    if (!response.ok) throw new Error('Calendar upstream HTTP ' + response.status);
    const body = await readCalendarBody(response);
    return accept.startsWith('text/') ? body : JSON.parse(body);
  };
  const loadSchedule = readSchedule ?? (async () => {
    if (!officialSchedulePath) throw new Error('Official calendar schedule unavailable');
    const raw = await readFile(officialSchedulePath, 'utf8');
    if (raw.length > 500_000) throw new Error('Official calendar schedule exceeds safe size');
    return JSON.parse(raw);
  });
  return {
    key: 'market-combined-high-impact-v2',
    ttlMs: 20 * 60_000,
    async load({ now, previous }) {
      const from = now - 5 * HOUR_MS;
      const through = now + 7 * DAY_MS;
      const primary = new URL(showMyTradesCalendarUrl);
      primary.searchParams.set('impact', 'high');
      primary.searchParams.set('days', '8');
      const supplemental = new URL('https://biquote.io/api/calendar');
      supplemental.search = new URLSearchParams({
        from: new Date(from).toISOString(), to: new Date(through).toISOString(), importance: 'high', limit: '500',
      });
      const additionalCurrencies = new URL(supplemental);
      additionalCurrencies.searchParams.set('importance', 'low');
      additionalCurrencies.searchParams.set('countries', 'CZ,DK,HU,MX,NO,SE,SG,TR,ZA');
      const [showMy, biquote, biquoteAdditional, bls, norges, reviewed, instruments] = await Promise.allSettled([
        get(primary).then(payload => showMyTradesEvents(payload, now)),
        get(supplemental).then(normalizeBiquote),
        get(additionalCurrencies).then(normalizeBiquote),
        get(blsReleaseCalendarUrl, 'text/calendar').then(ics => parseBlsIcs(ics, {
          fromMs: from, toMs: through, includeCancellations: true,
        })),
        loadNorgesRateDecisions({ getText: url => get(url, 'text/html'), from, through }),
        loadSchedule().then(payload => normalizeOfficialSchedule(payload, now)),
        loadInstruments(),
      ]);
      const sourceStatus = Object.fromEntries([
        ['showmytrades', showMy], ['biquote', biquote], ['biquoteAdditional', biquoteAdditional],
        ['bls', bls], ['norgesBank', norges], ['officialSchedule', reviewed],
      ].map(([source, result]) => [source, result.status === 'fulfilled' ? 'AVAILABLE' : 'UNAVAILABLE']));
      const schedule = reviewed.value;
      const reviewedEvents = new Map((schedule?.events ?? []).filter(row => !row.historical).map(row => [row.id, row]));
      const officialDisputes = [];
      const officialGaps = [];
      for (const live of norges.value ?? []) {
        const recorded = reviewedEvents.get(live.id);
        if (recorded && (live.timestamp !== recorded.timestamp || recorded.status !== 'scheduled')) {
          officialDisputes.push(live.id);
          officialGaps.push(...disputeIntervals([recorded, live], from, through));
        }
        reviewedEvents.set(live.id, { ...live, qualifies: true });
      }
      const officialEvents = [...reviewedEvents.values(), ...(bls.value ?? []).map(row => ({
        ...row, series: Object.keys(SERIES).find(series => SERIES[series].test(row.title)),
        date: row.timestamp.slice(0, 10), status: row.cancelled ? 'cancelled' : 'scheduled', qualifies: true,
        sourceUrl: blsReleaseCalendarUrl,
      }))];
      const biquoteRows = new Map((biquoteAdditional.value ?? []).map(row => [row.id, row]));
      for (const row of biquote.value ?? []) biquoteRows.set(row.id, row);
      const merged = combineInstantEvents({
        freeEvents: [...(showMy.value ?? []), ...biquoteRows.values()], officialEvents,
        previousEvents: previous?.events, priorCancelled: previous?.verification?.cancelled,
        from, through, now,
      });
      if (instruments.status !== 'fulfilled') throw instruments.reason;
      const instrumentScopes = Object.fromEntries(instruments.value
        .map(instrument => [instrument.symbol, instrumentCalendarScopes(instrument)])
        .sort(([left], [right]) => left.localeCompare(right)));
      const scopes = [...new Set(Object.values(instrumentScopes).flat())].sort();
      const reviewedRecently = now - schedule?.reviewedAt <= DAY_MS;
      const coverage = reviewedRecently ? [...schedule.coverage.values()]
        .filter(row => scopeSourcesAvailable(row.scope, sourceStatus) && row.from < through && row.to > from)
        .map(row => ({ ...row, from: Math.max(from, row.from), to: Math.min(through, row.to) })) : [];
      const reconciledCoverage = reviewedRecently ? [...schedule.reconciledCoverage.values()] : [];
      const historicalFrom = Math.min(from, ...reconciledCoverage.map(row => row.from));
      const history = combineInstantEvents({
        freeEvents: [], officialEvents: reviewedRecently ? schedule.events.filter(row => row.historical) : [],
        from: historicalFrom, through: now, now,
      });
      const uncoveredScopes = scopes.filter(scope => !coverage.some(row => row.scope === scope && row.from <= from && row.to >= through));
      const uncoveredCurrencies = uncoveredScopes.filter(scope => scope.startsWith('currency:')).map(scope => scope.slice(9));
      const disputes = [...new Set([...officialDisputes, ...merged.disputes])].sort();
      const ready = coverage.length > 0 || reconciledCoverage.length > 0;
      return {
        events: merged.events, coverageFrom: new Date(from), coverageTo: new Date(through), ready,
        verification: { relevanceVersion: CALENDAR_SCOPE_VERSION, instrumentScopes, coverage,
          gaps: [...officialGaps, ...merged.gaps], sourceStatus, uncoveredScopes, uncoveredCurrencies, disputes, cancelled: merged.cancelled,
          history: { coverage: reconciledCoverage, gaps: history.gaps, events: history.events, reviewedAt: schedule?.reviewedAt ?? null },
          officialEventCount: officialEvents.filter(row => row.timestamp && utc(row.timestamp) >= from && utc(row.timestamp) < through).length,
        },
      };
    },
  };
}

function scopeSourcesAvailable(scope, sourceStatus) {
  if (!SCOPE_FORMAT.test(scope) || sourceStatus.officialSchedule !== 'AVAILABLE') return false;
  if (scope.startsWith('asset:')) return true;
  const currency = scope.slice('currency:'.length);
  return sourceStatus.biquote === 'AVAILABLE'
    && (!SHOW_MY_TRADES_CURRENCIES.includes(currency) || sourceStatus.showmytrades === 'AVAILABLE')
    && (!ADDITIONAL_CURRENCIES.includes(currency) || sourceStatus.biquoteAdditional === 'AVAILABLE')
    && (currency !== 'USD' || sourceStatus.bls === 'AVAILABLE')
    && (currency !== 'NOK' || sourceStatus.norgesBank === 'AVAILABLE');
}

async function readCalendarBody(response) {
  const maxBytes = 4_000_000;
  if (Number(response.headers.get('content-length')) > maxBytes || !response.body) {
    throw new Error('Calendar response is absent or exceeds safe size');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error('Calendar response exceeds safe size');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

module.exports = {
  createInstantCombinedCalendar, combineInstantEvents, normalizeOfficialSchedule, OFFICIAL_CALENDAR_PUBLISHERS,
};
