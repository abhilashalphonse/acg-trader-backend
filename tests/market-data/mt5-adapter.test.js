'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { Mt5Adapter } = require('../../src/modules/market-data/adapters/mt5.adapter');
const { puPrimeSessionProfile } = require('../../src/modules/instruments/mt5-session-profiles');
const { isInstrumentSessionOpen } = require('../../src/modules/instruments/session-calendar');

const subscription = { symbol: 'EURUSD', providerSymbol: 'EURUSD.a' };
const url = 'http://127.0.0.1:8765/';
const historyUrl = 'http://127.0.0.1:8766/';
const token = 'fixture-token-used-only-by-the-adapter-test';

async function waitFor(condition) {
  const deadline = Date.now() + 3000;
  while (!condition() && Date.now() < deadline) await delay(5);
  assert.ok(condition(), 'Timed out waiting for MT5 adapter');
}

test('advances across equal-time ticks and resumes the accepted cursor after disconnect', async t => {
  const timeMs = Date.now() - 30000;
  const tick = { symbol: 'EURUSD.a', price: 1.15, bid: 1.15, ask: 1.1501, timeMs, ordinal: 1 };
  const cursor = { ms: timeMs, seen: 1, offset: 0 };
  let requests = 0;
  let canRecover = false;
  const adapter = new Mt5Adapter({ url, historyUrl, token, pollMs: 1, fetchImpl: async (target, options) => {
    assert.equal(new URL(target).pathname, '/v1/ticks');
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    const [requested] = JSON.parse(options.body).subscriptions;
    assert.equal(requested.symbol, 'EURUSD.a');
    requests += 1;
    if (requests > 2 && !canRecover) return new Response(null, { status: 503 });
    const newTime = Date.now();
    if (canRecover && !requested.cursor) throw new Error('Cursor lost during reconnect');
    if (requests === 2) assert.deepEqual(requested.cursor, cursor);
    const page = requests === 1 ? { ticks: [tick], cursor, more: true }
      : requests === 2 ? { ticks: [{ ...tick, price: 1.15002, ordinal: 2 }], cursor: { ...cursor, seen: 2 } }
        : { ticks: [{ ...tick, timeMs: newTime }], cursor: { ...cursor, ms: newTime } };
    return Response.json({ results: { 'EURUSD.a': page }, unavailable: [], retry: [] });
  } });
  t.after(() => adapter.stop());
  const events = [];
  const states = [];
  adapter.on('connection', event => states.push(event.state));
  adapter.on('price', event => events.push(event));
  adapter.start([subscription]);

  await waitFor(() => states.includes('DISCONNECTED'));
  assert.equal(events.length, 2);
  assert.equal(events[0].quoteOnly, true);
  assert.equal(events[0].providerTimestampMs, timeMs);
  assert.equal(events[1].providerTimestampMs, timeMs);
  assert.equal(events[1].price, 1.15002);
  canRecover = true;
  await waitFor(() => events.length >= 3);
  assert.deepEqual(states, ['CONNECTING', 'LIVE', 'DISCONNECTED', 'LIVE']);
  assert.equal(events[2].quoteOnly, false);
  assert.equal(events[2].symbol, 'EURUSD');
});

test('rejects future-dated quotes and uses UTC hourly bars for broker daily history', async () => {
  const today = Date.UTC(2026, 11, 9);
  const hourMs = 3600000;
  const cursor = today + 24 * hourMs;
  const hourlyBars = [
    { openTimeMs: today, open: 1.15, high: 1.18, low: 1.14, close: 1.17, providerVolume: null },
    { openTimeMs: today + hourMs, open: 1.17, high: 1.20, low: 1.16, close: 1.19, providerVolume: null },
  ];
  let historyRequests = 0;
  const adapter = new Mt5Adapter({ url, historyUrl, token, fetchImpl: async target => {
    const endpoint = new URL(target);
    if (endpoint.pathname.endsWith('/quotes')) {
      return Response.json({ ticks: [{ symbol: 'EURUSD.a', price: 1.15, bid: 1.15, ask: 1.1501, timeMs: Date.now() + 120000 }] });
    }
    assert.equal(endpoint.port, '8766');
    assert.equal(endpoint.searchParams.get('timeframe'), '1h');
    assert.equal(endpoint.searchParams.get('beforeMs'), String(cursor));
    if (++historyRequests === 1) return new Response(null, { status: 503 });
    return Response.json({ bars: hourlyBars });
  } });
  await assert.rejects(adapter.fetchLatestPrice(subscription), /valid quote/);
  assert.deepEqual(await adapter.fetchHistorical({ ...subscription, timeframe: '1d', beforeMs: cursor }), [{
    openTimeMs: today, closeTimeMs: cursor, open: 1.15, high: 1.20, low: 1.14, close: 1.19,
    providerVolume: null, sourceBarCount: 2, canonicalUtc: true,
  }]);
  assert.equal(historyRequests, 2);
});

test('verified PU Prime session starts track New York DST and Friday closes', () => {
  const forex = puPrimeSessionProfile('EURUSD', 'EURUSD.s');
  const index = puPrimeSessionProfile('US500', 'SP500.s');
  const metal = puPrimeSessionProfile('XAUUSD', 'XAUUSD.s');
  const open = (profile, timestamp) => isInstrumentSessionOpen(profile, Date.parse(timestamp));
  assert.equal(open(forex, '2026-10-25T20:59:59Z'), false);
  assert.equal(open(forex, '2026-10-25T21:00:00Z'), true);
  assert.equal(open(forex, '2026-12-06T21:59:59Z'), false);
  assert.equal(open(forex, '2026-12-06T22:00:00Z'), true);
  assert.equal(open(metal, '2026-12-04T21:57:00Z'), false);
  assert.equal(open(index, '2026-12-06T22:59:59Z'), false);
  assert.equal(open(index, '2026-12-06T23:00:00Z'), true);
  assert.equal(puPrimeSessionProfile('US500', 'SP500ft.s'), null);
});
