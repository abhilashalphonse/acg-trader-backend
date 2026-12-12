'use strict';

const mongoose = require('mongoose');
const {
  NewsCalendarPublication, NewsCalendarSnapshot, NewsCalendarState, verifiedCalendarSnapshot,
} = require('./news-calendar-snapshot.model');
const { NEWS_WINDOW_MS } = require('./instant-news-evidence');
const { ACG_INSTRUMENT_CATALOG } = require('../instruments/instrument-catalog');
const { isOilInventoryEvent, normalizeCalendarEvent } = require('./trading-permission-policy.service');
const { INSTANT_FX_SYMBOLS } = require('./instant-execution-policy');
const { AppError } = require('../../shared/errors/app-error');

const INSTANT_RELEVANCE_VERSION = 'ACG_FX_NEWS_RELEVANCE_V2';
const DAY_MS = 86_400_000;
const instruments = new Map(ACG_INSTRUMENT_CATALOG.map(spec => [spec.symbol, spec]));
const launchCurrencies = Object.freeze([...new Set(INSTANT_FX_SYMBOLS.flatMap(symbol => {
  const { baseCurrency, quoteCurrency } = instruments.get(symbol);
  return [newsCurrency(baseCurrency), newsCurrency(quoteCurrency)];
}))].sort());

function newsCurrency(value) {
  const code = String(value || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return null;
  return code === 'CNH' ? 'CNY' : code;
}

function normalizeInstantCalendarEvent(raw) {
  const event = normalizeCalendarEvent(raw);
  if (!event) return null;
  return { ...event, instantFxCurrency: newsCurrency(raw.currency) || event.currency };
}

function resolveStagingEventRelevance({ symbol, event, relevanceVersion }) {
  const instrument = instruments.get(symbol);
  if (relevanceVersion !== INSTANT_RELEVANCE_VERSION || instrument?.assetClass !== 'FOREX') return null;
  const currency = newsCurrency(event?.instantFxCurrency || event?.currency);
  if (!currency) return null;
  if (isOilInventoryEvent(event)) return false;
  return newsCurrency(instrument.baseCurrency) === currency || newsCurrency(instrument.quoteCurrency) === currency;
}

function createInstantDashboardCalendar({ feedKey, validated, now = Date.now,
  stateModel = NewsCalendarState, snapshotModel = NewsCalendarSnapshot, publicationModel = NewsCalendarPublication }) {
  return async ({ from, to }) => {
    const fromMs = calendarDay(from);
    const toMs = calendarDay(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs || toMs - fromMs > 8 * DAY_MS) {
      throw new AppError('Invalid economic calendar date range', { statusCode: 400, code: 'INVALID_CALENDAR_RANGE' });
    }
    const result = { currencyOptions: launchCurrencies, events: [], dataStatus: 'UNAVAILABLE' };
    if (!validated) return { ...result, dataStatus: 'PENDING_VALIDATION' };
    const state = await stateModel.findById(feedKey).lean();
    if (!state?.activeVersion) return result;
    const [snapshot, publication] = await Promise.all([
      snapshotModel.findById(state.activeVersion).lean(),
      publicationModel.findOne({ _id: state.activeVersion, feedKey }).lean(),
    ]);
    if (!publication || !verifiedCalendarSnapshot(snapshot)) return result;
    if (publication.dataStatus === 'PENDING_VALIDATION') return { ...result, dataStatus: 'PENDING_VALIDATION' };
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
    let unresolvedEvents = false;
    const events = snapshot.events.flatMap(event => {
      const time = Date.parse(event.timestamp);
      if (event.impact !== 'HIGH' || intervalStart >= intervalEnd) return [];
      if (Number.isFinite(time) && (time < intervalStart || time >= intervalEnd)) return [];
      const currency = newsCurrency(event.instantFxCurrency || event.currency);
      if (!currency || event.allDay || !Number.isFinite(time)) {
        unresolvedEvents = true;
        return [];
      }
      const symbols = INSTANT_FX_SYMBOLS.filter(symbol => resolveStagingEventRelevance({
        symbol, event, relevanceVersion: INSTANT_RELEVANCE_VERSION,
      }) === true);
      return symbols.length ? [{
        id: event.id, title: event.title, timestamp: event.timestamp, impact: event.impact,
        currency, country: event.country, symbols,
      }] : [];
    }).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    return {
      ...result, dataStatus: 'LIVE', events, snapshotVersion: snapshot._id, fetchedAt: snapshot.fetchedAt,
      freshUntil: publication.freshUntil, provider: snapshot.provider, unresolvedEvents,
      coverageFrom: snapshot.coverageFrom, coverageTo: snapshot.coverageTo,
      partialCoverage: fromMs < coverageFrom || requestedEnd > coverageTo,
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

function createInstantPublicationCoverage({ feedKey, relevanceVersion, validated = true, model = NewsCalendarPublication }) {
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
    return {
      relevanceVersion,
      references: publicationReferences({
        publications: preceding ? [preceding, ...subsequent] : subsequent,
        symbol: deal.symbol, from, until,
      }),
    };
  };
}

module.exports = {
  createInstantPublicationCoverage, publicationReferences, resolveStagingEventRelevance,
  normalizeInstantCalendarEvent, createInstantDashboardCalendar, launchCurrencies, INSTANT_RELEVANCE_VERSION,
};
