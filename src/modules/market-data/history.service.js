'use strict';

const mongoose = require('mongoose');
const { Candle } = require('./candle.model');
const {
  TIMEFRAME_MS,
  CANONICAL_UTC_HISTORY_SOURCE,
  TICK_VOLUME_FALLBACK_TIMEFRAMES,
} = require('./market.constants');
const { normalizeSymbol, serializeCandle, clampInteger } = require('./market.utils');
const { AppError } = require('../../shared/errors/app-error');
const { ProviderHistoryCache } = require('./history-cache');
const { candleOverlapsInstrumentSession } = require('../instruments/session-calendar');
const { scheduleHash } = require('../instruments/schedule-identity');

function historyCalendarInstrument(instrumentRegistry, symbol) {
  const instrument = instrumentRegistry?.get?.(symbol) || null;
  if (!instrument || !Array.isArray(instrument.tradingSessions) || !instrument.tradingSessions.length) return null;
  // Historical validity is based on the configured calendar, not whether the
  // instrument happens to be operationally halted/disabled right now.
  return { ...instrument, status: 'ACTIVE' };
}

function providerFetchLimitForSession(instrument, timeframe, fetchLimit, provider) {
  const stepMs = TIMEFRAME_MS[timeframe];
  if (provider !== 'twelve-data' || !instrument || !Number.isFinite(stepMs) || stepMs <= 0) return fetchLimit;

  // Twelve Data may return quiet/flat rows through a closed weekend. Request
  // enough raw bars to bridge a normal weekend/holiday closure, then discard
  // closed-session rows before handing history to the chart.
  const closureBufferMs = 72 * 60 * 60 * 1000;
  const extraBars = Math.ceil(closureBufferMs / stepMs) + 4;
  return Math.min(5000, Math.max(fetchLimit, fetchLimit + extraBars));
}

function filterBarsToTradingSession(bars, instrument, timeframe) {
  if (!instrument) return Array.isArray(bars) ? bars : [];
  const stepMs = TIMEFRAME_MS[timeframe];
  if (!Number.isFinite(stepMs) || stepMs <= 0) return Array.isArray(bars) ? bars : [];
  const commodity = ['METAL','ENERGY','OTHER'].includes(String(instrument.assetClass || '').toUpperCase());
  return (Array.isArray(bars) ? bars : []).filter(bar => {
    // Legacy synthetic OHLC rows from before the commodity repair are never
    // valid observations, including for instruments with unverified sessions.
    if (commodity && (bar?.synthetic === true || bar?.source === 'SYNTHETIC')) return false;
    const openTimeMs = Number(bar?.openTimeMs ?? new Date(bar?.openTime).getTime());
    if (!Number.isFinite(openTimeMs)) return false;
    return candleOverlapsInstrumentSession(instrument, openTimeMs, openTimeMs + stepMs);
  });
}

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function trailingPositiveRun(bars, selector) {
  let count = 0;
  for (let index = bars.length - 1; index >= 0; index -= 1) {
    if (positiveNumber(selector(bars[index])) == null) break;
    count += 1;
  }
  return count;
}

function trailingMissingRun(bars, selector) {
  let count = 0;
  for (let index = bars.length - 1; index >= 0; index -= 1) {
    if (positiveNumber(selector(bars[index])) != null) break;
    count += 1;
  }
  return count;
}

function brokerTicks(bar) {
  return Number.isSafeInteger(bar?.brokerTickVolume) && bar.brokerTickVolume > 0
    ? bar.brokerTickVolume : null;
}

function chooseVolumeMode(bars, timeframe = null) {
  const observations = (Array.isArray(bars) ? bars : []).filter(bar => bar && !bar.synthetic);
  const usable = observations.filter(bar => bar.complete !== false);
  // A socket subscription hydrates only the last two candles. Preserve
  // exchange units when every MT5 bar has both volume fields.
  if (observations.length && observations.every(bar => bar.provider === 'mt5'
    && brokerTicks(bar) != null && positiveNumber(bar.providerVolume) != null)) return 'provider';
  if (!usable.length) return observations.some(bar => bar.provider === 'mt5' && brokerTicks(bar) != null)
    ? 'tick' : 'unavailable';

  const providerPositive = usable.filter(bar => positiveNumber(bar.providerVolume) != null).length;
  const tickPositive = usable.filter(bar => positiveNumber(bar.tickCount) != null).length;
  const providerCoverage = providerPositive / usable.length;

  // Overall coverage alone is not enough: some provider feeds can return
  // healthy historical volume followed by a long zero/null tail while prices
  // continue normally. Prefer recent continuity so the chart never compares
  // stale historical provider bars with a live volume spike.
  const recent = usable.slice(-24);
  const recentProviderPositive = recent.filter(bar => positiveNumber(bar.providerVolume) != null).length;
  const recentProviderCoverage = recentProviderPositive / recent.length;
  const recentProviderGap = trailingMissingRun(recent, bar => bar.providerVolume);
  const providerHealthy = providerPositive >= 2
    && providerCoverage >= 0.5
    && recentProviderPositive >= Math.min(2, recent.length)
    && recentProviderCoverage >= 0.65
    && recentProviderGap <= 2;

  if (providerHealthy) return 'provider';

  // MT5 history includes the broker's complete bucket count. Unlike local
  // tickCount it spans server restarts and is safe on longer intervals.
  if (usable.some(bar => bar.provider === 'mt5' && brokerTicks(bar) != null)) return 'tick';

  if (timeframe && !TICK_VOLUME_FALLBACK_TIMEFRAMES.includes(timeframe)) return 'unavailable';

  // Tick volume is only trustworthy when it is recent too. Persisted tick
  // history can contain an old healthy block followed by a long server/feed
  // gap; selecting tick mode from any historical positive value produces the
  // same misleading "old bars + one live spike" pattern as broken provider
  // volume. Allow tick mode after a small, contiguous recent run so it can
  // recover quickly after a restart without waiting for the entire window.
  const recentTickWindow = usable.slice(-8);
  const recentTickPositive = recentTickWindow.filter(bar => positiveNumber(bar.tickCount) != null).length;
  const trailingTickRun = trailingPositiveRun(recentTickWindow, bar => bar.tickCount);
  const minimumRecoveryRun = Math.min(3, recentTickWindow.length);
  const tickHealthy = tickPositive >= minimumRecoveryRun
    && recentTickPositive >= minimumRecoveryRun
    && trailingTickRun >= minimumRecoveryRun;

  if (tickHealthy) return 'tick';
  return 'unavailable';
}

function applyVolumeMode(bars, mode) {
  return bars.map(bar => {
    if (mode === 'tick' && bar.provider === 'mt5' && !bar.synthetic) {
      const count = brokerTicks(bar);
      if (count != null) {
        const candle = serializeCandle({ ...bar, tickCount: count, volumeMode: 'tick' });
        if (Number.isSafeInteger(bar.brokerTicksThroughMs) && bar.brokerTicksThroughMs >= bar.openTimeMs
          && bar.brokerTicksThroughMs < bar.closeTimeMs) {
          // Private to hydration. Leave the client candle schema unchanged.
          Object.defineProperty(candle, 'brokerTicksThroughMs', { value: bar.brokerTicksThroughMs });
        }
        return candle;
      }
      if (!TICK_VOLUME_FALLBACK_TIMEFRAMES.includes(bar.timeframe) || !(bar.tickCount > 0)) {
        return serializeCandle({ ...bar, volumeMode: 'unavailable' });
      }
    }
    return serializeCandle({ ...bar, volumeMode: mode });
  });
}

class MarketHistoryService {
  constructor({
    adapter,
    instrumentRegistry,
    persistTimeframes: _persistTimeframes = [],
    historyCache = new ProviderHistoryCache(),
    logger,
  }) {
    this.adapter = adapter;
    this.instrumentRegistry = instrumentRegistry;
    this.historyCache = historyCache;
    this.logger = logger;
  }

  async getCandles(options) {
    const page = await this.getCandlePage(options);
    return page.candles;
  }

  async getCandlePage({ symbol, timeframe, limit = 160, beforeMs = null }) {
    const canonical = normalizeSymbol(symbol);
    const safeLimit = clampInteger(limit, 1, 1000, 160);
    const fetchLimit = Math.min(1000, safeLimit + 1);
    const cursor = Number.isFinite(Number(beforeMs)) && Number(beforeMs) > 0
      ? Math.trunc(Number(beforeMs))
      : null;
    const calendarInstrument = historyCalendarInstrument(this.instrumentRegistry, canonical);
    const rows = await this.#loadLocal(canonical, timeframe, fetchLimit, cursor);
    let filteredLocalRows = filterBarsToTradingSession(
      rows.map(row => ({ ...row, openTimeMs: new Date(row.openTime).getTime() })),
      calendarInstrument,
      timeframe,
    );
    const localByOpenTime = new Map(filteredLocalRows.map(row => [Number(row.openTimeMs), row]));

    const provider = this.instrumentRegistry.provider?.(canonical) || 'twelve-data';
    const providerFetchLimit = providerFetchLimitForSession(calendarInstrument, timeframe, fetchLimit, provider);
    if (this.adapter.supportsHistory(timeframe, provider)) {
      try {
        const providerSymbol = this.instrumentRegistry.providerSymbol(canonical);
        const cursorKey = cursor == null ? 'latest' : String(cursor);
        const providerBars = await this.historyCache.getOrLoad({
          key: `${provider}:${providerSymbol}:${timeframe}:${cursorKey}:calendar=${calendarInstrument ? scheduleHash(calendarInstrument) : 'none'}`,
          timeframe,
          limit: fetchLimit,
          load: async () => {
            const snapshotAtMs = Date.now();
            const bars = await this.adapter.fetchHistorical({
              provider,
              providerSymbol,
              timeframe,
              limit: providerFetchLimit,
              beforeMs: cursor,
            });
            const stepMs = TIMEFRAME_MS[timeframe];
            const sessionBars = filterBarsToTradingSession(bars, calendarInstrument, timeframe);
            return sessionBars.map(bar => ({
              ...bar,
              snapshotComplete: Number.isFinite(stepMs)
                ? Number(bar.openTimeMs) + stepMs <= snapshotAtMs
                : Boolean(bar.complete),
              snapshotAtMs,
            }));
          },
        });
        if (providerBars.length) {
          // A partially populated Accelpix historical response must not hide
          // already persisted, completed NSE live bars from the same series.
          // Provider OHLC remains authoritative on overlaps; only genuine
          // missing open-time buckets are supplied from our local store.
          let combinedBars = providerBars;
          if (provider === 'accelpix' && cursor == null && filteredLocalRows.length) {
            const byTime = new Map(providerBars.map(bar => [Number(bar.openTimeMs), bar]));
            for (const local of filteredLocalRows) {
              const openTimeMs = Number(local.openTimeMs);
              if (byTime.has(openTimeMs) || local.provider !== 'accelpix'
                || local.complete !== true || local.synthetic === true) continue;
              const values = [local.open, local.high, local.low, local.close].map(Number);
              if (!values.every(value => Number.isFinite(value) && value > 0)
                || values[1] < Math.max(values[0], values[3])
                || values[2] > Math.min(values[0], values[3])) continue;
              byTime.set(openTimeMs, {
                openTimeMs,
                open: values[0], high: values[1],
                low: values[2], close: values[3],
                providerVolume: local.providerVolume == null ? null : Number(local.providerVolume),
                snapshotComplete: true,
              });
            }
            combinedBars = [...byTime.values()].sort((left, right) => left.openTimeMs - right.openTimeMs);
          }
          const hasMore = combinedBars.length > safeLimit
            || (safeLimit === 1000 && combinedBars.length === safeLimit);
          const selected = combinedBars.slice(-safeLimit);
          const candles = this.#serializeProviderBars(
            canonical,
            timeframe,
            selected,
            safeLimit,
            localByOpenTime,
            provider,
          );
          return {
            candles,
            hasMore,
            nextBefore: candles.length ? Number(candles[0].openTimeMs) : null,
          };
        }
      } catch (error) {
        this.logger.warn({ err: error, symbol: canonical, timeframe, beforeMs: cursor }, 'Historical provider reconciliation failed');

        // Identity mismatches are not ordinary provider outages. Falling back
        // to locally persisted bars can resurrect candles that were previously
        // written from a different instrument sharing the same bare provider
        // ticker (for example NDX resolving to Nordex instead of Nasdaq 100).
        // Fail closed until the intended instrument identity is available.
        if (error?.code === 'TWELVE_DATA_SYMBOL_IDENTITY_MISMATCH') {
          throw new AppError('Market history is unavailable for this instrument', {
            statusCode: 502,
            code: 'MARKET_HISTORY_IDENTITY_UNAVAILABLE',
          });
        }

        if (!rows.length) {
          throw new AppError('Market history is temporarily unavailable', {
            statusCode: 502,
            code: 'MARKET_HISTORY_UNAVAILABLE',
          });
        }
      }
    }

    // Only expand Mongo history on a genuine provider fallback when the
    // initial page was exhausted by closed-session bars. Avoid an expensive
    // 72-hour scan on every ordinary live history request.
    if (calendarInstrument && rows.length >= fetchLimit && filteredLocalRows.length < safeLimit) {
      const expandedLimit = providerFetchLimitForSession(calendarInstrument,timeframe,fetchLimit,'twelve-data');
      if (expandedLimit > fetchLimit) {
        const deeperRows = await this.#loadLocal(canonical,timeframe,expandedLimit,cursor);
        filteredLocalRows = filterBarsToTradingSession(
          deeperRows.map(row=>({...row,openTimeMs:new Date(row.openTime).getTime()})),
          calendarInstrument,timeframe,
        );
      }
    }
    const orderedLocal = filteredLocalRows.reverse();
    const hasMore = orderedLocal.length > safeLimit;
    const localBars = orderedLocal.slice(-safeLimit);
    const candles = applyVolumeMode(localBars, chooseVolumeMode(localBars, timeframe));
    return {
      candles,
      hasMore,
      nextBefore: candles.length ? Number(candles[0].openTimeMs) : null,
    };
  }

  #serializeProviderBars(symbol, timeframe, bars, limit, localByOpenTime, provider = 'twelve-data') {
    const stepMs = TIMEFRAME_MS[timeframe];
    const now = Date.now();
    const merged = bars.slice(-limit).map(bar => {
      const local = localByOpenTime.get(Number(bar.openTimeMs));
      const snapshotComplete = typeof bar.snapshotComplete === 'boolean'
        ? bar.snapshotComplete
        : bar.openTimeMs + stepMs <= now;
      const localComplete = local?.complete === true;

      // A provider cache entry may have been captured while its bar was still
      // active. Do not later relabel that stale partial snapshot as complete
      // merely because wall-clock time advanced. If the live engine already
      // finalized the bucket locally, merge that authoritative completed state
      // instead; otherwise leave the cached provider snapshot incomplete until
      // the provider cache refreshes.
      if (!snapshotComplete && localComplete) {
        const localOpen = Number(local.open);
        const localHigh = Number(local.high);
        const localLow = Number(local.low);
        const localClose = Number(local.close);
        const providerOpen = Number(bar.open);
        const providerHigh = Number(bar.high);
        const providerLow = Number(bar.low);
        const providerClose = Number(bar.close);
        const highs = [providerHigh, providerOpen, providerClose, localHigh, localOpen, localClose].filter(Number.isFinite);
        const lows = [providerLow, providerOpen, providerClose, localLow, localOpen, localClose].filter(Number.isFinite);

        return {
          symbol,
          timeframe,
          openTimeMs: bar.openTimeMs,
          closeTimeMs: bar.openTimeMs + stepMs,
          open: Number.isFinite(providerOpen) ? providerOpen : localOpen,
          high: highs.length ? Math.max(...highs) : localHigh,
          low: lows.length ? Math.min(...lows) : localLow,
          close: Number.isFinite(localClose) ? localClose : providerClose,
          tickCount: Number(local?.tickCount || 0),
          providerVolume: local?.providerVolume ?? bar.providerVolume,
          complete: true,
          synthetic: false,
          source: 'LIVE_RECONCILED',
          provider: local?.provider || provider,
          stateVersion: Number.isFinite(Number(local?.stateVersion)) ? Number(local.stateVersion) : null,
        };
      }

      return {
        symbol,
        timeframe,
        openTimeMs: bar.openTimeMs,
        closeTimeMs: bar.openTimeMs + stepMs,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        tickCount: Number(local?.tickCount || 0),
        providerVolume: bar.providerVolume,
        brokerTickVolume: provider === 'mt5' ? brokerTicks(bar) : null,
        brokerTicksThroughMs: bar.brokerTicksThroughMs,
        complete: snapshotComplete,
        synthetic: false,
        source: bar.canonicalUtc ? 'CANONICAL_BACKFILL' : 'BACKFILL',
        provider,
      };
    });
    return applyVolumeMode(merged, chooseVolumeMode(merged, timeframe));
  }

  cacheStats() {
    return this.historyCache.stats();
  }

  clearCache() {
    this.historyCache.clear();
  }

  invalidateSeries(symbol, timeframe) {
    const provider = this.instrumentRegistry.provider?.(symbol) || 'twelve-data';
    const providerSymbol = this.instrumentRegistry.providerSymbol(symbol);
    this.historyCache.invalidatePrefix(`${provider}:${providerSymbol}:${timeframe}:`);
  }

  async #loadLocal(symbol, timeframe, limit, beforeMs = null) {
    const filter = { symbol, timeframe, synthetic: mongoose.trusted({ $ne: true }) };
    // Never use historical records from the previous feed as MT5 fallback or
    // merge them into a partially captured MT5 provider bar.
    if (this.instrumentRegistry.provider?.(symbol) === 'mt5') filter.provider = 'mt5';
    if (CANONICAL_UTC_HISTORY_SOURCE[timeframe]) {
      filter.source = mongoose.trusted({ $in: ['LIVE', 'CANONICAL_BACKFILL', 'HYDRATED', 'CORRECTION'] });
    }
    if (Number.isFinite(Number(beforeMs)) && Number(beforeMs) > 0) {
      filter.openTime = mongoose.trusted({ $lt: new Date(Number(beforeMs)) });
    }
    return Candle.find(filter).sort({ openTime: -1 }).limit(limit).lean();
  }

}

module.exports = { MarketHistoryService, chooseVolumeMode, filterBarsToTradingSession };
