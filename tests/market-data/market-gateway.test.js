'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const { MarketGateway } = require('../../src/modules/market-data/market-gateway');
const { QuoteStore } = require('../../src/modules/market-data/quote-store');

class FakeAdapter extends EventEmitter {
  constructor() {
    super();
    this.latestPrice = 1.101;
    this.latestCalls = 0;
  }
  start(subscriptions) { this.subscriptions = subscriptions; }
  async stop() {}
  async fetchLatestPrice({ providerSymbol }) {
    this.latestCalls += 1;
    return {
      providerSymbol,
      price: this.latestPrice,
      bid: null,
      ask: null,
      providerTimestampMs: null,
      dayVolume: null,
      source: 'twelve-data-rest',
    };
  }
}

function createHarness({ onStreamRecovered = null, instrumentOverrides = {} } = {}) {
  const adapter = new FakeAdapter();
  const quoteStore = new QuoteStore();
  const eventBus = new EventEmitter();
  const feedStates = [];
  const processedTicks = [];
  const candleEngine = {
    start() {},
    async stop() {},
    processTick(tick) { processedTicks.push(tick); },
    setSymbolLive(symbol, live) { feedStates.push({ symbol, live }); },
  };
  const instrument = {
    symbol: 'EURUSD',
    configured: true,
    providerSymbol: 'EUR/USD',
    assetClass: 'FOREX',
    tickSize: 0.00001,
    softQuoteAgeMs: 5000,
    maxQuoteAgeMs: 30000,
    spread: { mode: 'SYNTHETIC', fixedPoints: 10, markupPoints: 0 },
    tradingSessions: [],
    tradingHolidays: [],
    timezone: 'UTC',
    status: 'ACTIVE',
    chartEnabled: true,
    executionEnabled: false,
    ...instrumentOverrides,
  };
  const registry = {
    async load() {},
    get(symbol) { return symbol === instrument.symbol ? instrument : null; },
    providerSymbol() { return instrument.providerSymbol; },
    providerSubscriptions() { return [{ symbol: instrument.symbol, providerSymbol: instrument.providerSymbol }]; },
  };
  const logger = { info() {}, warn() {}, debug() {} };
  const gateway = new MarketGateway({
    adapter,
    instrumentRegistry: registry,
    quoteStore,
    candleEngine,
    eventBus,
    symbols: [instrument.symbol],
    staleCheckMs: 100000,
    logger,
    onStreamRecovered,
  });
  return { adapter, quoteStore, eventBus, feedStates, processedTicks, gateway, instrument };
}

test('recovering the last Friday index book on Saturday cannot publish an open market', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-19T12:00Z'));
  const { gateway, adapter, quoteStore, processedTicks, eventBus } = createHarness({
    instrumentOverrides: { symbol:'US100', providerSymbol:'NAS100.s', assetClass:'INDEX' },
  });
  const events = [];
  eventBus.on('market.quote', quote => events.push(quote));
  await gateway.start();
  t.after(() => gateway.stop());
  const friday = Date.parse('2026-12-18T21:59:59Z');
  adapter.emit('price', { symbol:'US100', providerSymbol:'NAS100.s', price:25000,
    providerTimestampMs:friday, quoteOnly:true });
  assert.equal(quoteStore.get('US100').providerTimestampMs, friday);
  assert.equal(quoteStore.get('US100').sessionOpen, false);
  assert.equal(events.at(-1).sessionOpen, false);
  assert.equal(gateway.status().symbols[0].sessionOpen, false);
  assert.equal(processedTicks.length,0);
});

test('builds deterministic synthetic bid/ask from instrument policy', async () => {
  const { adapter, quoteStore, gateway } = createHarness();
  await gateway.start();

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1,
    bid: null,
    ask: null,
    providerTimestampMs: null,
    dayVolume: null,
  });

  const quote = quoteStore.get('EURUSD');
  assert.ok(quote);
  assert.equal(quote.isSyntheticSpread, true);
  assert.ok(Math.abs(quote.bid - 1.09995) < 1e-12);
  assert.ok(Math.abs(quote.ask - 1.10005) < 1e-12);
  assert.ok(Math.abs(quote.spread - 0.0001) < 1e-12);
  assert.equal(quote.isStale, false);

  await gateway.stop();
});

test('recent executable quote survives stream disconnect instead of blocking trading immediately', async () => {
  const { adapter, quoteStore, gateway } = createHarness();
  await gateway.start();

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1,
    bid: null,
    ask: null,
    providerTimestampMs: null,
    dayVolume: null,
  });
  adapter.emit('connection', { state: 'DISCONNECTED', code: 1006, reason: '' });

  const quote = quoteStore.get('EURUSD');
  assert.equal(quote.isStale, false);
  assert.ok(Number.isFinite(quote.bid));
  assert.ok(Number.isFinite(quote.ask));

  await gateway.stop();
});

test('soft-stale priority quote is recovered through latest-price REST without becoming hard stale', async () => {
  const { adapter, quoteStore, gateway } = createHarness();
  await gateway.start();

  quoteStore.set({
    symbol: 'EURUSD',
    sequence: 1,
    price: 1.1,
    last: 1.1,
    bid: 1.09995,
    ask: 1.10005,
    mid: 1.1,
    spread: 0.0001,
    receivedAtMs: Date.now() - 8000,
    timeMs: Date.now() - 8000,
    source: 'twelve-data',
    providerSymbol: 'EUR/USD',
    isSyntheticSpread: true,
    isStale: false,
  });

  adapter.latestPrice = 1.102;
  const recovered = await gateway.ensureFreshQuote('EURUSD', { reason: 'test-soft-stale' });

  assert.equal(adapter.latestCalls, 1);
  assert.equal(recovered.source, 'twelve-data-rest');
  assert.equal(recovered.isStale, false);
  assert.ok(Math.abs(recovered.bid - 1.10195) < 1e-12);
  assert.ok(Math.abs(recovered.ask - 1.10205) < 1e-12);
  assert.ok(Date.now() - recovered.receivedAtMs < 1000);

  await gateway.stop();
});

test('REST quote recovery never reopens candle continuity or emits a market tick', async () => {
  const { adapter, quoteStore, feedStates, processedTicks, gateway } = createHarness();
  await gateway.start();

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1,
    bid: null,
    ask: null,
    providerTimestampMs: Date.now(),
    dayVolume: null,
  });
  assert.deepEqual(processedTicks.map(tick => tick.price), [1.1]);

  adapter.emit('connection', { state: 'DISCONNECTED', code: 1006, reason: '' });
  assert.equal(feedStates.at(-1).live, false);

  adapter.latestPrice = 1.102;
  const recovered = await gateway.ensureFreshQuote('EURUSD', { reason: 'test-rest-recovery', force: true });

  assert.equal(recovered.source, 'twelve-data-rest');
  assert.equal(recovered.price, 1.102);
  assert.deepEqual(processedTicks.map(tick => tick.price), [1.1]);
  assert.equal(feedStates.at(-1).live, false);

  await gateway.stop();
});

test('keeps an old provider timestamp as market event time instead of rewriting it to receipt time', async () => {
  const { adapter, processedTicks, gateway } = createHarness();
  await gateway.start();

  const providerTime = Date.UTC(2026, 9, 2, 21, 59, 30);
  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1,
    bid: null,
    ask: null,
    providerTimestampMs: providerTime,
    dayVolume: null,
  });

  assert.equal(processedTicks.length, 1);
  assert.equal(processedTicks[0].timeMs, providerTime);
  assert.ok(processedTicks[0].receivedAtMs > providerTime);

  await gateway.stop();
});

test('closed-session websocket prices remain quotes but never become market ticks or candles', async () => {
  const fxWeek = [
    { days: [0], open: '22:00', close: '23:59' },
    { days: [1, 2, 3, 4], open: '00:00', close: '23:59' },
    { days: [5], open: '00:00', close: '22:00' },
  ];
  const { adapter, quoteStore, eventBus, feedStates, processedTicks, gateway } = createHarness({
    instrumentOverrides: { tradingSessions: fxWeek, timezone: 'UTC' },
  });
  const emittedMarketTicks = [];
  eventBus.on('market.tick', tick => emittedMarketTicks.push(tick));
  await gateway.start();

  const saturday = Date.UTC(2026, 9, 3, 12, 0, 0);
  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1,
    bid: null,
    ask: null,
    providerTimestampMs: saturday,
    dayVolume: null,
  });

  assert.equal(quoteStore.get('EURUSD').price, 1.1);
  assert.equal(quoteStore.get('EURUSD').sessionOpen, false);
  assert.equal(processedTicks.length, 0);
  assert.equal(emittedMarketTicks.length, 0);
  assert.equal(feedStates.at(-1).live, false);

  const sundayReopen = Date.UTC(2026, 9, 4, 22, 5, 0);
  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1001,
    bid: null,
    ask: null,
    providerTimestampMs: sundayReopen,
    dayVolume: null,
  });

  assert.equal(processedTicks.length, 1);
  assert.equal(processedTicks[0].timeMs, sundayReopen);
  assert.equal(quoteStore.get('EURUSD').sessionOpen, true);
  assert.equal(emittedMarketTicks.length, 1);
  assert.equal(feedStates.at(-1).live, true);

  await gateway.stop();
});

test('provider reconnect invokes recovery hook once and marks recovered gateway status', async () => {
  const recoveries = [];
  const { adapter, eventBus, gateway } = createHarness({
    onStreamRecovered: event => recoveries.push(event),
  });
  const statuses = [];
  eventBus.on('market.status', status => {
    if (status.scope === 'gateway') statuses.push(status);
  });
  await gateway.start();

  adapter.emit('connection', { state: 'LIVE', timestamp: 1000 });
  assert.equal(recoveries.length, 0);

  adapter.emit('connection', { state: 'DISCONNECTED', timestamp: 2000, code: 1006, reason: '' });
  adapter.emit('connection', { state: 'CONNECTING', timestamp: 2500 });
  adapter.emit('connection', { state: 'LIVE', timestamp: 3000 });

  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].timestamp, 3000);
  assert.equal(statuses.at(-1).state, 'LIVE');
  assert.equal(statuses.at(-1).recovered, true);

  await gateway.stop();
});

test('priority reference counting is balanced for subscriptions and risk-critical positions', async () => {
  const { gateway } = createHarness();
  await gateway.start();

  assert.equal(gateway.retainPriority('EURUSD'), 1);
  assert.equal(gateway.retainPriority('EURUSD'), 2);
  assert.equal(gateway.priorityCount('EURUSD'), 2);
  assert.equal(gateway.releasePriority('EURUSD'), 1);
  assert.equal(gateway.releasePriority('EURUSD'), 0);
  assert.equal(gateway.priorityCount('EURUSD'), 0);

  await gateway.stop();
});


test('ignores non-positive provider prices instead of publishing executable quotes', async () => {
  const { adapter, quoteStore, gateway } = createHarness();
  await gateway.start();

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 0,
    bid: 0,
    ask: 0,
    providerTimestampMs: null,
    dayVolume: null,
  });

  assert.equal(quoteStore.get('EURUSD'), null);
  await gateway.stop();
});

test('crossed provider bid/ask falls back to configured synthetic spread', async () => {
  const { adapter, quoteStore, gateway } = createHarness();
  await gateway.start();

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1,
    bid: 1.1002,
    ask: 1.0998,
    providerTimestampMs: null,
    dayVolume: null,
  });

  const quote = quoteStore.get('EURUSD');
  assert.ok(quote);
  assert.equal(quote.isSyntheticSpread, true);
  assert.ok(quote.bid > 0);
  assert.ok(quote.ask >= quote.bid);

  await gateway.stop();
});


test('isolated provider spike never reaches quote state or candle engine', async () => {
  const { adapter, quoteStore, processedTicks, gateway } = createHarness();
  await gateway.start();

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1,
    bid: null,
    ask: null,
    providerTimestampMs: 1_000,
    dayVolume: null,
  });

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.12,
    bid: null,
    ask: null,
    providerTimestampMs: 1_100,
    dayVolume: null,
  });

  assert.equal(quoteStore.get('EURUSD').price, 1.1);
  assert.deepEqual(processedTicks.map(tick => tick.price), [1.1]);

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1001,
    bid: null,
    ask: null,
    providerTimestampMs: 1_200,
    dayVolume: null,
  });

  assert.equal(quoteStore.get('EURUSD').price, 1.1001);
  assert.deepEqual(processedTicks.map(tick => tick.price), [1.1, 1.1001]);

  await gateway.stop();
});

test('confirmed large provider move is released in original tick order', async () => {
  const { adapter, quoteStore, processedTicks, gateway } = createHarness();
  await gateway.start();

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1,
    bid: null,
    ask: null,
    providerTimestampMs: 1_000,
    dayVolume: null,
  });

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.102,
    bid: null,
    ask: null,
    providerTimestampMs: 1_100,
    dayVolume: null,
  });
  assert.deepEqual(processedTicks.map(tick => tick.price), [1.1]);

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.1022,
    bid: null,
    ask: null,
    providerTimestampMs: 1_200,
    dayVolume: null,
  });

  assert.deepEqual(processedTicks.map(tick => tick.price), [1.1, 1.102, 1.1022]);
  assert.equal(quoteStore.get('EURUSD').price, 1.1022);

  await gateway.stop();
});


test('gateway waits for asynchronous provider startup before reporting started', async () => {
  const { gateway, adapter } = createHarness();
  let release;
  let resolved = false;
  adapter.start = () => new Promise(resolve => {
    release = () => {
      resolved = true;
      resolve();
    };
  });

  const startPromise = gateway.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolved, false);

  release();
  await startPromise;
  assert.equal(resolved, true);

  await gateway.stop();
});


test('provider subscription failure stays sticky and blocks REST recovery churn', async () => {
  const { adapter, quoteStore, gateway } = createHarness();
  await gateway.start();

  quoteStore.set({
    symbol: 'EURUSD',
    sequence: 1,
    price: 1.1,
    last: 1.1,
    bid: 1.09995,
    ask: 1.10005,
    receivedAtMs: Date.now() - 60000,
    timeMs: Date.now() - 60000,
    source: 'twelve-data',
    providerSymbol: 'EUR/USD',
    isSyntheticSpread: true,
    isStale: false,
  });

  adapter.emit('subscription-status', {
    event: 'subscribe-status',
    status: 'warning',
    success: [],
    fails: [{ symbol: 'EUR/USD', message: 'pair is not supported' }],
  });

  assert.equal(gateway.status().symbols[0].state, 'SUBSCRIPTION_ERROR');
  assert.equal(gateway.status().symbols[0].marketDataAvailable, false);
  assert.equal(gateway.status().symbols[0].subscriptionError, 'pair is not supported');
  assert.equal(quoteStore.get('EURUSD').isStale, true);

  gateway.retainPriority('EURUSD');
  await assert.rejects(
    () => gateway.ensureFreshQuote('EURUSD', { force: true }),
    error => error?.code === 'MARKET_SUBSCRIPTION_UNAVAILABLE',
  );
  assert.equal(adapter.latestCalls, 0);
  assert.equal(gateway.status().symbols[0].state, 'SUBSCRIPTION_ERROR');

  await gateway.stop();
});

test('a real provider price clears a prior subscription-unavailable state', async () => {
  const { adapter, gateway } = createHarness();
  await gateway.start();

  adapter.emit('subscription-status', {
    event: 'subscribe-status',
    status: 'warning',
    success: [],
    fails: [{ symbol: 'EUR/USD', message: 'pair is not supported' }],
  });
  assert.equal(gateway.status().symbols[0].marketDataAvailable, false);

  adapter.emit('price', {
    symbol: 'EURUSD',
    providerSymbol: 'EUR/USD',
    price: 1.101,
    bid: null,
    ask: null,
    providerTimestampMs: Date.now(),
    dayVolume: null,
  });

  assert.equal(gateway.status().symbols[0].state, 'LIVE');
  assert.equal(gateway.status().symbols[0].marketDataAvailable, true);
  assert.equal(gateway.status().symbols[0].subscriptionError, null);

  await gateway.stop();
});


test('gateway status exposes authoritative wall-clock session state', async () => {
  const { gateway } = createHarness({
    instrumentOverrides: { tradingSessions: [], timezone: 'UTC' },
  });
  await gateway.start();

  const status = gateway.status();
  assert.equal(status.symbols.length, 1);
  assert.equal(status.symbols[0].symbol, 'EURUSD');
  assert.equal(status.symbols[0].sessionOpen, true);

  await gateway.stop();
});

test('health snapshot has a server timestamp comparable to symbol status events', () => {
  const { gateway } = createHarness();
  const before = Date.now();
  const status = gateway.status();
  const after = Date.now();
  assert.ok(Number.isInteger(status.timestamp));
  assert.ok(status.timestamp >= before && status.timestamp <= after);
  assert.equal(status.symbols[0].symbol, 'EURUSD');
});

function sparseFx(t) {
  const h = createHarness({ instrumentOverrides: {
    symbol: 'USDNOK', provider: 'mt5', providerSymbol: 'USDNOK.s', maxQuoteAgeMs: 40000, softQuoteAgeMs: 10000,
  } });
  let now = Date.parse('2026-12-27T22:03:00Z');
  t.mock.method(Date, 'now', () => now);
  const tick = (price, extra = {}) => ({ source: 'mt5', provider: 'mt5', symbol: 'USDNOK', providerSymbol: 'USDNOK.s',
    price, bid: price, ask: price + 0.02, providerTimestampMs: now, ...extra });
  let latest;
  h.adapter.fetchLatestPrice = async args => {
    h.adapter.latestCalls++;
    assert.deepEqual(args, { provider: 'mt5', providerSymbol: 'USDNOK.s' });
    return { ...latest, source: 'mt5-rest' };
  };
  h.send = (elapsed, price, extra) => {
    now += elapsed;
    latest = tick(price, extra);
    h.adapter.emit('price', latest);
    return latest;
  };
  h.drain = () => new Promise(resolve => setImmediate(resolve));
  t.after(() => h.gateway.stop());
  return h;
}

test('sparse MT5 forex jumps recover from a matching quote without replaying quarantined ticks', async t => {
  const h = sparseFx(t);
  await h.gateway.start();
  h.send(0, 9.95725);
  h.send(20000, 9.91877);
  await h.drain();
  assert.equal(h.adapter.latestCalls, 0);
  assert.equal(h.quoteStore.get('USDNOK').price, 9.95725);
  const confirmation = h.send(40000, 9.91877);
  await h.drain();
  const recovered = h.quoteStore.get('USDNOK');
  assert.equal(h.adapter.latestCalls, 1);
  assert.equal(recovered.providerTimestampMs, confirmation.providerTimestampMs);
  assert.equal(recovered.price, 9.91877);
  assert.equal(recovered.source, 'mt5-rest');
  assert.equal(recovered.isStale, false);
  assert.equal(h.processedTicks.length, 1);
  h.send(20000, 9.9188);
  assert.equal(h.processedTicks.length, 2);
});

for (const mode of ['unrelated', 'duplicate', 'expired', 'replay', 'mismatch', 'old snapshot', 'wrong symbol', 'timeout', 'error', 'disconnect', 'overtaken']) {
  test('sparse FX recovery rejects ' + mode, async t => {
    const h = sparseFx(t);
    await h.gateway.start();
    h.send(0, 9.95725);
    const first = h.send(20000, 9.91877);
    const read = h.adapter.fetchLatestPrice;
    h.adapter.fetchLatestPrice = async args => {
      const result = await read(args);
      if (mode === 'mismatch') result.ask += 0.001;
      if (mode === 'old snapshot') result.providerTimestampMs--;
      if (mode === 'wrong symbol') result.providerSymbol = 'USDSEK.s';
      if (mode === 'timeout') t.mock.method(Date, 'now', () => result.providerTimestampMs + 6000);
      if (mode === 'error') throw Error('unavailable');
      if (mode === 'disconnect') h.adapter.emit('connection', { state: 'DISCONNECTED' });
      if (mode === 'overtaken') h.send(10, 9.95726);
      return result;
    };
    h.send(mode === 'expired' ? 100000 : 40000, mode === 'unrelated' ? 10.1 : 9.91877,
      mode === 'duplicate' ? { providerTimestampMs: first.providerTimestampMs } : { quoteOnly: mode === 'replay' });
    await h.drain();
    assert.equal(h.adapter.latestCalls, ['unrelated', 'duplicate', 'expired', 'replay'].includes(mode) ? 0 : 1);
    assert.equal(h.quoteStore.get('USDNOK').price, mode === 'overtaken' ? 9.95726 : 9.95725);
    assert.equal(h.gateway.recoveryInFlight.size, 0);
  });
}

test('sparse FX never requests a refresh while the session is closed', async t => {
  const h = sparseFx(t);
  h.instrument.tradingSessions = [{ days: [1], open: '09:00', close: '17:00' }];
  await h.gateway.start();
  h.send(0, 9.95725);
  h.send(20000, 9.91877);
  h.send(40000, 9.91877);
  await h.drain();
  assert.equal(h.adapter.latestCalls, 0);
  assert.equal(h.processedTicks.length, 0);
});
