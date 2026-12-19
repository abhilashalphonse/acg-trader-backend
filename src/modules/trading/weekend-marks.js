'use strict';

const { isInstrumentSessionOpen, indexWeekendClosed, nextWeekendCloseTimeMs, nextSessionOpenTimeMs } = require('../instruments/session-calendar');
const { puPrimeSessionProfile } = require('../instruments/mt5-session-profiles');

// Transient transaction context only. Never persisted in account state or supplied by a client.
const WEEKEND_MARKED = Symbol('weekendMarked');
const fxSchedule = puPrimeSessionProfile('EURUSD', 'EURUSD.s');
const MAX_WEEKEND_MS = 53 * 3600000;
const indexBooks = new Map([
  ['US500', 'SP500.s'], ['US100', 'NAS100.s'], ['US30', 'DJ30.s'], ['US2000', 'US2000.s'],
  ['GER40', 'GER40.s'], ['AUS200', 'SPI200.s'], ['JPN225', 'Nikkei225.s'],
]);

function indexClosingWindow(instrument, time) {
  const { symbol, providerSymbol, executionEnabled } = instrument;
  if (executionEnabled !== true || !indexBooks.has(symbol) || indexBooks.get(symbol) !== providerSymbol) return null;
  // Only a broker tick in the final open minute before the weekly cutoff
  // qualifies. An earlier outage or a later REST receipt cannot move it.
  const start = time - time % 60000 + 60000;
  if (indexWeekendClosed(symbol, time) || !indexWeekendClosed(symbol, start)
    || !isInstrumentSessionOpen(instrument, time) || isInstrumentSessionOpen(instrument, start)) return null;
  // An explicit session or holiday override can shorten, never extend, the
  // weekly closure. GER40 can stay closed for 52h15m in summer.
  const next = nextSessionOpenTimeMs(instrument, start);
  return { start, expires: Math.min(next ?? Infinity, start + MAX_WEEKEND_MS) };
}

function closingWindow(instrument, time) {
  if (!instrument.configured || instrument.status !== 'ACTIVE' || instrument.provider !== 'mt5'
    || new Date(time).getUTCDay() !== 5) return null;
  if (instrument.assetClass === 'INDEX') return indexClosingWindow(instrument, time);
  const gold = instrument.symbol === 'XAUUSD' && instrument.assetClass === 'METAL';
  const forex = instrument.assetClass === 'FOREX' && /^[A-Z]{6}$/.test(instrument.symbol);
  if ((!gold && !forex) || instrument.providerSymbol !== instrument.symbol + '.s'
    || !instrument.tradingSessions?.length) return null;

  // Most PU Prime FX books close at 16:57 New York. DKK, CZK and HUF
  // finish at the full hour. Require both the catalog and broker to be
  // closed, and expire at the earlier reopening, including DST changes.
  const profile = gold ? puPrimeSessionProfile(instrument.symbol, instrument.providerSymbol) : fxSchedule;
  const fullHour = forex && /(?:DKK|CZK|HUF)$/.test(instrument.symbol);
  const broker = fullHour ? { ...profile, tradingSessions: profile.tradingSessions.map(s =>
    s.days.includes(5) ? { ...s, close: '17:00' } : s) } : profile;
  if (!isInstrumentSessionOpen(instrument, time) || !isInstrumentSessionOpen(broker, time)) return null;
  const end = nextWeekendCloseTimeMs(broker, time);
  const catalogEnd = nextWeekendCloseTimeMs(instrument, time);
  if (!end || !catalogEnd || end <= time || end - time > 60000) return null;
  const start = Math.max(end, catalogEnd);
  const expires = Math.min(nextSessionOpenTimeMs(broker, end), nextSessionOpenTimeMs(instrument, catalogEnd));
  if (!(expires > start) || expires - time > 52 * 3600000) return null;
  return { start, expires };
}

class WeekendMarks {
  constructor({ instrumentRegistry, quoteStore }) {
    this.registry = instrumentRegistry;
    this.quotes = quoteStore;
    this.windows = new Map();
  }

  // A read-only valuation reference. Never refresh timestamps, clear isStale,
  // write to the quote store or supply this price to an execution planner.
  get(symbol, nowMs) {
    const q = this.quotes.get(symbol);
    if (q?.isStale !== true || q.symbol !== symbol || !Number.isSafeInteger(q.providerTimestampMs)
      || !Number.isFinite(nowMs) || q.providerTimestampMs > nowMs || nowMs - q.providerTimestampMs > MAX_WEEKEND_MS
      || !['mt5', 'mt5-rest'].includes(q.source) || q.isSyntheticSpread !== false
      || q.pricingModel !== 'MT5_NATIVE' || q.spreadSource !== 'PROVIDER_BOOK'
      || !Number.isFinite(q.bid) || !Number.isFinite(q.ask) || q.bid <= 0 || q.ask < q.bid) return null;
    const instrument = this.registry?.get(symbol);
    if (!instrument || instrument.symbol !== symbol || instrument.providerSymbol !== q.providerSymbol) return null;
    let cached = this.windows.get(symbol);
    if (!cached || cached.instrument !== instrument || cached.time !== q.providerTimestampMs) {
      let window = null;
      try { window = closingWindow(instrument, q.providerTimestampMs); } catch { return null; }
      cached = { instrument, time: q.providerTimestampMs, window };
      this.windows.set(symbol, cached);
    }
    const window = cached.window;
    if (!window || nowMs < window.start || nowMs >= window.expires) return null;
    if (instrument.assetClass === 'INDEX' && !indexWeekendClosed(symbol, nowMs)) return null;
    return q;
  }
}

module.exports = { WeekendMarks, WEEKEND_MARKED };
