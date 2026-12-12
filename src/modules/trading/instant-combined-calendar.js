'use strict';

const { readFile } = require('node:fs/promises');
const { normalizeShowMyTrades, parseBlsIcs } = require('./free-calendar-sources');
const { normalizeInstantCalendarEvent, launchCurrencies } = require('./instant-news-publication');
const { loadNorgesRateDecisions } = require('./official-norges-calendar');
const { isOilInventoryEvent } = require('./trading-permission-policy.service');

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const OFFICIAL_CALENDAR_PUBLISHERS = Object.freeze({
  AUD: ['rba.gov.au', 'abs.gov.au'], CAD: ['bankofcanada.ca', 'statcan.gc.ca'],
  CHF: ['snb.ch', 'bfs.admin.ch'], CNY: ['pbc.gov.cn', 'stats.gov.cn', 'chinamoney.com.cn'],
  CZK: ['cnb.cz', 'csu.gov.cz', 'czso.cz'], DKK: ['nationalbanken.dk', 'dst.dk'],
  EUR: ['ecb.europa.eu', 'ec.europa.eu'], GBP: ['bankofengland.co.uk', 'ons.gov.uk'],
  HUF: ['mnb.hu', 'ksh.hu'], JPY: ['boj.or.jp', 'stat.go.jp', 'esri.cao.go.jp'],
  MXN: ['banxico.org.mx', 'inegi.org.mx'], NOK: ['norges-bank.no', 'ssb.no'],
  NZD: ['rbnz.govt.nz', 'stats.govt.nz'], SEK: ['riksbank.se', 'scb.se'],
  SGD: ['mas.gov.sg', 'singstat.gov.sg', 'mti.gov.sg'], TRY: ['tcmb.gov.tr', 'tuik.gov.tr'],
  USD: ['federalreserve.gov', 'bls.gov', 'bea.gov'], ZAR: ['resbank.co.za', 'statssa.gov.za'],
});
const SERIES = Object.freeze({
  'rate-decision': /interest rate decision|policy rate decision|bank rate decision|monetary policy statement|rate announcement|cash rate decision/i,
  'consumer-prices': /consumer price index|inflation rate|\bcpi\b/i,
  'producer-prices': /producer price index|\bppi\b/i,
  employment: /employment situation|non.?farm|\bnfp\b|\bpayrolls\b|labour force survey/i,
  gdp: /gross domestic product|\bgdp\b/i,
});
const EXACT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const OFFICIAL_QUALIFYING_SERIES = new Set(['rate-decision', 'consumer-prices']);
const CURRENCY = code => code === 'CNH' ? 'CNY' : code;

function utc(value) {
  const ms = typeof value === 'string' && EXACT_TIME.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN;
}

function officialUrl(currency, value, role) {
  const url = new URL(value);
  const publishers = OFFICIAL_CALENDAR_PUBLISHERS[currency];
  const hosts = role === 'bank' ? publishers?.slice(0, 1) : role === 'statistics' ? publishers?.slice(1) : publishers;
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts?.some(
    host => url.hostname === host || url.hostname.endsWith('.' + host),
  )) throw new Error('Unrecognized official calendar publisher');
  return url.href;
}

function normalizeOfficialSchedule(payload, nowMs) {
  if (!payload || payload.version !== 1 || !Array.isArray(payload.events) || payload.events.length >= 500
    || !Array.isArray(payload.coverage) || payload.coverage.length > launchCurrencies.length
    || !Number.isFinite(utc(payload.reviewedAt)) || utc(payload.reviewedAt) > nowMs) {
    throw new Error('Invalid official calendar schedule');
  }
  const eventIds = new Set();
  const events = payload.events.map(event => {
    const { id, currency, series, date, title, status, timestamp } = event;
    const day = utc(date + 'T00:00:00Z');
    const at = utc(timestamp);
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,95}$/.test(id) || eventIds.has(id)
      || !launchCurrencies.includes(currency) || !Object.hasOwn(SERIES, series) || typeof title !== 'string'
      || !title.trim() || title.length > 150 || !Number.isFinite(day)
      || !['scheduled', 'tentative', 'cancelled'].includes(status)
      || ((status === 'scheduled' || timestamp != null) && (!Number.isFinite(at) || timestamp.slice(0, 10) !== date))) {
      throw new Error('Invalid official calendar release');
    }
    eventIds.add(id);
    return {
      id: 'official:' + id, currency, series, date, title: title.trim(), status,
      timestamp: Number.isFinite(at) ? new Date(at).toISOString() : null,
      qualifies: status === 'scheduled' && OFFICIAL_QUALIFYING_SERIES.has(series),
      sourceUrl: officialUrl(currency, event.sourceUrl),
    };
  });
  const coverage = new Map();
  for (const row of payload.coverage) {
    const from = utc(row.from);
    const through = utc(row.through);
    if (!launchCurrencies.includes(row.currency) || coverage.has(row.currency) || !Number.isFinite(from)
      || !Number.isFinite(through) || through <= from) throw new Error('Invalid official calendar coverage');
    coverage.set(row.currency, {
      from, through, bank: officialUrl(row.currency, row.bank, 'bank'),
      statistics: officialUrl(row.currency, row.statistics, 'statistics'),
    });
  }
  return { reviewedAt: utc(payload.reviewedAt), events, coverage };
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
      id: 'biquote:' + row.id, currency: CURRENCY(row.currency), title: row.name.trim(),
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
  return row.currency === official.currency && SERIES[official.series].test(row.title)
    && (row.date === official.date || Math.abs(utc(row.timestamp) - utc(official.timestamp)) <= 12 * HOUR_MS);
}

function combineInstantEvents({ freeEvents, officialEvents, previousEvents, from, through, now, priorCancelled = [] }) {
  const byId = new Map();
  const covered = row => {
    const time = utc(row.timestamp);
    const date = utc(row.date + 'T00:00:00Z');
    return Number.isFinite(time) ? time >= from && time < through : date < through && date + DAY_MS > from;
  };
  const candidates = freeEvents.filter(row => launchCurrencies.includes(row.currency) && !isOilInventoryEvent(row) && covered(row));
  const consumed = new Set();
  const cancelled = new Set(priorCancelled);
  const disputes = [];

  for (const row of officialEvents.filter(covered)) {
    const matching = candidates.filter(event => matchesRelease(event, row));
    if (matching.some(event => consumed.has(event.id))) disputes.push(row.id);
    for (const event of matching) consumed.add(event.id);
    if (row.status === 'cancelled') {
      cancelled.add(row.id);
      for (const event of matching) cancelled.add(event.id);
      continue;
    }
    if (row.status !== 'scheduled'
      || matching.some(event => event.impact === 'HIGH' && event.timestamp && utc(event.timestamp) !== utc(row.timestamp))) disputes.push(row.id);
    if (cancelled.has(row.id)) disputes.push(row.id);
    const requiresImpactReview = !row.qualifies && !matching.some(event => event.impact === 'HIGH');
    if (requiresImpactReview) disputes.push(row.id);
    byId.set(row.id, {
      ...row, impact: 'HIGH', calendarStatus: requiresImpactReview ? 'impact-review' : row.status,
      provenance: [row.sourceUrl, ...new Set(matching.map(event => event.source))],
    });
  }
  for (const row of candidates) {
    if (consumed.has(row.id) || row.impact !== 'HIGH' || cancelled.has(row.id)) continue;
    if (row.status !== 'scheduled') disputes.push(row.id);
    byId.set(row.id, { ...row, provenance: [row.source] });
  }
  for (const row of previousEvents || []) {
    const time = utc(row.timestamp);
    if (time < now || time >= through || !Number.isFinite(time) || cancelled.has(row.id)) continue;
    const current = byId.get(row.id);
    if (!current) byId.set(row.id, row);
    if (!current || utc(current.timestamp) !== time) disputes.push(row.id);
  }
  const events = [...byId.values()].filter(row => !cancelled.has(row.id))
    .map(row => ({
      ...normalizeInstantCalendarEvent({ ...row, all_day: row.status === 'tentative' }),
      provenance: row.provenance, calendarStatus: row.calendarStatus || row.status,
    })).sort((a, b) => (a.timestamp || a.date).localeCompare(b.timestamp || b.date) || a.id.localeCompare(b.id));
  if (events.length >= 500 || events.some(event => !event.id)) throw new Error('Combined calendar has invalid or excessive releases');
  return { events, disputes: [...new Set(disputes)].sort(), cancelled: [...cancelled].slice(-500) };
}

function createInstantCombinedCalendar({ officialSchedulePath, fetchImpl = globalThis.fetch, readSchedule,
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
    key: 'instant-combined-high-impact-v1',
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
      const [showMy, biquote, biquoteAdditional, bls, norges, reviewed] = await Promise.allSettled([
        get(primary).then(payload => showMyTradesEvents(payload, now)),
        get(supplemental).then(normalizeBiquote),
        get(additionalCurrencies).then(normalizeBiquote),
        get(blsReleaseCalendarUrl, 'text/calendar').then(ics => parseBlsIcs(ics, {
          fromMs: from, toMs: through, includeCancellations: true,
        })),
        loadNorgesRateDecisions({ getText: url => get(url, 'text/html'), from, through }),
        loadSchedule().then(payload => normalizeOfficialSchedule(payload, now)),
      ]);
      const sourceStatus = Object.fromEntries([
        ['showmytrades', showMy], ['biquote', biquote], ['biquoteAdditional', biquoteAdditional],
        ['bls', bls], ['norgesBank', norges], ['officialSchedule', reviewed],
      ].map(([source, result]) => [source, result.status === 'fulfilled' ? 'AVAILABLE' : 'UNAVAILABLE']));
      const schedule = reviewed.value;
      const reviewedEvents = new Map((schedule?.events ?? []).map(row => [row.id, row]));
      const officialDisputes = [];
      for (const live of norges.value ?? []) {
        const recorded = reviewedEvents.get(live.id);
        if (recorded && (live.timestamp !== recorded.timestamp || recorded.status !== 'scheduled')) {
          officialDisputes.push(live.id);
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
      const uncoveredCurrencies = launchCurrencies.filter(currency => {
        const coverage = schedule?.coverage.get(currency);
        return !coverage || coverage.from > from || coverage.through < through;
      });
      const disputes = [...new Set([...officialDisputes, ...merged.disputes])].sort();
      const ready = Object.values(sourceStatus).every(status => status === 'AVAILABLE')
        && now - schedule.reviewedAt <= DAY_MS && uncoveredCurrencies.length === 0 && disputes.length === 0;
      return {
        events: merged.events, coverageFrom: new Date(from), coverageTo: new Date(through), ready,
        verification: { sourceStatus, uncoveredCurrencies, disputes, cancelled: merged.cancelled,
          officialEventCount: officialEvents.filter(row => row.timestamp && utc(row.timestamp) >= from && utc(row.timestamp) < through).length,
        },
      };
    },
  };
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
