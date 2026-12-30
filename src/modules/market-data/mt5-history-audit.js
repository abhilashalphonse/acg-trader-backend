'use strict';

const { Candle } = require('./candle.model');
const { TIMEFRAME_MS, candleBucketOpenTimeMs } = require('./market.constants');
const { candleOverlapsInstrumentSession } = require('../instruments/session-calendar');

const PAGE = Object.freeze({ '1m': 240, '5m': 240, '15m': 192, '30m': 128, '1h': 128, '4h': 60, '1d': 20, '1w': 4 });
const PRICES = ['open', 'high', 'low', 'close'];

function validMt5Bar(bar, timeframe, openTimeMs, now) {
  const closeTimeMs = openTimeMs + TIMEFRAME_MS[timeframe];
  return Object.hasOwn(PAGE, timeframe) && Number.isSafeInteger(openTimeMs) && openTimeMs > 0
    && candleBucketOpenTimeMs(openTimeMs, timeframe) === openTimeMs
    && closeTimeMs <= now && bar?.openTimeMs === openTimeMs
    && (bar.closeTimeMs == null || bar.closeTimeMs === closeTimeMs)
    && !bar.synthetic && bar.complete !== false && bar.snapshotComplete !== false
    && (bar.provider == null || bar.provider === 'mt5')
    && PRICES.every(k => Number.isFinite(bar[k]) && bar[k] > 0)
    && bar.low <= Math.min(bar.open, bar.close) && bar.high >= Math.max(bar.open, bar.close);
}

async function loadStored(symbol, timeframe, beforeMs, limit) {
  return Candle.collection.find({
    symbol, timeframe, provider: 'mt5', complete: true, synthetic: false,
    openTime: { $lt: new Date(beforeMs) },
  }, { projection: { mt5Original: 0 }, maxTimeMS: 3000 }).sort({ openTime: -1 }).limit(limit).toArray();
}

// Walk one indexed page at a time. Each series has its own cursor so a failing
// symbol cannot hold up another. New processes start at the most recent closes.
class Mt5HistoryAudit {
  constructor({ instrumentRegistry, adapter, candleEngine, invalidateHistory, logger,
    load = loadStored, now = Date.now }) {
    Object.assign(this, { instrumentRegistry, adapter, candleEngine, invalidateHistory, logger, load, now });
    this.cursors = new Map();
    this.queue = [];
    this.counters = { pages: 0, checked: 0, corrected: 0, missing: 0, failed: 0, conflicts: 0 };
    this.byTimeframe = {};
  }

  status() { return { ...this.counters, checkedByTimeframe: { ...this.byTimeframe } }; }

  async runNext(running, pending) {
    let series;
    try {
      if (!this.queue.length) {
        const subscriptions = this.instrumentRegistry.providerSubscriptions().filter(s => s.provider === 'mt5');
        this.queue = subscriptions.flatMap(s => Object.keys(PAGE).map(timeframe => ({ ...s, timeframe })));
      }
      series = this.queue.shift();
      if (!series) return;
      const { symbol, providerSymbol, timeframe } = series;
      const step = TIMEFRAME_MS[timeframe];
      const key = [symbol, providerSymbol, timeframe].join(':');
      const cutoff = candleBucketOpenTimeMs(this.now() - 15000, timeframe);
      const before = this.cursors.get(key) ?? cutoff;
      const rows = await this.load(symbol, timeframe, before, PAGE[timeframe]);
      if (!running()) return;
      if (!rows.length) {
        this.cursors.delete(key);
        return;
      }
      const newest = +rows[0].openTime;
      const oldest = +rows.at(-1).openTime;
      const request = {
        provider: 'mt5', providerSymbol, timeframe, beforeMs: newest + step,
        limit: Math.min(PAGE[timeframe] * 2, Math.ceil((newest - oldest) / step) + 2),
      };
      const fetchPage = async () => {
        const byTime = new Map();
        for (const bar of await this.adapter.fetchHistorical(request)) {
          if (byTime.has(bar.openTimeMs)) throw new Error('Duplicate MT5 bar');
          byTime.set(bar.openTimeMs, bar);
        }
        return byTime;
      };
      const byTime = await fetchPage();
      let confirmation;
      let next = null;
      let changes = 0;
      const instrument = this.instrumentRegistry.get(symbol);
      for (const row of rows) {
        if (!running() || instrument?.provider !== 'mt5'
          || this.instrumentRegistry.providerSymbol(symbol) !== providerSymbol) return;
        const open = +row.openTime;
        next = open;
        if (open >= cutoff || +row.closeTime !== open + step || row.provider !== 'mt5'
          || row.symbol !== symbol || row.timeframe !== timeframe || !row.complete || row.synthetic
          || (row.expiresAt && +row.expiresAt <= this.now()) || pending.has(symbol + ':' + timeframe + ':' + open)) continue;
        const bar = byTime.get(open);
        if (!validMt5Bar(bar, timeframe, open, this.now())) {
          this.counters.missing++;
          continue;
        }
        this.counters.checked++;
        this.byTimeframe[timeframe] = (this.byTimeframe[timeframe] || 0) + 1;
        const count = Number.isSafeInteger(bar.brokerTickVolume) && bar.brokerTickVolume > 0
          ? bar.brokerTickVolume : row.tickCount;
        const volume = Number(bar.providerVolume) > 0 ? bar.providerVolume : row.providerVolume;
        if (PRICES.every(k => Number(row[k]) === bar[k])
          && row.tickCount === count && Number(row.providerVolume) === Number(volume)) continue;
        if (instrument.tradingSessions?.length && !candleOverlapsInstrumentSession(
          { ...instrument, status: 'ACTIVE' }, open, open + step)) continue;
        // A cold terminal can return a partial page. Confirm any proposed
        // historical change with another read before writing to storage.
        confirmation ??= await fetchPage();
        if (!running() || this.instrumentRegistry.get(symbol)?.provider !== 'mt5'
          || this.instrumentRegistry.providerSymbol(symbol) !== providerSymbol) return;
        const confirmed = confirmation.get(open);
        if (!validMt5Bar(confirmed, timeframe, open, this.now())
          || ![...PRICES, 'brokerTickVolume', 'providerVolume'].every(k => bar[k] === confirmed[k])) {
          this.counters.conflicts++;
          continue;
        }
        const result = await this.candleEngine.reconcileCompletedCandle(symbol, timeframe, {
          ...bar, closeTimeMs: open + step, provider: 'mt5', tickCount: count, providerVolume: volume,
          volumeMode: Number(volume) > 0 ? 'provider' : 'tick',
        }, { reason: 'mt5-history-audit', stored: row });
        if (result) {
          this.counters.corrected++;
          this.invalidateHistory(symbol, timeframe);
        } else this.counters.conflicts++;
        // Bound time on the shared lane even after a long outage.
        if (++changes >= 12) break;
      }
      this.counters.pages++;
      if (next === oldest && rows.length < PAGE[timeframe]) this.cursors.delete(key);
      else if (next != null) this.cursors.set(key, next);
    } catch (err) {
      this.counters.failed++;
      this.logger?.warn?.({ err, symbol: series?.symbol, timeframe: series?.timeframe }, 'MT5 candle audit page failed');
    }
  }
}

module.exports = { Mt5HistoryAudit, validMt5Bar, MT5_PAGE_SIZES: PAGE };
