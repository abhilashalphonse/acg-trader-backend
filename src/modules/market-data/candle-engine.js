'use strict';

const PROCESS_EPOCH = Date.now();

const { Candle } = require('./candle.model');
const {
  TIMEFRAME_MS,
  candleBucketOpenTimeMs,
  TICK_VOLUME_FALLBACK_TIMEFRAMES,
} = require('./market.constants');
const { normalizeSymbol, resolveCandleVolume, serializeCandle } = require('./market.utils');
const { candleExpiresAt } = require('./candle-retention');
const { isInstrumentSessionOpen, sessionAlignedBucketOpenTimeMs } = require('../instruments/session-calendar');

// Synthetic continuity is intentionally limited to short intraday charts.
// H1/H4/D1/W1 must represent real provider/tick OHLC only.
const DEFAULT_SYNTHETIC_TIMEFRAMES = Object.freeze(['1s', '5s', '15s', '30s', '1m', '5m', '15m', '30m']);
// Allow the last MT5 poll to arrive before wall-clock finalization. A tick
// in the next bucket still rolls the bar immediately, using broker time.
const MT5_POLL_GRACE_MS = 1000;

async function persistCandleToMongo(candle, stored = null) {
  const openTime = new Date(candle.openTimeMs);
  if (candle.provider === 'mt5' && candle.source === 'CORRECTION') {
    // Atomically preserve the first pre-image. A correction cannot insert a
    // missing candle, revive an expired one or replace another provider's data.
    const filter = {
      symbol: candle.symbol, timeframe: candle.timeframe, openTime,
      closeTime: new Date(candle.closeTimeMs), provider: 'mt5', complete: true, synthetic: false,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    };
    if (stored) Object.assign(filter, { _id: stored._id, updatedAt: stored.updatedAt });
    const decimal = value => Candle.base.Types.Decimal128.fromString(String(value));
    const result = await Candle.collection.updateOne(filter, [{ $set: {
      mt5Original: { $ifNull: ['$mt5Original', {
        open: '$open', high: '$high', low: '$low', close: '$close', tickCount: '$tickCount',
        providerVolume: '$providerVolume', source: '$source', updatedAt: '$updatedAt',
      }] },
      open: decimal(candle.open), high: decimal(candle.high),
      low: decimal(candle.low), close: decimal(candle.close),
      tickCount: candle.tickCount,
      providerVolume: candle.providerVolume == null ? '$providerVolume' : decimal(candle.providerVolume),
      source: 'CORRECTION', updatedAt: '$$NOW',
    } }], { upsert: false });
    return result.matchedCount === 1;
  }
  await Candle.updateOne(
    { symbol: candle.symbol, timeframe: candle.timeframe, openTime },
    {
      $set: {
        closeTime: new Date(candle.closeTimeMs),
        open: String(candle.open),
        high: String(candle.high),
        low: String(candle.low),
        close: String(candle.close),
        tickCount: candle.tickCount,
        providerVolume: candle.providerVolume == null ? null : String(candle.providerVolume),
        complete: true,
        synthetic: candle.synthetic,
        source: candle.source,
        provider: candle.provider || null,
        expiresAt: candleExpiresAt(candle.timeframe, candle.openTimeMs),
      },
      $setOnInsert: { symbol: candle.symbol, timeframe: candle.timeframe, openTime },
    },
    { upsert: true },
  );
}

class CandleEngine {
  constructor({
    eventBus,
    timeframes,
    persistTimeframes,
    flushIntervalMs,
    maxSyntheticGapBars,
    logger,
    instrumentRegistry = null,
    syntheticTimeframes = DEFAULT_SYNTHETIC_TIMEFRAMES,
    persistCandle = persistCandleToMongo,
    stateEpoch = PROCESS_EPOCH,
  }) {
    this.eventBus = eventBus;
    this.stateEpoch = stateEpoch;
    this.timeframes = timeframes;
    this.persistTimeframes = new Set(persistTimeframes);
    this.flushIntervalMs = flushIntervalMs;
    this.maxSyntheticGapBars = maxSyntheticGapBars;
    this.logger = logger;
    this.instrumentRegistry = instrumentRegistry;
    this.syntheticTimeframes = new Set(syntheticTimeframes || []);
    this.persistCandle = persistCandle;
    this.states = new Map();
    this.pendingWrites = new Set();
    this.flushTimer = null;
    this.symbolFeedLive = new Map();
    this.continuityBroken = new Set();
    this.hydrationEpoch = 0;
    this.hydrationOrdinal = 0;
  }

  start() {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => this.flushExpired(Date.now(), MT5_POLL_GRACE_MS), this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  async stop() {
    clearInterval(this.flushTimer);
    this.flushTimer = null;
    for (const state of this.states.values()) {
      if (state.hydration) this.#abortHydrationState(state, { replay: true });
    }
    this.flushExpired(Date.now());
    await Promise.allSettled([...this.pendingWrites]);
  }

  setSymbolLive(symbol, live) {
    const canonical = normalizeSymbol(symbol);
    const previous = this.symbolFeedLive.get(canonical) === true;
    this.symbolFeedLive.set(canonical, live === true);
    if (previous && live !== true) this.continuityBroken.add(canonical);
  }

  processTick(tick) {
    if (!tick || !Number.isFinite(tick.timeMs)) return;
    const chartPrice = [tick.price, tick.referencePrice, tick.mid, tick.bid]
      .filter(value => value !== null && value !== undefined && value !== '')
      .map(Number)
      .find(value => Number.isFinite(value) && value > 0);
    if (!Number.isFinite(chartPrice)) return;

    const symbol = normalizeSymbol(tick.symbol);
    const instrument = this.instrumentRegistry?.get?.(symbol) || null;

    // Defense in depth: even if a provider or gateway leaks a price message
    // outside the configured market session, it must never mutate OHLC state.
    // Mark continuity broken so the first tick after reopen cannot backfill the
    // closed interval with carry-forward candles.
    if (instrument) {
      try {
        if (!isInstrumentSessionOpen(instrument, tick.timeMs)) {
          this.setSymbolLive(symbol, false);
          return;
        }
      } catch (error) {
        this.setSymbolLive(symbol, false);
        this.logger?.warn?.({ err: error, symbol, timeMs: tick.timeMs }, 'Rejected tick because market-session validation failed');
        return;
      }
    }

    const continuityBroken = this.continuityBroken.has(symbol);
    this.symbolFeedLive.set(symbol, true);

    for (const timeframe of this.timeframes) {
      this.#processTickForTimeframe(tick, chartPrice, symbol, timeframe, { continuityBroken });
    }

    this.continuityBroken.delete(symbol);
  }

  #processTickForTimeframe(tick, chartPrice, symbol, timeframe, {
    bypassHydration = false,
    continuityBroken = false,
    suppressProviderVolumeForBucket = null,
    emit = true,
  } = {}) {
    const stepMs = TIMEFRAME_MS[timeframe];
    if (!stepMs) return;

    const instrument = this.instrumentRegistry?.get?.(symbol) || null;
    const useSessionAnchor = instrument?.provider === 'accelpix'
      && !['1d', '1w'].includes(timeframe);
    const bucket = useSessionAnchor
      ? sessionAlignedBucketOpenTimeMs(instrument, tick.timeMs, stepMs)
      : candleBucketOpenTimeMs(tick.timeMs, timeframe);
    if (!Number.isFinite(bucket)) return;

    const state = this.#state(symbol, timeframe);
    if (state.hydration && !bypassHydration) {
      state.hydration.buffered.push({
        bucket,
        tick: { ...tick },
        chartPrice,
        symbol,
        timeframe,
        continuityBroken,
      });
      return;
    }

    // Completed bars are immutable on the live path. A late tick for an
    // already-finalized bucket must never create a new one-tick fragment.
    if (state.lastClosedOpenTimeMs != null && bucket <= state.lastClosedOpenTimeMs) return;
    if (state.current && bucket < state.current.openTimeMs) return;

    const eventSequence = this.#eventSequence(state, tick);
    const suppressProviderVolume = suppressProviderVolumeForBucket != null
      && Number(suppressProviderVolumeForBucket) === bucket;
    const providerVolumeDelta = this.#providerVolumeDelta(
      state,
      tick.dayVolume,
      tick.timeMs,
      eventSequence,
      suppressProviderVolume,
    );

    if (state.current && bucket === state.current.openTimeMs) {
      const candle = state.current;
      if (candle.synthetic && candle.tickCount === 0) {
        candle.open = chartPrice;
        candle.high = chartPrice;
        candle.low = chartPrice;
        candle.close = chartPrice;
        candle.tickCount = 1;
        candle.providerVolume = providerVolumeDelta;
        candle.synthetic = false;
        candle.source = 'LIVE';
        candle.provider = tick.source || null;
        candle.firstEventTimeMs = tick.timeMs;
        candle.firstEventSequence = eventSequence;
        candle.lastEventTimeMs = tick.timeMs;
        candle.lastEventSequence = eventSequence;
      } else {
        candle.high = Math.max(candle.high, chartPrice);
        candle.low = Math.min(candle.low, chartPrice);

        if (!candle.providerOpenOwned && this.#isEarlierEvent(
          tick.timeMs,
          eventSequence,
          candle.firstEventTimeMs,
          candle.firstEventSequence,
        )) {
          candle.open = chartPrice;
          candle.firstEventTimeMs = tick.timeMs;
          candle.firstEventSequence = eventSequence;
        }
        if (this.#isLaterEvent(
          tick.timeMs,
          eventSequence,
          candle.lastEventTimeMs,
          candle.lastEventSequence,
        )) {
          candle.close = chartPrice;
          candle.lastEventTimeMs = tick.timeMs;
          candle.lastEventSequence = eventSequence;
        }

        // MT5 history may already include some buffered events.
        // Price ordering is independent of the volume watermark.
        if (candle.brokerTicksThroughMs == null || tick.timeMs > candle.brokerTicksThroughMs) {
          candle.tickCount += 1;
        }
        if (providerVolumeDelta != null) {
          candle.providerVolume = Number(candle.providerVolume || 0) + providerVolumeDelta;
        }
        candle.provider = tick.source || candle.provider;
      }
      if (emit) this.#emitUpdate(candle);
      return;
    }

    if (state.current && bucket > state.current.openTimeMs) {
      this.#closeCurrent(state);
    }

    if (!continuityBroken) this.#fillShortGap(state, symbol, timeframe, stepMs, bucket);
    state.current = this.#fromTick(
      symbol,
      timeframe,
      stepMs,
      bucket,
      tick,
      chartPrice,
      providerVolumeDelta,
      eventSequence,
    );
    state.current.volumeMode = state.volumeMode;
    state.historyHydratedOpenTimeMs = null;
    if (emit) this.#emitUpdate(state.current);
  }

  flushExpired(nowMs, mt5GraceMs = 0) {
    for (const state of this.states.values()) {
      // Never finalize a bucket while its provider snapshot is in flight.
      // Ticks for this timeframe are buffered and must be replayed before the
      // bar can cross the completion boundary.
      if (state.hydration) continue;
      const stepMs = TIMEFRAME_MS[state.timeframe];
      if (!stepMs) continue;

      let safety = 0;
      while (state.current && nowMs >= state.current.closeTimeMs && safety <= this.maxSyntheticGapBars + 1) {
        if (state.current.provider === 'mt5' && nowMs < state.current.closeTimeMs + mt5GraceMs) break;
        this.#closeCurrent(state);
        safety += 1;

        const nextOpenTimeMs = state.lastClosedOpenTimeMs + stepMs;
        if (nextOpenTimeMs > nowMs) break;
        if (!this.#canCreateLiveSynthetic(state.symbol, state, nextOpenTimeMs)) break;

        state.current = this.#syntheticCurrent(state.symbol, state.timeframe, stepMs, nextOpenTimeMs, state.lastClose);
        this.#emitUpdate(state.current);
      }
    }
  }

  getCurrent(symbol, timeframe) {
    const state = this.states.get(this.#key(normalizeSymbol(symbol), timeframe));
    return state?.current ? serializeCandle(state.current) : null;
  }

  getLastClosed(symbol, timeframe) {
    const state = this.states.get(this.#key(normalizeSymbol(symbol), timeframe));
    return state?.lastClosedCandle ? serializeCandle(state.lastClosedCandle) : null;
  }

  beginHydration(symbol, timeframe) {
    const canonical = normalizeSymbol(symbol);
    const state = this.#state(canonical, timeframe);

    if (
      state.current
      && state.historyHydratedOpenTimeMs === state.current.openTimeMs
      && !state.hydration
    ) {
      return Object.freeze({
        symbol: canonical,
        timeframe,
        id: null,
        epoch: this.hydrationEpoch,
        owner: false,
        skipped: true,
      });
    }

    if (state.hydration) {
      return Object.freeze({
        symbol: canonical,
        timeframe,
        id: state.hydration.id,
        epoch: state.hydration.epoch,
        owner: false,
        skipped: false,
      });
    }

    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });
    const hydration = {
      id: ++this.hydrationOrdinal,
      epoch: this.hydrationEpoch,
      buffered: [],
      resolveDone,
      done,
    };
    state.hydration = hydration;

    return Object.freeze({
      symbol: canonical,
      timeframe,
      id: hydration.id,
      epoch: hydration.epoch,
      owner: true,
      skipped: false,
    });
  }

  async waitForHydration(token) {
    if (!token || token.skipped) return;
    const state = this.states.get(this.#key(normalizeSymbol(token.symbol), token.timeframe));
    if (!state?.hydration || state.hydration.id !== token.id) return;
    await state.hydration.done;
  }

  completeHydration(token, historyBar, historyBars = []) {
    const state = this.#hydrationState(token);
    if (!state) return this.getCurrent(token?.symbol, token?.timeframe);
    const hydration = state.hydration;
    if (token.epoch !== this.hydrationEpoch) {
      this.#abortHydrationState(state, { replay: true });
      return this.getCurrent(token.symbol, token.timeframe);
    }
    const buffered = hydration.buffered.slice().sort((a, b) =>
      (a.tick.timeMs - b.tick.timeMs) || ((Number(a.tick.sequence) || 0) - (Number(b.tick.sequence) || 0)));
    const latestOpen = Number(historyBar?.openTimeMs);
    const targetOpen = state.current?.openTimeMs ?? buffered[0]?.bucket ?? latestOpen;
    const snapshots = [...new Map([...historyBars, historyBar].filter(Boolean)
      .filter(bar => Number.isFinite(Number(bar.openTimeMs)) && Number(bar.openTimeMs) >= targetOpen)
      .map(bar => [Number(bar.openTimeMs), bar])).values()]
      .sort((a, b) => Number(a.openTimeMs) - Number(b.openTimeMs));
    state.hydration = null;
    let index = 0;
    let seededBucket = null;
    const replay = item => this.#processTickForTimeframe(item.tick, item.chartPrice, item.symbol, item.timeframe, {
      bypassHydration: true, continuityBroken: item.continuityBroken,
      suppressProviderVolumeForBucket: seededBucket, emit: false,
    });
    try {
      for (const snapshot of snapshots) {
        const open = Number(snapshot.openTimeMs);
        while (index < buffered.length && buffered[index].bucket < open) replay(buffered[index++]);
        if (state.lastClosedOpenTimeMs != null && open <= state.lastClosedOpenTimeMs) continue;
        if (state.current && open < state.current.openTimeMs) continue;
        // Do not import unrelated completed history into an empty live engine.
        if (!state.current && !buffered.length && snapshot.complete === true) continue;
        if (this.#seedHydration(state, token, snapshot)) {
          seededBucket = open;
          state.historyHydratedOpenTimeMs = open;
        }
      }
      while (index < buffered.length) replay(buffered[index++]);
      if (seededBucket != null && state.current) {
        // A pre-close history request can return while the final poll is still in flight.
        const grace = state.current.provider === 'mt5' && historyBar?.complete !== true ? MT5_POLL_GRACE_MS : 0;
        if (state.current.closeTimeMs + grace <= Date.now()) this.#closeCurrent(state);
      }
      if (state.current) this.#emitUpdate(state.current);
    } finally {
      hydration.resolveDone?.();
    }
    return this.getCurrent(token.symbol, token.timeframe);
  }

  #seedHydration(state, token, historyBar) {
    const historyOpenTimeMs = Number(historyBar.openTimeMs);
    const historyCloseTimeMs = Number(historyBar.closeTimeMs);
    const existing = state.current?.openTimeMs === historyOpenTimeMs
      ? { ...state.current }
      : null;
    const numeric = value => {
      if (value == null || value === '') return null;
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    };
    const historyOpen = numeric(historyBar?.open);
    const historyHigh = numeric(historyBar?.high);
    const historyLow = numeric(historyBar?.low);
    const historyClose = numeric(historyBar?.close);
    if (![historyOpen, historyHigh, historyLow, historyClose].every(value => Number.isFinite(value) && value > 0)
      || historyLow > Math.min(historyOpen, historyClose) || historyHigh < Math.max(historyOpen, historyClose)) {
      return false;
    }

    if (state.current && state.current.openTimeMs < historyOpenTimeMs) this.#closeCurrent(state);

    const existingDisplay = existing ? resolveCandleVolume(existing, existing.volumeMode || state.volumeMode).displayVolume : null;
    const historyDisplay = numeric(historyBar?.displayVolume ?? historyBar?.providerVolume);
    const providerBaseline = [existingDisplay, historyDisplay]
      .filter(value => Number.isFinite(value) && value >= 0)
      .reduce((max, value) => Math.max(max, value), -Infinity);
    const existingProviderVolume = numeric(existing?.providerVolume) ?? 0;
    const volumeMode = historyBar?.volumeMode || existing?.volumeMode || state.volumeMode || null;

    const highs = [historyHigh, historyOpen, historyClose, numeric(existing?.high), numeric(existing?.open), numeric(existing?.close)].filter(Number.isFinite);
    const lows = [historyLow, historyOpen, historyClose, numeric(existing?.low), numeric(existing?.open), numeric(existing?.close)].filter(Number.isFinite);

    state.current = {
      symbol: normalizeSymbol(token.symbol),
      timeframe: token.timeframe,
      openTimeMs: historyOpenTimeMs,
      closeTimeMs: Number.isFinite(historyCloseTimeMs)
        ? historyCloseTimeMs
        : historyOpenTimeMs + (TIMEFRAME_MS[token.timeframe] || 0),
      open: historyOpen,
      high: Math.max(...highs),
      low: Math.min(...lows),
      // Never let a delayed provider snapshot roll back a live close already
      // observed before hydration started.
      close: numeric(existing?.close) ?? historyClose,
      tickCount: Math.max(Number(historyBar?.tickCount || 0), Number(existing?.tickCount || 0)),
      brokerTicksThroughMs: historyBar?.brokerTicksThroughMs ?? null,
      providerVolume: existingProviderVolume,
      complete: false,
      synthetic: false,
      source: 'HYDRATED',
      provider: existing?.provider || historyBar?.provider || null,
      volumeMode,
      // Provider history owns the bar open once hydration succeeds. Buffered
      // in-bucket ticks may widen the range but cannot replace that open.
      providerOpenOwned: true,
      firstEventTimeMs: historyOpenTimeMs,
      firstEventSequence: null,
      lastEventTimeMs: existing?.lastEventTimeMs ?? historyOpenTimeMs,
      lastEventSequence: existing?.lastEventSequence ?? null,
    };
    state.volumeMode = volumeMode;

    if (volumeMode === 'provider' && providerBaseline !== -Infinity) {
      state.current.providerVolumeBaseline = providerBaseline;
      state.current.providerVolumeLiveAnchor = existingProviderVolume;
    }

    return true;
  }

  abortHydration(token) {
    const state = this.#hydrationState(token);
    if (!state) return;
    this.#abortHydrationState(state, { replay: true });
  }

  invalidateHydration() {
    this.hydrationEpoch += 1;
    for (const state of this.states.values()) {
      if (state.hydration) this.#abortHydrationState(state, { replay: true });
      state.historyHydratedOpenTimeMs = null;
    }
  }

  async reconcileCompletedCandle(symbol, timeframe, correctedBar, { reason = 'provider-correction', stored = null } = {}) {
    const canonical = normalizeSymbol(symbol);
    const state = this.#state(canonical, timeframe);
    const operation = state.correctionQueue.catch(() => {}).then(() =>
      this.#applyCompletedCorrection(state, canonical, timeframe, correctedBar, reason, stored));
    state.correctionQueue = operation;
    this.pendingWrites.add(operation);
    operation.then(() => this.pendingWrites.delete(operation), () => this.pendingWrites.delete(operation));
    return operation;
  }

  async #applyCompletedCorrection(state, canonical, timeframe, correctedBar, reason, stored) {
    const openTimeMs = Number(correctedBar?.openTimeMs);
    const stepMs = TIMEFRAME_MS[timeframe];
    if (!Number.isFinite(openTimeMs) || !stepMs) return null;

    // Corrections are intentionally isolated from the live mutation path.
    // They can revise a finalized bucket, but can never replace/reopen the
    // current active bucket or move the finalized frontier forward.
    if (state.current && openTimeMs >= state.current.openTimeMs) return null;
    if (stored) {
      if (!stored._id || !stored.updatedAt || stored.provider !== 'mt5' || correctedBar.provider !== 'mt5'
        || stored.symbol !== canonical || stored.timeframe !== timeframe || stored.synthetic || !stored.complete
        || +stored.openTime !== openTimeMs || +stored.closeTime !== openTimeMs + stepMs
        || openTimeMs + stepMs > Date.now()) return null;
    } else if (state.lastClosedOpenTimeMs == null || openTimeMs > state.lastClosedOpenTimeMs) return null;

    if ([correctedBar.open, correctedBar.high, correctedBar.low, correctedBar.close]
      .some(value => value == null || String(value).trim() === '')) return null;
    const open = Number(correctedBar.open);
    const high = Number(correctedBar.high);
    const low = Number(correctedBar.low);
    const close = Number(correctedBar.close);
    if (![open, high, low, close].every(value => Number.isFinite(value) && value > 0)
      || low > Math.min(open, close) || high < Math.max(open, close)) return null;

    const candle = {
      symbol: canonical,
      timeframe,
      openTimeMs,
      closeTimeMs: Number(correctedBar.closeTimeMs) || openTimeMs + stepMs,
      open,
      high: Math.max(high, open, close),
      low: Math.min(low, open, close),
      close,
      tickCount: Number(correctedBar.tickCount || 0),
      providerVolume: correctedBar.providerVolume ?? null,
      volumeMode: correctedBar.volumeMode || state.volumeMode || null,
      complete: true,
      synthetic: false,
      source: 'CORRECTION',
      provider: correctedBar.provider || null,
      correctionReason: reason,
    };

    const previous = state.lastClosedCandle?.openTimeMs === openTimeMs
      ? state.lastClosedCandle
      : null;
    const sameNumber = (a, b) => {
      const left = Number(a);
      const right = Number(b);
      return (Number.isFinite(left) && Number.isFinite(right) && left === right)
        || (!Number.isFinite(left) && !Number.isFinite(right));
    };
    if (
      !stored && previous
      && sameNumber(previous.open, candle.open)
      && sameNumber(previous.high, candle.high)
      && sameNumber(previous.low, candle.low)
      && sameNumber(previous.close, candle.close)
      && sameNumber(previous.providerVolume, candle.providerVolume)
      // A finalized MT5 count may correct a partial live bucket even
      // when OHLC and exchange volume did not change.
      && !(candle.provider === 'mt5' && ['tick', 'provider'].includes(candle.volumeMode)
        && (previous.volumeMode !== candle.volumeMode || previous.tickCount !== candle.tickCount))
    ) {
      return serializeCandle(previous);
    }

    if (stored || this.persistTimeframes.has(timeframe)) {
      if (await this.#queuePersistence(state, candle, stored) === false) return null;
    }
    this.#touchState(state, candle);
    if (openTimeMs === state.lastClosedOpenTimeMs) {
      state.lastClosedCandle = { ...candle };
      state.lastClose = candle.close;
    }

    const publicCandle = serializeCandle(candle);
    // Older audit repairs invalidate history without replaying old prices to
    // real-time alert listeners. The last displayed close still needs a refresh.
    if (!stored || previous) this.eventBus.emit('market.candle.corrected', { ...publicCandle, reason });

    return publicCandle;
  }

  setVolumeMode(symbol, timeframe, mode) {
    const normalizedMode = ['provider', 'tick', 'unavailable'].includes(mode) ? mode : null;
    const state = this.#state(normalizeSymbol(symbol), timeframe);
    state.volumeMode = normalizedMode;
    if (normalizedMode !== 'unavailable') state.consecutiveTickVolumeBars = 0;

    if (state.current) {
      state.current.volumeMode = normalizedMode;
      if (normalizedMode !== 'provider') {
        delete state.current.providerVolumeBaseline;
        delete state.current.providerVolumeLiveAnchor;
      }
    }
  }

  reconcileCurrentVolume(symbol, timeframe, historyBar) {
    const state = this.states.get(this.#key(normalizeSymbol(symbol), timeframe));
    if (!state?.current || !historyBar || Number(historyBar.openTimeMs) !== Number(state.current.openTimeMs)) return;

    const mode = ['provider', 'tick', 'unavailable'].includes(historyBar.volumeMode)
      ? historyBar.volumeMode
      : null;
    this.setVolumeMode(symbol, timeframe, mode);

    if (mode !== 'provider') return;

    const baseline = Number(historyBar.displayVolume ?? historyBar.providerVolume);
    const liveAnchor = Number(state.current.providerVolume);
    const currentDisplay = Number(resolveCandleVolume(state.current, 'provider').displayVolume);
    const monotonicBaseline = [baseline, currentDisplay]
      .filter(value => Number.isFinite(value) && value >= 0)
      .reduce((max, value) => Math.max(max, value), -Infinity);
    if (monotonicBaseline !== -Infinity && Number.isFinite(liveAnchor) && liveAnchor >= 0) {
      if (state.current.providerVolumeBaseline == null) {
        state.current.providerVolumeBaseline = monotonicBaseline;
        state.current.providerVolumeLiveAnchor = liveAnchor;
      } else if (monotonicBaseline > Number(state.current.providerVolumeBaseline)) {
        state.current.providerVolumeBaseline = monotonicBaseline;
        state.current.providerVolumeLiveAnchor = liveAnchor;
      }
    }
  }

  #hydrationState(token) {
    if (!token?.symbol || !token?.timeframe || token.id == null) return null;
    const state = this.states.get(this.#key(normalizeSymbol(token.symbol), token.timeframe));
    if (!state?.hydration || state.hydration.id !== token.id) return null;
    return state;
  }

  #abortHydrationState(state, { replay = true } = {}) {
    const hydration = state?.hydration;
    if (!hydration) return;

    const buffered = hydration.buffered
      .slice()
      .sort((a, b) => (a.tick.timeMs - b.tick.timeMs) || ((Number(a.tick.sequence) || 0) - (Number(b.tick.sequence) || 0)));
    state.hydration = null;

    if (replay) {
      for (const item of buffered) {
        this.#processTickForTimeframe(item.tick, item.chartPrice, item.symbol, item.timeframe, {
          bypassHydration: true,
          continuityBroken: item.continuityBroken,
        });
      }
    }

    hydration.resolveDone?.();
  }

  #touchState(state, candle = state?.current) {
    if (!state || !candle) return;
    state.revision += 1;
    candle.stateVersion = state.revision;
    candle.stateEpoch = this.stateEpoch;
  }

  #state(symbol, timeframe) {
    const key = this.#key(symbol, timeframe);
    if (!this.states.has(key)) {
      this.states.set(key, {
        symbol,
        timeframe,
        current: null,
        lastClose: null,
        lastClosedOpenTimeMs: null,
        lastClosedCandle: null,
        revision: 0,
        correctionQueue: Promise.resolve(),
        persistenceQueue: null,
        hydration: null,
        historyHydratedOpenTimeMs: null,
        consecutiveSyntheticClosed: 0,
        lastProviderDayVolume: null,
        lastProviderVolumeEventTimeMs: null,
        lastProviderVolumeEventSequence: null,
        eventOrdinal: 0,
        volumeMode: null,
        consecutiveTickVolumeBars: 0,
      });
    }
    return this.states.get(key);
  }

  #key(symbol, timeframe) {
    return `${symbol}:${timeframe}`;
  }

  #fromTick(
    symbol,
    timeframe,
    stepMs,
    bucket,
    tick,
    chartPrice,
    providerVolume = null,
    eventSequence = null,
  ) {
    return {
      symbol,
      timeframe,
      openTimeMs: bucket,
      closeTimeMs: bucket + stepMs,
      open: chartPrice,
      high: chartPrice,
      low: chartPrice,
      close: chartPrice,
      tickCount: 1,
      providerVolume,
      complete: false,
      synthetic: false,
      source: 'LIVE',
      provider: tick.source || null,
      firstEventTimeMs: tick.timeMs,
      firstEventSequence: eventSequence,
      lastEventTimeMs: tick.timeMs,
      lastEventSequence: eventSequence,
    };
  }

  #eventSequence(state, tick) {
    const provided = Number(tick?.sequence);
    if (Number.isFinite(provided)) {
      state.eventOrdinal = Math.max(state.eventOrdinal, provided);
      return provided;
    }
    state.eventOrdinal += 1;
    return state.eventOrdinal;
  }

  #isEarlierEvent(timeMs, sequence, anchorTimeMs, anchorSequence) {
    if (!Number.isFinite(anchorTimeMs)) return true;
    if (timeMs !== anchorTimeMs) return timeMs < anchorTimeMs;
    if (!Number.isFinite(anchorSequence)) return true;
    return sequence < anchorSequence;
  }

  #isLaterEvent(timeMs, sequence, anchorTimeMs, anchorSequence) {
    if (!Number.isFinite(anchorTimeMs)) return true;
    if (timeMs !== anchorTimeMs) return timeMs > anchorTimeMs;
    if (!Number.isFinite(anchorSequence)) return true;
    return sequence > anchorSequence;
  }

  #providerVolumeDelta(state, rawDayVolume, eventTimeMs, eventSequence, suppressDelta = false) {
    if (rawDayVolume === null || rawDayVolume === undefined || rawDayVolume === '') {
      return null;
    }
    const dayVolume = Number(rawDayVolume);
    if (!Number.isFinite(dayVolume) || dayVolume < 0) {
      return null;
    }

    // Cumulative volume is monotonic in event time. A reordered older tick may
    // still contribute to OHLC range/open, but it must not move the cumulative
    // volume anchor backward and inflate the next accepted delta.
    if (
      Number.isFinite(state.lastProviderVolumeEventTimeMs)
      && this.#isEarlierEvent(
        eventTimeMs,
        eventSequence,
        state.lastProviderVolumeEventTimeMs,
        state.lastProviderVolumeEventSequence,
      )
    ) {
      return null;
    }

    const previous = state.lastProviderDayVolume;
    state.lastProviderDayVolume = dayVolume;
    state.lastProviderVolumeEventTimeMs = eventTimeMs;
    state.lastProviderVolumeEventSequence = eventSequence;
    if (suppressDelta || !Number.isFinite(previous) || dayVolume < previous) return null;
    return dayVolume - previous;
  }

  #syntheticCurrent(symbol, timeframe, stepMs, openTimeMs, price) {
    return {
      symbol,
      timeframe,
      openTimeMs,
      closeTimeMs: openTimeMs + stepMs,
      open: price,
      high: price,
      low: price,
      close: price,
      tickCount: 0,
      providerVolume: null,
      complete: false,
      synthetic: true,
      source: 'SYNTHETIC',
      provider: null,
    };
  }

  #fillShortGap(state, symbol, timeframe, stepMs, targetBucket) {
    if (!this.syntheticTimeframes.has(timeframe)) return;
    if (state.lastClosedOpenTimeMs == null || state.lastClose == null) return;
    const firstMissing = state.lastClosedOpenTimeMs + stepMs;
    if (targetBucket <= firstMissing) return;
    const missingBars = Math.floor((targetBucket - firstMissing) / stepMs);
    if (missingBars <= 0 || missingBars > this.maxSyntheticGapBars) return;

    for (let index = 0; index < missingBars; index += 1) {
      const openTimeMs = firstMissing + index * stepMs;
      if (!this.#syntheticSessionOpen(symbol, timeframe, openTimeMs)) continue;
      const synthetic = {
        ...this.#syntheticCurrent(symbol, timeframe, stepMs, openTimeMs, state.lastClose),
        complete: true,
      };
      this.#finalizeClosed(state, synthetic);
    }
  }

  #canCreateLiveSynthetic(symbol, state, openTimeMs) {
    return this.symbolFeedLive.get(symbol) === true
      && !this.continuityBroken.has(symbol)
      && state.lastClose != null
      && state.lastClosedOpenTimeMs != null
      && state.consecutiveSyntheticClosed < this.maxSyntheticGapBars
      && this.#syntheticSessionOpen(symbol, state.timeframe, openTimeMs);
  }

  #syntheticSessionOpen(symbol, timeframe, openTimeMs) {
    if (!this.syntheticTimeframes.has(timeframe) || this.maxSyntheticGapBars <= 0) return false;

    // Never fabricate continuity for an unconfigured instrument because there
    // is no authoritative session calendar to distinguish quiet trading from
    // a closed market.
    const instrument = this.instrumentRegistry?.get?.(symbol);
    if (!instrument?.configured) return false;

    // MT5 history and ticks are authoritative. Missing ticks do not establish
    // that a broker published a flat candle, even during an open session.
    if (instrument.provider === 'mt5') return false;

    // Twelve Data's spot/aggregate commodity feeds can publish genuine OHLC
    // during the reference futures exchange's daily maintenance break.
    // Never fill gaps in those instruments with copied prices: gaps are not
    // proof of an open, unchanged market. Provider ticks/history stay real.
    if (['METAL', 'ENERGY', 'OTHER'].includes(instrument.assetClass)) return false;

    try {
      return isInstrumentSessionOpen(instrument, openTimeMs);
    } catch (error) {
      this.logger?.warn?.({ err: error, symbol, timeframe, openTimeMs }, 'Synthetic candle session check failed');
      return false;
    }
  }

  #closeCurrent(state) {
    if (!state.current) return;
    const candle = { ...state.current, complete: true };
    const resolvedVolume = resolveCandleVolume(candle, candle.volumeMode || state.volumeMode);
    if (resolvedVolume.volumeSource === 'provider' && resolvedVolume.displayVolume != null) {
      candle.providerVolume = resolvedVolume.displayVolume;
    }
    delete candle.providerVolumeBaseline;
    delete candle.providerVolumeLiveAnchor;
    state.current = null;
    this.#finalizeClosed(state, candle);
  }

  #finalizeClosed(state, candle) {
    this.#observeClosedVolume(state, candle);
    this.#touchState(state, candle);
    state.lastClose = candle.close;
    state.lastClosedOpenTimeMs = candle.openTimeMs;
    state.lastClosedCandle = { ...candle };
    state.historyHydratedOpenTimeMs = state.historyHydratedOpenTimeMs === candle.openTimeMs
      ? null
      : state.historyHydratedOpenTimeMs;
    state.consecutiveSyntheticClosed = candle.synthetic ? state.consecutiveSyntheticClosed + 1 : 0;
    const publicCandle = serializeCandle(candle);
    this.eventBus.emit('market.candle.closed', publicCandle);

    // Synthetic carry-forward bars are display continuity only. Persisting
    // them turns a temporary no-tick interval into fake durable market history.
    if (!candle.synthetic && this.persistTimeframes.has(candle.timeframe)) {
      const write = this.#queuePersistence(state, candle)
        .catch(error => this.logger.error({ err: error, symbol: candle.symbol, timeframe: candle.timeframe }, 'Failed to persist closed market candle'))
        .finally(() => this.pendingWrites.delete(write));
      this.pendingWrites.add(write);
    }
  }

  #queuePersistence(state, candle, stored = null) {
    let write;
    if (state.persistenceQueue) {
      write = state.persistenceQueue.catch(() => {}).then(() => this.persistCandle(candle, stored));
    } else {
      try { write = Promise.resolve(this.persistCandle(candle, stored)); }
      catch (error) { write = Promise.reject(error); }
    }
    state.persistenceQueue = write;
    const settled = () => { if (state.persistenceQueue === write) state.persistenceQueue = null; };
    write.then(settled, settled);
    return write;
  }

  #observeClosedVolume(state, candle) {
    const hasTickActivity = !candle.synthetic && Number(candle.tickCount) > 0;
    state.consecutiveTickVolumeBars = hasTickActivity
      ? state.consecutiveTickVolumeBars + 1
      : 0;

    // When REST history could not establish a trustworthy provider/tick series,
    // recover on the existing websocket path after three contiguous real
    // completed candles. Tick count is the safest live fallback because it is
    // generated from the same canonical ticks that built the candles.
    if (TICK_VOLUME_FALLBACK_TIMEFRAMES.includes(candle.timeframe)
      && (state.volumeMode == null || state.volumeMode === 'unavailable')
      && state.consecutiveTickVolumeBars >= 3) {
      state.volumeMode = 'tick';
    }

    candle.volumeMode = state.volumeMode;
  }

  #emitUpdate(candle) {
    const state = this.states.get(this.#key(normalizeSymbol(candle.symbol), candle.timeframe));
    this.#touchState(state, candle);
    this.eventBus.emit('market.candle.update', serializeCandle(candle));
  }
}

module.exports = { CandleEngine, persistCandleToMongo };
