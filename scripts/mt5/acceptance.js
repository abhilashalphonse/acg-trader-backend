'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const mongoose = require('mongoose');
const { WebSocket } = require('ws');
const { AuthService } = require('../../src/modules/auth/auth.service');
const { Tenant } = require('../../src/modules/tenancy/tenant.model');
const { Instrument } = require('../../src/modules/instruments/instrument.model');
const { Deal } = require('../../src/modules/trading/deal.model');
const { Position } = require('../../src/modules/trading/position.model');
const { AccountControlService } = require('../../src/modules/trading/account-control.service');

const uri = process.env.MONGODB_URI || '';
assert.match(uri, /^mongodb:\/\/acg-mt5-pilot-mongo:27017\/acg_mt5_acceptance_\d+\?replicaSet=acg-mt5$/);
assert.equal(process.env.MARKET_PROVIDER, 'mt5');
assert.equal(process.env.PLATFORM_EVENTS_ENABLED, 'false');
assert.equal(process.env.TWELVE_DATA_API_KEY, undefined);
const port = Number(process.env.MT5_ACCEPTANCE_PORT || 4101);
assert.ok(Number.isInteger(port) && port >= 4101 && port <= 4199, 'Isolated acceptance port required');
const host = `http://127.0.0.1:${port}`;
const symbols = ['EURUSD', 'XAUUSD', 'US500', 'BTCUSD'];

async function request(path, status, { token, body } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(host + path, { method: body ? 'POST' : 'GET', headers,
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const data = await response.json();
  assert.equal(response.status, status, `${path} ${response.status}: ${data.error?.code || data.code || ''}`);
  return data;
}

async function streamAndHistory(token) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, ['acg-trader', `auth.${token}`]);
  const events = new Map(symbols.map(symbol => [symbol, []]));
  let subscription;
  socket.on('message', raw => {
    const message = JSON.parse(raw);
    if (message.type === 'subscription.status') subscription = message.data;
    if (message.type === 'market.tick' && message.data.source === 'mt5' && !message.data.isStale) {
      events.get(message.data.symbol)?.push(message.data);
    }
  });
  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
    socket.send(JSON.stringify({ action: 'subscribe', params: { ticks: symbols } }));
    for (let attempt = 0; attempt < 30 && (!subscription || !events.get('EURUSD').length); attempt += 1) await delay(100);
    assert.deepEqual(subscription?.accepted?.ticks, symbols);
    assert.ok(events.get('EURUSD').length, 'WebSocket did not receive a baseline tick');
    const requestedAt = Date.now();
    const week = 7 * 86400000;
    const report = await Promise.all(Array.from({ length: 5 }, (_, page) => Promise.all(symbols.map(symbol => {
      const before = requestedAt - (page + 1) * week - requestedAt % 997;
      return request(`/v1/market/candles?symbol=${symbol}&timeframe=1w&limit=35&before=${before}`, 200);
    }))));
    const results = report[0];
    const finishedAt = Date.now();
    for (const result of results) {
      assert.ok(result.candles.length >= 12, `Weekly history for ${result.symbol}`);
      assert.ok(result.candles.some(bar => bar.complete && bar.provider === 'mt5'));
      const earlier = await request(`/v1/market/candles?symbol=${result.symbol}&timeframe=1m&limit=5`, 200);
      const page = await request(`/v1/market/candles?symbol=${result.symbol}&timeframe=1m&limit=5&before=${earlier.pagination.nextBefore}`, 200);
      assert.equal(earlier.candles.length, 5);
      assert.equal(page.candles.length, 5);
      assert.ok(page.candles.every(bar => bar.openTimeMs < earlier.pagination.nextBefore));
    }
    const overlap = [...events.values()].flat().filter(tick => tick.receivedAtMs >= requestedAt && tick.receivedAtMs <= finishedAt).length;
    assert.ok(overlap > 0, 'Live tick delivery stalled for the entire concurrent history workload');
    await delay(3500);
    assert.deepEqual(subscription?.accepted?.ticks, symbols);
    for (const [symbol, series] of events) {
      assert.ok(series.length, `${symbol} WebSocket quotes`);
      assert.ok(series.every((tick, i) => !i || tick.sequence > series[i - 1].sequence));
      assert.ok(series.every(tick => Math.abs(tick.receivedAtMs - tick.providerTimestampMs) < 5000));
      for (const tick of series) {
        assert.equal(tick.pricingModel, 'MT5_NATIVE');
        assert.equal(tick.isSyntheticSpread, false);
        assert.ok(Number.isFinite(tick.bid) && tick.bid > 0 && tick.ask >= tick.bid);
        assert.ok(Number.isFinite(tick.spreadPoints) && Number.isFinite(tick.providerSpreadPoints));
        assert.ok(Math.abs(tick.spreadPoints - tick.providerSpreadPoints) < 1e-7);
        if (symbol === 'EURUSD') assert.equal(tick.price, tick.bid, 'Bid-based EURUSD chart price');
      }
    }
    console.log(JSON.stringify({ weeklyBars: Object.fromEntries(results.map(result => [result.symbol, result.candles.length])), liveTicksDuringHistory: overlap,
      historyWallMs: finishedAt - requestedAt, websocketTicks: Object.fromEntries([...events].map(([key, rows]) => [key, rows.length])) }));
  } finally {
    socket.close();
  }
}

async function main() {
  await mongoose.connect(uri);
  const auth = new AuthService();
  let token;
  try {
    const suffix = randomBytes(6).toString('hex');
    const tenant = await Tenant.create({ name: 'MT5 execution acceptance', slug: `mt5-execution-${suffix}` });
    const provision = await new AccountControlService().provision({ tenantId: tenant.id, externalRef: suffix,
      ownerExternalRef: suffix, accountType: 'DEMO', currency: 'USD', initialBalance: '10000000', leverage: 100 });
    const accountId = String(provision.account.id);
    const password = `${randomBytes(20).toString('hex')}Aa1!`;
    await auth.createNativeCredential({ tenantId: tenant.id, accountId, login: suffix, password });
    ({ accessToken: token } = await request('/v1/auth/login', 200, { body: { tenant: tenant.slug, login: suffix, password } }));
    assert.ok(token);

    if (process.argv.includes('--stale')) {
      const { error } = await request('/v1/trading/orders/market', 503, { token, body: {
        accountId, clientOrderId: `stale-${suffix}`, symbol: 'EURUSD', side: 'BUY', volume: '0.01',
      } });
      assert.equal(error?.code, 'QUOTE_STALE');
      assert.equal(await Deal.countDocuments({ accountId }), 0);
      console.log(JSON.stringify({ staleMarketOrderRejected: error.code }));
      return;
    }

    if (!process.argv.includes('--trade-only')) await streamAndHistory(token);
    for (const [index, symbol] of symbols.entries()) {
      const instrument = await Instrument.findOne({ symbol }).lean();
      const command = { accountId, clientOrderId: `open-${suffix}-${symbol}`, symbol,
        side: index % 2 ? 'SELL' : 'BUY', volume: instrument.minVolume.toString() };
      const open = await request('/v1/trading/orders/market', 201, { token, body: command });
      const replay = await request('/v1/trading/orders/market', 200, { token, body: command });
      assert.equal(replay.position.id, open.position.id);
      assert.equal(replay.idempotentReplay, true);
      await request(`/v1/trading/positions/${open.position.id}/close`, 201, { token,
        body: { accountId, clientOrderId: `close-${suffix}-${symbol}` } });
      const deals = await Deal.find({ accountId, symbol }).lean();
      assert.equal(deals.length, 2);
      assert.ok(deals.every(deal => deal.quoteSource === 'mt5' && Number(deal.price.toString()) > 0));
      const tickSize = Number(instrument.tickSize.toString());
      for (const deal of deals) {
        assert.equal(deal.pricingModel, 'MT5_NATIVE');
        assert.equal(Number(deal.liquidityAdjustmentPoints.toString()), 0);
        const bid = Number(deal.executionBid?.toString());
        const ask = Number(deal.executionAsk?.toString());
        const price = Number(deal.price.toString());
        assert.ok(Number.isFinite(bid) && bid > 0 && ask >= bid);
        assert.ok(Math.abs(price - (deal.side === 'BUY' ? ask : bid)) < Math.max(tickSize * 1e-6, 1e-12));
        const spread = Number(deal.spreadPoints?.toString());
        const providerSpread = Number(deal.providerSpreadPoints?.toString());
        assert.ok(Number.isFinite(spread) && Number.isFinite(providerSpread));
        assert.ok(Math.abs(spread - providerSpread) < 1e-7);
      }
      assert.equal((await Position.findById(open.position.id)).status, 'CLOSED');
      console.log(JSON.stringify({ symbol, marketOpen: command.side, idempotentReplay: true, marketClose: true, deals: deals.length, source: 'mt5' }));
    }
  } finally {
    if (token) await auth.revokeSession({ accessToken: token });
    await mongoose.disconnect();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
