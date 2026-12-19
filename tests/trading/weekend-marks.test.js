'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { WeekendMarks } = require('../../src/modules/trading/weekend-marks');
const { ValuationEngine } = require('../../src/modules/trading/valuation-engine');
const { CurrencyConversionEngine } = require('../../src/modules/trading/currency-conversion-engine');
const { planMarketOpen, planMarketClose } = require('../../src/modules/trading/execution-planner');
const { planPendingOrder } = require('../../src/modules/trading/pending-order-planner');
const { calculatePositionStopRiskAmount } = require('../../src/modules/trading/firm-risk-policy');
const { rankStopOutPositions, shouldTriggerStopOut, evaluateChallengePrecedence } = require('../../src/modules/trading/margin-stop-out-engine');
const { puPrimeSessionProfile } = require('../../src/modules/instruments/mt5-session-profiles');
const { instantAccountFields } = require('./fixtures/instant-risk');

const now = Date.parse('2026-12-19T10:00:00Z');
const friday = Date.parse('2026-12-18T21:56:59.245Z');
const crypto = { symbol: 'BTCUSD', status: 'ACTIVE', assetClass: 'CRYPTO', executionEnabled: true,
  tickSize: '0.01', minVolume: '0.01', volumeStep: '0.01', maxVolume: '1000', contractSize: '1',
  defaultLeverage: 2, commissionRate: '0.0002', quoteCurrency: 'USD', maxQuoteAgeMs: 5000 };
const gold = { _id: 'p', accountId: 'a', status: 'OPEN', symbol: 'XAUUSD', side: 'BUY', contractSize: '100',
  entryPrice: '2001', openVolume: '1', margin: '400', quoteCurrency: 'USD' };
const fx = { ...gold, _id: 'f', symbol: 'AUDNZD', entryPrice: '1.201', quoteCurrency: 'NZD', contractSize: '100000', margin: '250' };
const btc = { ...gold, _id: 'b', symbol: 'BTCUSD', entryPrice: '46000', contractSize: '1', margin: '230', openVolume: '0.01' };
const price = (symbol, bid, ask) => ({ symbol, providerSymbol: symbol + '.s', source: 'mt5-rest', isStale: true,
  isSyntheticSpread: false, pricingModel: 'MT5_NATIVE', spreadSource: 'PROVIDER_BOOK', providerTimestampMs: friday,
  receivedAtMs: now, bid, ask, sequence: 123 });

function fixture(positions = [gold]) {
  const account = { _id: 'a', financialRevision: 7, currency: 'USD', tradingEnabled: true, status: 'ACTIVE', leverage: 100,
    riskDayKey: '2026-12-19', riskPolicy: { dailyLoss: { limit: '300' }, maxLoss: { limit: '600' } },
    state: { balance: '10000', initialBalance: '10000', dailyStartEquity: '10000' } };
  const quotes = new Map([price('XAUUSD',2000,2000.5), price('AUDNZD',1.2,1.2002), price('NZDUSD',0.53,0.54),
    { ...price('BTCUSD',45860.89,45877.84), isStale: false, providerTimestampMs: now }].map(q => [q.symbol,q]));
  const registry = new Map([...quotes.keys()].map(symbol => [symbol, {
    symbol, configured: true, provider: 'mt5', providerSymbol: symbol + '.s', status: 'ACTIVE',
    assetClass: symbol === 'XAUUSD' ? 'METAL' : symbol === 'BTCUSD' ? 'CRYPTO' : 'FOREX',
    ...puPrimeSessionProfile(symbol === 'XAUUSD' ? symbol : 'EURUSD', symbol === 'XAUUSD' ? 'XAUUSD.s' : 'EURUSD.s'),
  }]));
  const weekendMarks = new WeekendMarks({ quoteStore: quotes, instrumentRegistry: registry });
  const currencyConverter = new CurrencyConversionEngine({ quoteStore: quotes });
  const closingConverter = new CurrencyConversionEngine({ quoteStore: quotes, weekendMarks });
  const engine = new ValuationEngine({ eventBus: new EventEmitter(), quoteStore: quotes, currencyConverter, closingConverter,
    positionModel: { find: () => ({ lean: async () => positions }) }, accountModel: { find: () => ({ lean: async () => [account] }) } });
  const buy = (options = {}) => planMarketOpen({ account, instrument: crypto, quote: quotes.get('BTCUSD'),
    side: 'BUY', volume: '0.01', nowMs: now, ...options });
  return { account, engine, quotes, registry, weekendMarks, currencyConverter, buy };
}
async function setup(t, positions, prepare = () => {}) {
  t.mock.method(Date, 'now', () => now);
  const f = fixture(positions);
  prepare(f);
  await f.engine.start();
  t.after(() => f.engine.stop());
  f.project = () => f.engine.overlayAccountDocument(f.account, { requireLive: true });
  return f;
}

const indices = [
  ['US100','NAS100.s','USD'], ['US30','DJ30.s','USD'], ['US500','SP500.s','USD'],
  ['US2000','US2000.s','USD'], ['GER40','GER40.s','EUR'], ['AUS200','SPI200.s','AUD'],
  ['JPN225','Nikkei225.s','JPY'],
];
function indexPosition(symbol, overrides = {}) {
  const currency = indices.find(row => row[0] === symbol)[2];
  return { ...gold, _id:symbol, symbol, quoteCurrency:currency, contractSize:'1',
    openVolume:currency === 'JPY' ? '15000' : '100', ...overrides };
}
function loadIndexBooks({ registry, quotes }) {
  for (const [symbol, providerSymbol, quoteCurrency] of indices) {
    registry.set(symbol, { symbol, configured:true, provider:'mt5', providerSymbol, quoteCurrency,
      assetClass:'INDEX', status:'ACTIVE', executionEnabled:true, timezone:'UTC', tradingSessions:[],
      ...puPrimeSessionProfile(symbol,providerSymbol) });
    const time = symbol === 'GER40' ? '20:59:59' : '21:59:59';
    quotes.set(symbol, { ...price(symbol,2000,2002), providerSymbol,
      providerTimestampMs:Date.parse('2026-12-18T' + time + 'Z'), sessionOpen:false });
  }
  for (const q of [price('AUDUSD',0.64,0.65),price('EURUSD',1.06,1.07),price('USDJPY',150,151)]) {
    quotes.set(q.symbol,q);
    registry.set(q.symbol,{ ...registry.get('AUDNZD'),symbol:q.symbol,providerSymbol:q.providerSymbol });
  }
}

for (const [symbol,,currency] of indices) {
  test(symbol + ' keeps both sides of index P&L and margin in USD during weekend crypto trading', async t => {
    const long = indexPosition(symbol);
    const short = indexPosition(symbol, { _id:'short', side:'SELL', entryPrice:'2003',
      openVolume:currency === 'JPY' ? '15100' : '100' });
    const { account, engine, buy, project, quotes, registry } = await setup(t,[long,short],loadIndexBooks);
    const value = project();
    assert.deepEqual(value.weekendCloseSymbols,[symbol]);
    assert.equal(value.usedMargin,'800');
    const net = currency === 'USD' || currency === 'JPY' ? '0' : '-1';
    assert.equal(value.floatingPnl,net);
    assert.equal(value.freeMargin, String(9200 + Number(net)));
    assert.equal(engine.getPositionSnapshot(symbol).valuationStatus,'STALE');
    assert.equal(buy().projectedAccountState.usedMargin,'1029.3892');
    assert.doesNotThrow(() => buy({side:'SELL'}));
    assert.throws(() => buy({volume:'1'}),{code:'INSUFFICIENT_MARGIN'});
    assert.throws(() => buy({instrument:registry.get(symbol),quote:quotes.get(symbol)}),{code:'WEEKEND_CRYPTO_ONLY'});
    assert.throws(() => buy({quote:{...quotes.get('BTCUSD'),isStale:true}}),{code:'QUOTE_STALE'});
    if (currency !== 'USD') {
      quotes.delete(currency === 'JPY' ? 'USDJPY' : currency + 'USD');
      assert.throws(project,{code:'ACCOUNT_VALUATION_NOT_LIVE'});
    }
    assert.equal(account.state.usedMargin,'800');
  });
}

test('margin limits stay in force even when free cash would cover the crypto order', async t => {
  const { project, account, buy, engine } = await setup(t,[indexPosition('US500',{margin:'4800'})],loadIndexBooks);
  assert.equal(project().freeMargin,'5100');
  account.riskPolicy.maxMarginUsagePercent = '50';
  assert.throws(() => buy(), {code:'MAX_MARGIN_USAGE'});
  delete account.riskPolicy.maxMarginUsagePercent;
  Object.assign(account,instantAccountFields('2026-12-19',{originalAllocation:'10000'}));
  assert.throws(() => buy(), {code:'MAX_MARGIN_USAGE'});
  engine.replaceAccountState(account,[indexPosition('US500',{margin:'4700'})]);
  project();
  assert.doesNotThrow(() => buy());
});

test('Sunday FX restart requires a fresh conversion before the index itself reopens', async t => {
  const { project, quotes, engine } = await setup(t,[indexPosition('GER40')],loadIndexBooks);
  assert.equal(project().floatingPnl,'-107');
  const sunday = Date.parse('2026-12-20T22:00:00Z');
  Date.now.mock.mockImplementation(() => sunday);
  assert.throws(project,{code:'ACCOUNT_VALUATION_NOT_LIVE'});
  const euro = { ...quotes.get('EURUSD'),bid:1.07,ask:1.08,isStale:false,providerTimestampMs:sunday,receivedAtMs:sunday };
  quotes.set('EURUSD',euro);
  engine.eventBus.emit('market.tick',euro);
  assert.equal(project().floatingPnl,'-108');
  const monday = Date.parse('2026-12-21T00:15:00Z');
  Date.now.mock.mockImplementation(() => monday);
  quotes.set('EURUSD',{...euro,receivedAtMs:monday,providerTimestampMs:monday});
  assert.throws(project,{code:'ACCOUNT_VALUATION_NOT_LIVE'});
  const dax = { ...quotes.get('GER40'),bid:1999,isStale:false,sessionOpen:true,providerTimestampMs:monday,receivedAtMs:monday };
  quotes.set('GER40',dax);
  engine.eventBus.emit('market.tick',dax);
  assert.equal(project().floatingPnl,'-216');
  assert.equal(project().weekendCloseSymbols,undefined);
});

test('index loss, spread and fees are enforced at both challenge floors and Instant risk thresholds', async t => {
  const { project, account, buy, engine } = await setup(t,[indexPosition('US100')],loadIndexBooks);
  account.state.balance = '9800.27';
  project();
  assert.doesNotThrow(() => buy());
  account.state.balance = '9800.26';
  project();
  assert.throws(() => buy(), {code:'DAILY_LOSS_LIMIT_REACHED'});
  account.state.dailyStartEquity = '9500';
  account.state.balance = '9500.26';
  project();
  assert.throws(() => buy(), {code:'MAX_LOSS_LIMIT_REACHED'});
  Object.assign(account,instantAccountFields('2026-12-19',{originalAllocation:'10000'}));
  assert.throws(() => buy(), {code:'MAX_LOSS_LIMIT_REACHED'});
  account.state.balance = '10000';
  account.state.dailyStartEquity = '10000';
  engine.replaceAccountState(account,[indexPosition('US100',{entryPrice:'2003'})]);
  project();
  assert.throws(() => buy(), {code:'FLOATING_LOSS_LIMIT_REACHED'});
});

test('stop-out values indices, gold and FX but can only select live crypto for liquidation', async t => {
  const positions = [indexPosition('GER40',{margin:'20000'}),gold,fx,btc];
  const { project, account, engine, quotes, weekendMarks } = await setup(t,positions,loadIndexBooks);
  const value = project();
  assert.equal(value.usedMargin,'20880');
  assert.equal(value.floatingPnl,'-262.3911');
  assert.equal(shouldTriggerStopOut(value),true);
  assert.deepEqual(rankStopOutPositions({positions,account,quoteStore:quotes,weekendMarks,nowMs:now}).map(p=>p.symbol),['BTCUSD']);
  quotes.get('BTCUSD').bid = 40000;
  engine.eventBus.emit('market.tick',quotes.get('BTCUSD'));
  assert.equal(evaluateChallengePrecedence(account,{...project(),valuedAtMs:now}).breached,true);
});

test('unverified books, missing prices and early session reopens fail closed', async t => {
  const { quotes, registry, project } = await setup(t,[indexPosition('US100')],loadIndexBooks);
  const q = quotes.get('US100'), i = registry.get('US100');
  for (const change of [{source:'cache'},{providerSymbol:'US100.s'},{isSyntheticSpread:true},{bid:0},{ask:1800},
    {providerTimestampMs:q.providerTimestampMs-60000},{providerTimestampMs:q.providerTimestampMs-7*86400000},
    {providerTimestampMs:q.providerTimestampMs+1000}]) {
    quotes.set('US100',{...q,...change});
    assert.throws(project,{code:'ACCOUNT_VALUATION_NOT_LIVE'});
  }
  quotes.delete('US100');
  assert.throws(project,{code:'ACCOUNT_VALUATION_NOT_LIVE'});
  quotes.set('US100',q);
  for (const change of [{executionEnabled:false},{status:'HALTED'},{tradingHolidays:['2026-12-18']},
    {sessionOverrides:[{date:'2026-12-19',sessions:[{days:[6],open:'01:00',close:'02:00'}]}]}]) {
    registry.set('US100',{...i,...change});
    assert.throws(project,{code:'ACCOUNT_VALUATION_NOT_LIVE'});
  }
});

test('Friday close expires at actual reopening, including DST and the longer GER40 summer weekend', () => {
  const f = fixture();
  loadIndexBooks(f);
  for (const [symbol] of indices) {
    const ger = symbol === 'GER40';
    const q = f.quotes.get(symbol);
    for (const [date,close,sunday,open,monday] of [
      ['2026-07-17',21,'2026-07-19',22,'2026-07-20'],
      ['2026-12-18',22,'2026-12-20',23,'2026-12-21'],
      ['2026-03-06',22,'2026-03-08',22,'2026-03-09'],
      ['2026-10-30',21,'2026-11-01',23,'2026-11-02'],
    ]) {
      const end = Date.parse(date+'T'+(close-Number(ger))+':00Z');
      const start = Date.parse(ger ? monday+'T00:15Z' : sunday+'T'+open+':00Z');
      q.providerTimestampMs = end-1000;
      assert.equal(f.weekendMarks.get(symbol,end-1),null);
      assert.equal(f.weekendMarks.get(symbol,end),q);
      assert.equal(f.weekendMarks.get(symbol,start-1),q);
      assert.equal(f.weekendMarks.get(symbol,start),null);
    }
  }
});

test('Friday gold and cross FX keep exact bid/ask P&L, used margin and fees through a BTC entry', async t => {
  const { engine, project, buy, account, quotes, currencyConverter } = await setup(t, [gold, fx]);
  const v = project();
  assert.deepEqual(v.weekendCloseSymbols, ['AUDNZD','XAUUSD']);
  assert.equal(v.floatingPnl, '-154');
  assert.equal(v.usedMargin, '650');
  assert.equal(v.freeMargin, '9196');
  assert.equal(calculatePositionStopRiskAmount({ account, position:{ ...fx, stopLoss:'1.2' }, nowMs:now }), '54');
  assert.equal(engine.getPositionSnapshot('p').valuationStatus, 'STALE');
  assert.equal(engine.valueAccountState(account, [gold,fx]).valuation.freeMargin, '9196');
  assert.throws(() => currencyConverter.convert('1','NZD','USD'), { code: 'ACCOUNT_CURRENCY_CONVERSION_UNAVAILABLE' });
  const plan = buy();
  assert.equal(plan.requiredMargin, '229.3892');
  assert.equal(plan.commission, '0.09175568');
  assert.equal(plan.projectedAccountState.freeMargin, '8966.34954432');
  assert.throws(() => buy({ volume: '1' }), { code: 'INSUFFICIENT_MARGIN' });
  assert.throws(() => buy({ quote: { ...quotes.get('BTCUSD'), isStale: true } }), { code: 'QUOTE_STALE' });
  const delayed = { ...quotes.get('BTCUSD'), providerTimestampMs: friday };
  assert.throws(() => buy({ quote: delayed }), { code: 'QUOTE_STALE' });
  const pending = { account, instrument:crypto, type:'LIMIT', side:'BUY', volume:'0.01', limitPrice:'45000', nowMs:now };
  assert.throws(() => planPendingOrder({ ...pending, quote:delayed }), { code:'QUOTE_STALE' });
  assert.doesNotThrow(() => planPendingOrder({ ...pending, quote:quotes.get('BTCUSD') }));
  assert.throws(() => buy({ instrument: { ...crypto, assetClass: 'INDEX' } }), { code: 'WEEKEND_CRYPTO_ONLY' });
  assert.throws(() => planMarketClose({ account, instrument: { ...crypto, ...puPrimeSessionProfile('XAUUSD','XAUUSD.s'), symbol: 'XAUUSD' },
    quote: quotes.get('XAUUSD'), position: gold, nowMs: now }), { code: 'QUOTE_STALE' });
  assert.equal(quotes.get('XAUUSD').isStale, true);
});

test('short marks use ask, profitable FX conversion uses bid, daily and permanent limits include projected costs', async t => {
  const { project, account, buy } = await setup(t, [{ ...gold, side:'SELL' }, { ...fx, entryPrice:'1.199' }]);
  assert.equal(project().floatingPnl, '103');
  account.state.balance = '9597.2';
  project();
  assert.throws(() => buy(), { code: 'DAILY_LOSS_LIMIT_REACHED' });
  account.state.balance = '9597';
  project();
  assert.throws(() => buy(), { code: 'DAILY_LOSS_LIMIT_REACHED' });
  account.state.dailyStartEquity = '9450';
  account.state.balance = '9297.2';
  project();
  assert.throws(() => buy(), { code: 'MAX_LOSS_LIMIT_REACHED' });
  account.state.balance = '9297';
  project();
  assert.throws(() => buy(), { code: 'MAX_LOSS_LIMIT_REACHED' });
});

test('Instant pause, risk reconciliation, financial revisions and stop-out locks are enforced', async t => {
  const { project, account, buy } = await setup(t);
  project();
  account.marginStopOutState = 'ACTIVE';
  assert.throws(() => buy(), /stop-out/);
  account.marginStopOutState = 'NONE';
  Object.assign(account, instantAccountFields('2026-12-19', { originalAllocation: '10000', dailyPausedRiskDayKey:'2026-12-19' }));
  assert.throws(() => buy(), { code: 'INSTANT_DAILY_LOSS_PAUSED' });
  account.riskSequence = 1;
  assert.throws(() => buy(), { code: 'RISK_STATE_UNRESOLVED' });
  account.financialRevision++;
  assert.throws(project, { code: 'STALE_VALUATION_REVISION' });
});

test('mixed stop-out counts all margin, selects only live BTC, and challenge breach takes precedence', async t => {
  const positions = [{ ...gold, margin: '20000' }, btc];
  const { project, quotes, weekendMarks, account, engine } = await setup(t, positions);
  const v = project();
  assert.equal(v.usedMargin, '20230');
  assert.equal(shouldTriggerStopOut(v), true);
  const rank = () => rankStopOutPositions({ positions, account, quoteStore: quotes, weekendMarks, nowMs: now });
  assert.deepEqual(rank().map(p => p.symbol), ['BTCUSD']);
  quotes.get('BTCUSD').bid = 25000;
  engine.eventBus.emit('market.tick', quotes.get('BTCUSD'));
  const loss = project();
  assert.equal(loss.floatingPnl, '-310');
  assert.equal(evaluateChallengePrecedence(account, { ...loss, valuedAtMs: now }).breached, true);
  quotes.get('BTCUSD').isStale = true;
  engine.eventBus.emit('market.quote', quotes.get('BTCUSD'));
  assert.throws(project, { code: 'ACCOUNT_VALUATION_NOT_LIVE' });
  assert.throws(rank, { code: 'STOP_OUT_POSITION_VALUATION_UNAVAILABLE' });
});

test('missing conversion, bad price, prior week, outage and Sunday reopening never unlock crypto', async t => {
  const { quotes, project, weekendMarks } = await setup(t,[fx]);
  const q = quotes.get('NZDUSD');
  for (const change of [{ bid:0 }, { ask:0.1 }, { isSyntheticSpread:true }, { providerSymbol:'OTHER' }, { source:'cache' },
    { providerTimestampMs:friday - 60000 }, { providerTimestampMs:friday - 7*86400000 }, { providerTimestampMs:now }]) {
    quotes.set(q.symbol, { ...q,...change });
    assert.throws(project, { code: 'ACCOUNT_VALUATION_NOT_LIVE' });
  }
  quotes.delete(q.symbol);
  assert.throws(project, { code: 'ACCOUNT_VALUATION_NOT_LIVE' });
  quotes.set(q.symbol,q);
  assert.equal(project().freeMargin,'9696');
  assert.equal(weekendMarks.get('AUDNZD',friday+5),null);
  Date.now.mock.mockImplementation(() => Date.parse('2026-12-20T22:00:00Z'));
  assert.throws(project, { code: 'ACCOUNT_VALUATION_NOT_LIVE' });
});

test('summer hours, gold Sunday reopen and holidays follow the instrument calendar', () => {
  const { quotes, weekendMarks, registry } = fixture();
  const tick = Date.parse('2026-07-10T20:56:59Z');
  quotes.get('XAUUSD').providerTimestampMs = tick;
  assert.ok(weekendMarks.get('XAUUSD', Date.parse('2026-07-12T21:59:59Z')));
  assert.equal(weekendMarks.get('XAUUSD', Date.parse('2026-07-12T22:00:00Z')),null);
  registry.set('XAUUSD',{ ...registry.get('XAUUSD'),tradingHolidays:['2026-07-10'] });
  assert.equal(weekendMarks.get('XAUUSD', tick+3600000),null);
});

test('empty weekend cache recovers the conversion leg without a client selecting it, and releases it once', async t => {
  t.mock.method(Date, 'now', () => now);
  const { engine, quotes, account } = fixture([fx,{ ...fx,_id:'f2' }]);
  const book = new Map(quotes);
  quotes.clear();
  const retained = [], released = [];
  engine.marketPriority = {
    retain(symbol) {
      retained.push(symbol);
      if (book.has(symbol)) setImmediate(() => {
        quotes.set(symbol, book.get(symbol));
        engine.eventBus.emit('market.quote', book.get(symbol));
      });
    },
    release(symbol) { released.push(symbol); },
  };
  await engine.start();
  t.after(() => engine.stop());
  assert.equal(engine.getAccountSnapshot('a').valuationStatus, 'WAITING');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(engine.getAccountSnapshot('a').valuationStatus, 'LIVE');
  assert.equal(engine.overlayAccountDocument(account,{requireLive:true}).freeMargin, '9392');
  assert.equal(retained.filter(s => s === 'NZDUSD').length,1);
  engine.replaceAccountState(account,[]);
  await engine.stop();
  assert.deepEqual(retained.sort(),released.sort());
});
