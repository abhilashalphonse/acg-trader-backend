'use strict';

const mongoose = require('mongoose');
const { NewsCalendarPublication } = require('./news-calendar-snapshot.model');
const { NEWS_WINDOW_MS } = require('./instant-news-evidence');
const { ACG_INSTRUMENT_CATALOG } = require('../instruments/instrument-catalog');
const { isOilInventoryEvent, normalizeCalendarEvent } = require('./trading-permission-policy.service');

const INSTANT_RELEVANCE_VERSION = 'ACG_FX_NEWS_RELEVANCE_V2';
const instruments = new Map(ACG_INSTRUMENT_CATALOG.map(spec => [spec.symbol, spec]));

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

function createInstantPublicationCoverage({ feedKey, relevanceVersion, model = NewsCalendarPublication }) {
  return async ({ deal, evaluatedAt }) => {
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
  normalizeInstantCalendarEvent, INSTANT_RELEVANCE_VERSION,
};
