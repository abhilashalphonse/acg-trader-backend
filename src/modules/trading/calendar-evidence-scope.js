'use strict';

const { normalizeSymbol } = require('../market-data/market.utils');
const { symbolAffectedByEvent } = require('./trading-permission-policy.service');

const CALENDAR_SCOPE_VERSION = 'ACG_MARKET_NEWS_RELEVANCE_V3';
const DAY_MS = 86_400_000;
const OIL_SYMBOLS = ['USOIL', 'UKOIL', 'WTIUSD', 'XBRUSD'];
const SCOPE_FORMAT = /^(?:currency:[A-Z]{3}|asset:[A-Z0-9]{1,24})$/;

function newsCurrency(value) {
  const code = String(value || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return null;
  return code === 'CNH' ? 'CNY' : code;
}

function assetScope(symbol) { return 'asset:' + normalizeSymbol(symbol); }
function currencyScope(code) { return 'currency:' + code; }

function instrumentCalendarScopes(instrument) {
  const symbol = normalizeSymbol(instrument?.symbol);
  if (!symbol) return [];
  if (instrument.assetClass === 'FOREX') {
    const currencies = [newsCurrency(instrument.baseCurrency), newsCurrency(instrument.quoteCurrency)];
    return currencies.every(Boolean) ? [...new Set(currencies.map(currencyScope))].sort() : [];
  }
  const scopes = [assetScope(symbol)];
  if (symbolAffectedByEvent(symbol, instrument, { currency: 'USD' })) scopes.push(currencyScope('USD'));
  return scopes;
}

function eventCalendarScopes(event) {
  if (Array.isArray(event.calendarScopes)) return event.calendarScopes.filter(scope => SCOPE_FORMAT.test(scope));
  if (/\b(?:oil|crude|petroleum)\b.*\b(?:inventor(?:y|ies)|stocks)\b|\bweekly petroleum status report\b/i.test(event.title || '')) {
    return OIL_SYMBOLS.map(assetScope);
  }
  const currency = newsCurrency(event.instantFxCurrency || event.currency);
  return currency ? [currencyScope(currency)] : [];
}

function disputedDateInterval(event) {
  const time = Date.parse(event.timestamp);
  if (Number.isFinite(time)) return [time, time + 1];
  const date = Date.parse(event.date + 'T00:00:00.000Z');
  return Number.isFinite(date) ? [date, date + DAY_MS] : null;
}

// Projects one immutable publication onto the scopes needed by a single deal.
// A gap occupies release time rather than changing the freshness of the whole publication.
function scopedCalendarIntervals({ verification, symbol, from, to }) {
  if (verification?.relevanceVersion !== CALENDAR_SCOPE_VERSION || !(from < to)) return [];
  const scopes = verification.instrumentScopes[symbol];
  if (!Array.isArray(scopes) || scopes.length === 0) return [];
  const coverage = verification.coverage.filter(row => scopes.includes(row.scope));
  const required = scopes.map(scope => coverage.filter(row => row.scope === scope));
  if (required.some(rows => rows.length === 0)) return [];
  const gaps = verification.gaps.filter(row => row.scope === null || scopes.includes(row.scope));
  const boundaries = [from, to, ...[...coverage, ...gaps].flatMap(row => [row.from, row.to])]
    .filter(time => time >= from && time <= to);
  const cuts = [...new Set(boundaries)].sort((a, b) => a - b);
  return cuts.slice(0, -1).flatMap((start, index) => {
    const end = cuts[index + 1];
    return required.every(rows => rows.some(row => row.from <= start && row.to >= end))
      && !gaps.some(row => row.from < end && row.to > start) ? [[start, end]] : [];
  });
}

module.exports = {
  CALENDAR_SCOPE_VERSION, SCOPE_FORMAT, DAY_MS, newsCurrency, assetScope, currencyScope,
  instrumentCalendarScopes, eventCalendarScopes, disputedDateInterval, scopedCalendarIntervals,
};
