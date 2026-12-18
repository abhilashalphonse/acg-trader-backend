'use strict';

const EventEmitter = require('node:events');
const { readFile, rename, writeFile } = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { aggregateCanonicalUtcBars } = require('../canonical-history');
const { TIMEFRAME_MS, candleBucketOpenTimeMs } = require('../market.constants');

const NATIVE_TIMEFRAMES = new Set(['1m', '5m', '15m', '30m', '1h']);
const AGGREGATED_TIMEFRAMES = new Set(['4h', '1d', '1w']);
const MAX_SOURCE_BARS = 5000;
const MAX_SOURCE_PAGES = 24;
const SUBSCRIPTION_BATCH = 32;

class Mt5Adapter extends EventEmitter {
  constructor({ url, historyUrl, token, pollMs = 100, cursorFile = null, fetchImpl = globalThis.fetch }) {
    super();
    this.url = url.endsWith('/') ? url : `${url}/`;
    this.historyUrl = historyUrl.endsWith('/') ? historyUrl : `${historyUrl}/`;
    this.headers = { Authorization: `Bearer ${token}` };
    this.pollMs = pollMs;
    this.fetchImpl = fetchImpl;
    this.cursorFile = cursorFile;
    this.providerName = 'mt5';
    this.state = null;
  }

  async start(subscriptions) {
    if (this.controller) return;
    this.subscriptions = new Map(subscriptions.map(item => [item.providerSymbol, item.symbol]));
    this.cursors = new Map();
    if (this.cursorFile) {
      try {
        const saved = JSON.parse(await readFile(this.cursorFile, 'utf8'));
        for (const [symbol, cursor] of Object.entries(saved)) {
          if (this.subscriptions.has(symbol) && validCursor(cursor)) this.cursors.set(symbol, cursor);
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    this.unavailable = new Set();
    this.failures = 0;
    this.dirtyCursors = false;
    this.controller = new AbortController();
    this.#setState('CONNECTING');
    this.#schedule(0, this.controller.signal);
  }

  async stop() {
    this.controller?.abort();
    clearTimeout(this.timer);
    await this.polling;
    this.controller = null;
    this.#setState('STOPPED');
  }

  async fetchLatestPrice({ providerSymbol }) {
    const body = await this.#request('quotes', new URLSearchParams({ symbol: providerSymbol }));
    if (!Array.isArray(body.ticks)) throw new Error('MT5 bridge returned an invalid quote batch');
    const tick = normalizeTick(body.ticks.find(item => item?.symbol === providerSymbol));
    if (!tick) throw new Error('MT5 did not return a valid quote');
    return { ...tick, source: 'mt5-rest' };
  }

  supportsHistory(timeframe) {
    return NATIVE_TIMEFRAMES.has(timeframe) || AGGREGATED_TIMEFRAMES.has(timeframe);
  }

  async fetchHistorical({ providerSymbol, timeframe, limit = 160, beforeMs = null }) {
    if (!this.supportsHistory(timeframe)) return [];
    const safeLimit = Math.min(5000, Math.max(1, Math.trunc(Number(limit)) || 160));
    const cursor = Number.isSafeInteger(beforeMs) && beforeMs > 0 ? beforeMs : null;
    if (NATIVE_TIMEFRAMES.has(timeframe)) return this.#fetchBars(providerSymbol, timeframe, safeLimit, cursor);

    // Broker H4, D1 and W1 opens may follow the broker's session boundaries.
    // Group aligned H1 history using the same UTC buckets as the Candle Engine.
    const sourceBars = [];
    let before = cursor == null ? null : candleBucketOpenTimeMs(cursor - 1, timeframe) + TIMEFRAME_MS[timeframe];
    let bars = [];
    const barsPerTarget = TIMEFRAME_MS[timeframe] / TIMEFRAME_MS['1h'];
    for (let page = 0; page < MAX_SOURCE_PAGES; page += 1) {
      const count = Math.min(MAX_SOURCE_BARS, (safeLimit + 1) * barsPerTarget);
      const batch = await this.#fetchBars(providerSymbol, '1h', count, before);
      if (!batch.length) break;
      sourceBars.push(...batch);
      bars = aggregateCanonicalUtcBars(sourceBars, timeframe).filter(bar => cursor == null || bar.openTimeMs < cursor);
      // The bridge skips ambiguous DST hours. A short page (e.g. 4999 of
      // 5000) can still have older data. Continue from the actual first hour
      // until the oldest requested bucket is covered on its left edge.
      if (batch.length < count && batch.length < barsPerTarget) break;
      if (bars.length <= safeLimit && page + 1 < MAX_SOURCE_PAGES) {
        before = batch[0].openTimeMs;
        continue;
      }
      bars = bars.slice(1);
      break;
    }
    return bars.slice(-safeLimit);
  }

  async #fetchBars(symbol, timeframe, limit, beforeMs) {
    const params = new URLSearchParams({ symbol, timeframe, limit: String(limit) });
    if (beforeMs != null) params.set('beforeMs', String(beforeMs));
    let body;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        body = await this.#request('bars', params);
        break;
      } catch (error) {
        if (error.statusCode !== 503 || attempt === 2) throw error;
        await delay(150 * (attempt + 1));
      }
    }
    if (!Array.isArray(body.bars)) throw new Error('MT5 bridge returned invalid history');
    const bars = body.bars.filter(bar => validBar(bar, timeframe, beforeMs));
    if (bars.length !== body.bars.length) throw new Error('MT5 bridge returned invalid or misaligned candle data');
    return bars.sort((a, b) => a.openTimeMs - b.openTimeMs);
  }

  #schedule(delay, signal) {
    this.timer = setTimeout(() => { this.polling = this.#poll(signal); }, delay);
    this.timer.unref();
  }

  async #poll(signal) {
    const started = performance.now();
    let backlog = false;
    try {
      const symbols = [...this.subscriptions.keys()];
      const unavailable = [];
      for (let first = 0; first < symbols.length; first += SUBSCRIPTION_BATCH) {
        const subscriptions = symbols.slice(first, first + SUBSCRIPTION_BATCH).map(symbol => ({
          symbol, cursor: this.cursors.get(symbol) || null,
        }));
        const body = await this.#request('ticks', null, signal, { subscriptions });
        if (signal.aborted) return;
        if (!body.results || !Array.isArray(body.unavailable) || !Array.isArray(body.retry)) {
          throw new Error('MT5 bridge returned an invalid tick batch');
        }
        this.#setState('LIVE');
        unavailable.push(...body.unavailable, ...body.retry);
        for (const { symbol, cursor } of subscriptions) {
          const page = body.results[symbol];
          if (!page) continue;
          if (!Array.isArray(page.ticks) || !validCursor(page.cursor) || cursorRegressed(cursor, page.cursor)) {
            throw new Error('MT5 bridge returned an invalid tick cursor');
          }
          if (page.ambiguous > 0) {
            this.emit('adapter-error', new Error(`MT5 ${symbol} returned ${page.ambiguous} ticks with ambiguous DST timestamps`));
          }
          for (const raw of page.ticks) {
            const tick = normalizeTick(raw);
            if (!tick || tick.providerSymbol !== symbol) continue;
            this.emit('price', { ...tick, symbol: this.subscriptions.get(symbol), quoteOnly: Date.now() - tick.providerTimestampMs > 5000 });
          }
          if (cursor?.ms !== page.cursor.ms || cursor?.seen !== page.cursor.seen || cursor?.offset !== page.cursor.offset) {
            this.cursors.set(symbol, page.cursor);
            this.dirtyCursors = true;
          }
          backlog ||= page.more === true;
        }
      }
      await this.#saveCursors();
      this.failures = 0;
      this.#updateAvailability(unavailable);
    } catch (error) {
      if (signal.aborted) return;
      if (!this.failures) this.emit('adapter-error', error);
      this.failures += 1;
      this.#setState('DISCONNECTED');
    }
    if (!signal.aborted) {
      const delay = this.failures ? Math.min(5000, 250 * 2 ** Math.min(this.failures, 5))
        : backlog ? 0 : this.pollMs - (performance.now() - started);
      this.#schedule(Math.max(0, delay), signal);
    }
  }

  #updateAvailability(missing) {
    const unavailable = new Set(missing.filter(symbol => this.subscriptions.has(symbol)));
    const fails = [...unavailable].filter(symbol => !this.unavailable.has(symbol));
    const success = [...this.unavailable].filter(symbol => !unavailable.has(symbol));
    this.unavailable = unavailable;
    if (fails.length || success.length) this.emit('subscription-status', { event: 'subscribe-status', fails, success });
  }

  #setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit('connection', { provider: this.providerName, state, timestamp: Date.now() });
  }

  async #saveCursors() {
    if (!this.cursorFile || !this.dirtyCursors) return;
    const temporary = `${this.cursorFile}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(Object.fromEntries(this.cursors)), { mode: 0o600 });
    await rename(temporary, this.cursorFile);
    this.dirtyCursors = false;
  }

  async #request(path, params, signal, payload = null) {
    const timeout = AbortSignal.timeout(path === 'bars' ? 10000 : 2000);
    const base = path === 'bars' ? this.historyUrl : this.url;
    const target = new URL(`v1/${path}`, base);
    if (params) target.search = params.toString();
    const request = {
      headers: this.headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    };
    if (payload) {
      request.method = 'POST';
      request.headers = { ...this.headers, 'Content-Type': 'application/json' };
      request.body = JSON.stringify(payload);
    }
    const response = await this.fetchImpl(target.toString(), request);
    if (!response.ok) {
      await response.body?.cancel();
      const error = new Error(`MT5 bridge ${path} request failed (${response.status})`);
      error.statusCode = response.status;
      throw error;
    }
    return response.json();
  }
}

function validCursor(value) {
  return Number.isSafeInteger(value?.ms) && value.ms >= 946684800000 && value.ms <= 4102444800000 &&
    Number.isSafeInteger(value.seen) && value.seen >= 0 && value.seen <= 1_000_000 &&
    Number.isSafeInteger(value.offset) && Math.abs(value.offset) <= 50400000;
}

function cursorRegressed(previous, next) {
  return previous && previous.offset === next.offset &&
    (previous.ms > next.ms || (previous.ms === next.ms && previous.seen > next.seen));
}

function normalizeTick(raw) {
  if (!raw) return null;
  const { symbol: providerSymbol, price, bid, ask, timeMs: providerTimestampMs } = raw;
  if (![bid, ask, price].every(value => Number.isFinite(value) && value > 0) || ask < bid ||
      !Number.isSafeInteger(providerTimestampMs) || providerTimestampMs <= 0 || providerTimestampMs > Date.now() + 5000) return null;
  return { providerSymbol, price, bid, ask, providerTimestampMs, source: 'mt5' };
}

function validBar(bar, timeframe, beforeMs) {
  return Number.isSafeInteger(bar?.openTimeMs) && bar.openTimeMs > 0 &&
    bar.openTimeMs % TIMEFRAME_MS[timeframe] === 0 &&
    (beforeMs == null || bar.openTimeMs < beforeMs) &&
    [bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(value) && value > 0) &&
    bar.low <= Math.min(bar.open, bar.close) && bar.high >= Math.max(bar.open, bar.close);
}

module.exports = { Mt5Adapter };
