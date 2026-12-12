'use strict';

const mongoose = require('mongoose');
const {
  NewsCalendarPublication, NewsCalendarSnapshot, NewsCalendarState, verifiedCalendarSnapshot,
} = require('./news-calendar-snapshot.model');
const { NEWS_WINDOW_MS } = require('./instant-news-evidence');
const { ACG_INSTRUMENT_CATALOG } = require('../instruments/instrument-catalog');
const { normalizeCalendarEvent } = require('./trading-permission-policy.service');
const {
  CALENDAR_SCOPE_VERSION, DAY_MS, newsCurrency, eventCalendarScopes, instrumentCalendarScopes,
  scopedCalendarIntervals,
} = require('./calendar-evidence-scope');
const { AppError } = require('../../shared/errors/app-error');

const INSTANT_RELEVANCE_VERSION = CALENDAR_SCOPE_VERSION;
const catalogScopes = Object.fromEntries(ACG_INSTRUMENT_CATALOG.map(spec => [spec.symbol, instrumentCalendarScopes(spec)]));

function normalizeInstantCalendarEvent(raw) {
  const event = normalizeCalendarEvent(raw);
  if (!event) return null;
  return { ...event, instantFxCurrency: newsCurrency(raw.currency) || event.currency, calendarScopes: eventCalendarScopes(raw) };
}

function resolveStagingEventRelevance({ symbol, event, relevanceVersion, instrumentScopes = catalogScopes }) {
  if (relevanceVersion !== INSTANT_RELEVANCE_VERSION || !instrumentScopes[symbol]?.length) return null;
  const scopes = eventCalendarScopes(event);
  return scopes.length ? instrumentScopes[symbol].some(scope => scopes.includes(scope)) : null;
}

function createInstantDashboardCalendar({ feedKey, validated, requireScoped = false, now = Date.now,
  stateModel = NewsCalendarState, snapshotModel = NewsCalendarSnapshot, publicationModel = NewsCalendarPublication }) {
  return async ({ from, to }) => {
    const fromMs = calendarDay(from);
    const toMs = calendarDay(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs || toMs - fromMs > 8 * DAY_MS) {
      throw new AppError('Invalid economic calendar date range', { statusCode: 400, code: 'INVALID_CALENDAR_RANGE' });
    }
    const result = { currencyOptions: [], events: [], dataStatus: 'UNAVAILABLE' };
    if (!validated) return { ...result, dataStatus: 'PENDING_VALIDATION' };
    const state = await stateModel.findById(feedKey).lean();
    if (!state?.activeVersion) return result;
    const [snapshot, publication] = await Promise.all([
      snapshotModel.findById(state.activeVersion).lean(),
      publicationModel.findOne({ _id: state.activeVersion, feedKey }).lean(),
    ]);
    if (!publication || !verifiedCalendarSnapshot(snapshot)) return result;
    const verification = snapshot.verification?.relevanceVersion === CALENDAR_SCOPE_VERSION ? snapshot.verification : null;
    if (requireScoped && !verification) return { ...result, dataStatus: 'PENDING_VALIDATION' };
    if (publication.dataStatus === 'PENDING_VALIDATION') return { ...result, dataStatus: 'PENDING_VALIDATION' };
    if (verification && !verification.coverage.length) return result;
    const checkedAt = now();
    const publishedAt = publication.publishedAt.getTime();
    const freshnessEnd = publication.freshUntil.getTime();
    if (publication.dataStatus !== 'FRESH' || !Number.isFinite(checkedAt) || checkedAt < publishedAt
      || checkedAt >= freshnessEnd || snapshot.fetchedAt.getTime() > publishedAt
      || publishedAt < snapshot.coverageFrom.getTime() || freshnessEnd > snapshot.coverageTo.getTime()) return result;

    const requestedEnd = toMs + DAY_MS;
    const coverageFrom = snapshot.coverageFrom.getTime();
    const coverageTo = snapshot.coverageTo.getTime();
    const intervalStart = Math.max(fromMs, coverageFrom);
    const intervalEnd = Math.min(requestedEnd, coverageTo);
    const instrumentScopes = verification?.instrumentScopes ?? catalogScopes;
    const scopes = [...new Set(Object.values(instrumentScopes).flat())];
    const currencyOptions = scopes.filter(scope => scope.startsWith('currency:')).map(scope => scope.slice(9)).sort();
    let unresolvedEvents = Boolean(verification?.gaps.some(gap => gap.from < intervalEnd && gap.to > intervalStart));
    const events = snapshot.events.flatMap(event => {
      const time = Date.parse(event.timestamp);
      if (event.impact !== 'HIGH' || intervalStart >= intervalEnd) return [];
      if (Number.isFinite(time) && (time < intervalStart || time >= intervalEnd)) return [];
      const currency = newsCurrency(event.instantFxCurrency || event.currency);
      if (event.allDay || !Number.isFinite(time)) {
        const eventDate = calendarDay(event.date);
        if (!Number.isFinite(eventDate) || (eventDate < intervalEnd && eventDate + DAY_MS > intervalStart)) unresolvedEvents = true;
        return [];
      }
      const affectedScopes = eventCalendarScopes(event);
      if (!affectedScopes.length) unresolvedEvents = true;
      const symbols = Object.keys(instrumentScopes).filter(symbol => resolveStagingEventRelevance({
        symbol, event, instrumentScopes, relevanceVersion: INSTANT_RELEVANCE_VERSION,
      }) === true && (!verification || scopedCalendarIntervals({ verification, symbol, from: time, to: time + 1 }).length));
      return symbols.length ? [{
        id: event.id, title: event.title, timestamp: event.timestamp, impact: event.impact,
        currency: currency || null, country: event.country, symbols,
      }] : [];
    }).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    return {
      ...result, currencyOptions, dataStatus: 'LIVE', events, snapshotVersion: snapshot._id, fetchedAt: snapshot.fetchedAt,
      freshUntil: publication.freshUntil, provider: snapshot.provider, unresolvedEvents,
      coverageFrom: snapshot.coverageFrom, coverageTo: snapshot.coverageTo,
      partialCoverage: fromMs < coverageFrom || requestedEnd > coverageTo
        || Boolean(verification && Object.keys(instrumentScopes).some(symbol => {
          const intervals = scopedCalendarIntervals({ verification, symbol, from: intervalStart, to: intervalEnd });
          return intervals.reduce((covered, [start, end]) => covered + end - start, 0) < intervalEnd - intervalStart;
        })),
    };
  };
}

function calendarDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return NaN;
  const value = new Date(`${day}T00:00:00.000Z`);
  const time = value.getTime();
  return Number.isFinite(time) && value.toISOString().startsWith(day) ? time : NaN;
}

// Only intervals supported by a committed publication can become evidence.
// In particular, a long source coverage window cannot fill a stale-feed gap.
function publicationReferences({ publications, symbol, from, until }) {
  return publications.flatMap((publication, index) => {
    const published = publication.publishedAt.getTime();
    const next = publications[index + 1]?.publishedAt.getTime() ?? until;
    const start = Math.max(from, published);
    const end = Math.min(until, next, publication.freshUntil.getTime());
    if (start >= end) return [];
    return [{
      symbol,
      snapshotVersion: publication._id,
      observedAt: publication.publishedAt,
      coverageFrom: new Date(start),
      coverageTo: new Date(end),
      dataStatus: publication.dataStatus,
    }];
  });
}

function createInstantPublicationCoverage({ feedKey, relevanceVersion, validated = true, requireScoped = false, model = NewsCalendarPublication }) {
  return async ({ deal, evaluatedAt }) => {
    if (!validated) return { relevanceVersion, references: [] };
    const from = deal.openedAt.getTime() - NEWS_WINDOW_MS;
    const until = Math.min(evaluatedAt.getTime(), deal.closedAt.getTime() + NEWS_WINDOW_MS + 1);
    if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until) return { relevanceVersion, references: [] };

    const preceding = await model.findOne({
      feedKey, publishedAt: mongoose.trusted({ $lt: new Date(from) }),
    }).sort({ publishedAt: -1, generation: -1 }).lean();
    const subsequent = await model.find({
      feedKey, publishedAt: mongoose.trusted({ $gte: new Date(from), $lt: new Date(until) }),
    }).sort({ publishedAt: 1, generation: 1 }).lean();
    const historical = requireScoped ? await model.findOne({
      feedKey, publishedAt: mongoose.trusted({ $lte: evaluatedAt }), freshUntil: mongoose.trusted({ $gt: evaluatedAt }),
    }).sort({ publishedAt: -1, generation: -1 }).lean() : null;
    return {
      relevanceVersion,
      requireScoped,
      historical,
      references: publicationReferences({
        publications: preceding ? [preceding, ...subsequent] : subsequent,
        symbol: deal.symbol, from, until,
      }),
    };
  };
}

module.exports = {
  createInstantPublicationCoverage, publicationReferences, resolveStagingEventRelevance,
  normalizeInstantCalendarEvent, createInstantDashboardCalendar, INSTANT_RELEVANCE_VERSION,
};
