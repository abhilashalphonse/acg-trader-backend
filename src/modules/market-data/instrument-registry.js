'use strict';

const { resolveReferenceMapping } = require('./bybit-reference-mappings');
const { Instrument } = require('../instruments/instrument.model');
const { normalizeSymbol, defaultTwelveDataSymbol, decimalToNumber, mapValue } = require('./market.utils');

function freezeSessions(value) {
  return Object.freeze((Array.isArray(value) ? value : []).map(session => Object.freeze({
    days: Object.freeze((Array.isArray(session?.days) ? session.days : []).map(Number).filter(Number.isInteger)),
    open: String(session?.open || ''),
    close: String(session?.close || ''),
  })));
}

function freezeHolidays(value) {
  return Object.freeze((Array.isArray(value) ? value : []).map(String));
}

// Persisted date-specific holiday schedules must reach every runtime consumer:
// chart history, live candle creation, session/quote status and order gates.
// The catalog and Mongo document already contain these; dropping them here
// silently replaced early-close windows with ordinary weekly trading hours.
function freezeSessionOverrides(value) {
  return Object.freeze((Array.isArray(value) ? value : []).filter(item =>
    /^\d{4}-\d{2}-\d{2}$/.test(String(item?.date || ''))
  ).map(item => Object.freeze({
    date: String(item.date),
    closed: Boolean(item.closed),
    sessions: freezeSessions(item.sessions),
  })));
}

class InstrumentRegistry {
  constructor({ symbols, defaultMaxQuoteAgeMs, logger, bybitEnabled = false, bybitReferenceSymbols = [] }) {
    this.symbols = symbols.map(normalizeSymbol);
    this.defaultMaxQuoteAgeMs = defaultMaxQuoteAgeMs;
    this.logger = logger;
    this.bybitEnabled = bybitEnabled;
    this.bybitReferenceSymbols = new Set(bybitReferenceSymbols);
    this.items = new Map();
  }

  async load() {
    const documents = await Promise.all(
      this.symbols.map(symbol => Instrument.findOne({ symbol }).lean())
    ).then(items => items.filter(Boolean));

    this.items.clear();

    for (const symbol of this.symbols) {
      const doc = documents.find(item => normalizeSymbol(item.symbol) === symbol);
      this.items.set(symbol, this.#normalize(doc, symbol));
    }

    const configured = documents.length;
    if (configured < this.symbols.length) {
      const missing = this.symbols.filter(symbol => !documents.some(item => normalizeSymbol(item.symbol) === symbol));
      this.logger.warn({ missing }, 'Some market symbols have no Instrument document; chart feed will use safe provider mappings only and no synthetic spread');
    }

    return this.snapshot();
  }

  #normalize(doc, symbol) {
    if (!doc) {
      return Object.freeze({
        symbol,
        configured: false,
        provider: 'twelve-data',
        providerSymbol: defaultTwelveDataSymbol(symbol),
        tickSize: null,
        assetClass: null,
        name: symbol,
        quoteCurrency: null,
        tradingSessions: Object.freeze([]),
        tradingHolidays: Object.freeze([]),
        sessionOverrides: Object.freeze([]),
        scheduleVersion: 1,
        timezone: 'UTC',
        softQuoteAgeMs: Math.max(1000, Math.round(this.defaultMaxQuoteAgeMs * 0.4)),
        maxQuoteAgeMs: this.defaultMaxQuoteAgeMs,
        spread: Object.freeze({
          mode: 'MARKET',
          fixedPoints: null,
          markupPoints: 0,
          normalPoints: null,
          minimumPoints: null,
          maximumPoints: null,
          rolloverMultiplier: 1,
          rolloverStartUtcMinute: null,
          rolloverEndUtcMinute: null,
          volumeBands: Object.freeze([]),
        }),
        status: 'ACTIVE',
        chartEnabled: true,
        executionEnabled: false,
      });
    }

    const accelpixSymbol = mapValue(doc.providerMappings, 'accelpix');
    const twelveDataSymbol = mapValue(doc.providerMappings, 'twelveData')
      || mapValue(doc.providerMappings, 'twelve-data');
    const bybitSymbol = mapValue(doc.providerMappings, 'bybit');
    const bybitAllowed = this.bybitEnabled && doc.executionEnabled === false && doc.assetClass === 'CRYPTO'
      && doc.quoteCurrency === 'USDT' && bybitSymbol === symbol && ['BTCUSDT','ETHUSDT','SOLUSDT','XRPUSDT'].includes(symbol);
    const reference = this.bybitEnabled ? resolveReferenceMapping(symbol,doc.assetClass,this.bybitReferenceSymbols) : null;
    const provider = reference ? 'bybit-' + reference.category : bybitAllowed ? 'bybit' : accelpixSymbol ? 'accelpix' : 'twelve-data';
    const providerSymbol = reference?.providerSymbol || (bybitAllowed ? bybitSymbol : null) || accelpixSymbol
      || twelveDataSymbol
      || defaultTwelveDataSymbol(symbol);

    return Object.freeze({
      symbol,
      configured: true,
      provider,
      providerSymbol,
      tickSize: decimalToNumber(doc.tickSize),
      assetClass: doc.assetClass || null,
      name: doc.name || symbol,
      quoteCurrency: doc.quoteCurrency || null,
      tradingSessions: freezeSessions(doc.tradingSessions),
      tradingHolidays: freezeHolidays(doc.tradingHolidays),
      sessionOverrides: freezeSessionOverrides(doc.sessionOverrides),
      scheduleVersion: Number.isInteger(Number(doc.scheduleVersion)) ? Number(doc.scheduleVersion) : 1,
      timezone: String(doc.timezone || 'UTC'),
      softQuoteAgeMs: Math.min(
        Number(doc.maxQuoteAgeMs) || this.defaultMaxQuoteAgeMs,
        Number(doc.softQuoteAgeMs) || Math.max(1000, Math.round((Number(doc.maxQuoteAgeMs) || this.defaultMaxQuoteAgeMs) * 0.4)),
      ),
      maxQuoteAgeMs: Number(doc.maxQuoteAgeMs) || this.defaultMaxQuoteAgeMs,
      spread: Object.freeze({
        mode: doc.spread?.mode || 'MARKET',
        fixedPoints: decimalToNumber(doc.spread?.fixedPoints),
        markupPoints: decimalToNumber(doc.spread?.markupPoints, 0) || 0,
        normalPoints: decimalToNumber(doc.spread?.normalPoints),
        minimumPoints: decimalToNumber(doc.spread?.minimumPoints),
        maximumPoints: decimalToNumber(doc.spread?.maximumPoints),
        rolloverMultiplier: decimalToNumber(doc.spread?.rolloverMultiplier, 1) || 1,
        rolloverStartUtcMinute: doc.spread?.rolloverStartUtcMinute ?? null,
        rolloverEndUtcMinute: doc.spread?.rolloverEndUtcMinute ?? null,
        volumeBands: Object.freeze((doc.spread?.volumeBands || []).map(item => Object.freeze({
          upTo: decimalToNumber(item?.upTo),
          extraPoints: decimalToNumber(item?.extraPoints, 0) || 0,
        }))),
      }),
      status: doc.status || 'ACTIVE',
      chartEnabled: doc.chartEnabled !== false,
      executionEnabled: doc.executionEnabled === true,
    });
  }

  get(symbol) {
    return this.items.get(normalizeSymbol(symbol)) || null;
  }

  provider(symbol) {
    return this.get(symbol)?.provider || 'twelve-data';
  }

  providerSymbol(symbol) {
    return this.get(symbol)?.providerSymbol || defaultTwelveDataSymbol(symbol);
  }

  providerSubscriptions() {
    return this.symbols.map(symbol => {
      const instrument = this.get(symbol);
      return {
        symbol,
        provider: instrument?.provider || 'twelve-data',
        providerSymbol: instrument?.providerSymbol || defaultTwelveDataSymbol(symbol),
        assetClass: instrument?.assetClass || null,
        name: instrument?.name || symbol,
        quoteCurrency: instrument?.quoteCurrency || null,
      };
    });
  }

  snapshot() {
    return this.symbols.map(symbol => this.get(symbol));
  }
}

module.exports = { InstrumentRegistry };
