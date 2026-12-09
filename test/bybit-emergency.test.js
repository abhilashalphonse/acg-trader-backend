'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const { BybitAdapter, normalizeTicker } = require('../src/modules/market-data/adapters/bybit.adapter');
const { ACG_INSTRUMENT_CATALOG, ACG_BYBIT_PILOT_CATALOG } = require('../src/modules/instruments/instrument-catalog');

test('pilot catalog keeps original USD execution catalog unchanged and uses separate chart-only symbols', () => {
  assert.equal(ACG_INSTRUMENT_CATALOG.length,300);
  for (const spec of ACG_BYBIT_PILOT_CATALOG) {
    assert.equal(spec.executionEnabled,false);
    assert.equal(spec.quoteCurrency,'USDT');
    assert.equal(spec.providerMappings.bybit,spec.symbol);
    assert.equal(ACG_INSTRUMENT_CATALOG.some(x=>x.symbol===spec.symbol),false);
  }
});
test('spot tick normalization rejects wrong symbol, missing price and invalid time', () => {
  const now=Date.now();
  const row={symbol:'BTCUSDT',lastPrice:'100',volume24h:'12'};
  assert.equal(normalizeTicker(row,now,'BTCUSD'),null);
  assert.equal(normalizeTicker({...row,lastPrice:'0'},now,'BTCUSDT'),null);
  assert.equal(normalizeTicker(row,null,'BTCUSDT'),null);
  assert.equal(normalizeTicker(row,now+60000,'BTCUSDT'),null);
  const tick=normalizeTicker(row,now,'BTCUSDT');
  assert.equal(tick.price,100);
  assert.equal(tick.bid,null);
  assert.equal(tick.ask,null);
  assert.equal(tick.providerTimestampMs,now);
});
class FakeSocket extends EventEmitter {
  constructor() {super(); this.sent=[]; this.readyState=1; FakeSocket.last=this;}
  send(s){this.sent.push(JSON.parse(s));}
  terminate(){this.emit('close');}
}
test('socket only subscribes to identity-matched USDT spot and never emits a USD alias', async () => {
  const adapter=new BybitAdapter({WebSocketImpl:FakeSocket});
  const ticks=[], statuses=[];
  adapter.on('price',x=>ticks.push(x));
  adapter.on('subscription-status',x=>statuses.push(x));
  adapter.start([{symbol:'BTCUSD',providerSymbol:'BTCUSDT'}, {symbol:'ETHUSDT',providerSymbol:'ETHUSDT'}]);
  const socket=FakeSocket.last;
  socket.emit('open');
  assert.deepEqual(socket.sent[0],{op:'subscribe',args:['tickers.ETHUSDT']});
  assert.equal(statuses[0].fails.length,1);
  socket.emit('message',JSON.stringify({op:'subscribe',success:true}));
  const now=Date.now();
  socket.emit('message',JSON.stringify({topic:'tickers.BTCUSDT',type:'snapshot',ts:now,data:{symbol:'BTCUSDT',lastPrice:'10'}}));
  socket.emit('message',JSON.stringify({topic:'tickers.ETHUSDT',type:'snapshot',ts:now,data:{symbol:'ETHUSDT',lastPrice:'20'}}));
  assert.equal(ticks.length,1);
  assert.equal(ticks[0].symbol,'ETHUSDT');
  await adapter.stop();
});
test('history validates identity, exclusive cursor, OHLC and ascending order', async () => {
  const now=Math.floor(Date.now()/60000)*60000;
  let requested;
  const adapter=new BybitAdapter({fetchImpl:async url=>{
    requested=url;
    return {ok:true,json:async()=>({retCode:0,result:{symbol:'BTCUSDT',category:'spot',list:[
      [String(now),'10','12','9','11','5'],
      [String(now-60000),'10','12','9','11','5'],
      [String(now-120000),'9','11','8','10','4'],
      [String(now-180000),'10','8','9','11','2']
    ]}})};
  }});
  const bars=await adapter.fetchHistorical({providerSymbol:'BTCUSDT',timeframe:'1m',beforeMs:now,limit:10});
  assert.equal(requested.searchParams.get('category'),'spot');
  assert.equal(requested.searchParams.get('end'),String(now-1));
  assert.deepEqual(bars.map(x=>x.openTimeMs),[now-120000,now-60000]);
  assert.equal(bars[0].providerVolume,4);
  await assert.rejects(adapter.fetchLatestPrice({providerSymbol:'BTCUSD'}),/Unsupported/);
});

const { resolveReferenceMapping } = require('../src/modules/market-data/bybit-reference-mappings');
test('reference cutover requires explicit canonical symbol approval and asset class', () => {
  assert.equal(resolveReferenceMapping('EURUSD','FOREX',new Set()),null);
  assert.equal(resolveReferenceMapping('EURUSD','CRYPTO',new Set(['EURUSD'])),null);
  assert.deepEqual(resolveReferenceMapping('EURUSD','FOREX',new Set(['EURUSD'])),{category:'linear',providerSymbol:'EURUSDUSDT',assetClass:'FOREX'});
  assert.equal(resolveReferenceMapping('USDCHF','FOREX',new Set(['USDCHF'])),null);
});
test('linear reference requires fresh complete BBO snapshots and accepts unchanged update IDs', async () => {
  const adapter=new BybitAdapter({category:'linear',WebSocketImpl:FakeSocket,fetchImpl:async url=>{
    assert.equal(url.pathname,'/v5/market/instruments-info');
    assert.equal(url.searchParams.get('category'),'linear');
    return {ok:true,json:async()=>({retCode:0,result:{list:[{symbol:'EURUSDUSDT',status:'Trading',contractType:'LinearPerpetual'}]}})};
  }});
  const ticks=[];
  adapter.on('price',x=>ticks.push(x));
  await adapter.start([{symbol:'EURUSD',providerSymbol:'EURUSDUSDT'}]);
  const socket=FakeSocket.last;
  socket.emit('open');
  assert.deepEqual(socket.sent[0],{op:'subscribe',args:['tickers.EURUSDUSDT','orderbook.1.EURUSDUSDT']});
  const now=Date.now();
  const send=p=>socket.emit('message',JSON.stringify(p));
  const book=(ts,patch={},type='snapshot')=>send({topic:'orderbook.1.EURUSDUSDT',type,ts,data:{s:'EURUSDUSDT',b:[['1.0999','2']],a:[['1.1001','3']],u:10,...patch}});
  send({topic:'tickers.EURUSDUSDT',type:'snapshot',ts:now,cs:10,data:{symbol:'EURUSDUSDT',lastPrice:'1.1',volume24h:'12'}});
  send({topic:'tickers.EURUSDUSDT',type:'delta',ts:now,cs:10,data:{volume24h:'13'}});
  assert.equal(ticks.length,0);
  book(now-6000);
  book(now-1000,{s:'OTHER'});
  book(now-900,{b:[]});
  book(now-800,{b:[['1.2','2']]});
  book(now-700,{a:[['1.1001','0']]});
  book(now-600,{},'delta');
  book(now-500);
  book(now-400); // same update ID, fresh full snapshot
  book(now-400); // duplicate timestamp
  book(now-450); // out-of-order timestamp
  book(now+6000); // future timestamp
  assert.equal(ticks.length,2);
  assert.equal(ticks[1].symbol,'EURUSD');
  assert.equal(ticks[1].source,'bybit-linear');
  assert.equal(ticks[1].price,1.1);
  assert.equal(ticks[1].dayVolume,13);
  assert.equal(ticks[1].providerTimestampMs,now-400);
  await assert.rejects(adapter.fetchLatestPrice({providerSymbol:'EURUSDUSDT'}),/live WebSocket/);
  await adapter.stop();
});

test('HTTP 403 on reference metadata fails closed with explicit diagnostics', async () => {
  const adapter = new BybitAdapter({category:'inverse',fetchImpl:async()=>({ok:false,status:403,json:async()=>{throw Error('must not parse denied body');}})});
  const errors=[],states=[],subscriptions=[];
  adapter.on('adapter-error',e=>errors.push(e));
  adapter.on('connection',e=>states.push(e.state));
  adapter.on('subscription-status',e=>subscriptions.push(e));
  await adapter.start([{symbol:'BTCUSD',providerSymbol:'BTCUSD'}]);
  assert.equal(adapter.socket,null);
  assert.equal(errors[0].statusCode,403);
  assert.match(subscriptions[0].fails[0].message,/HTTP 403/);
  assert.equal(states.at(-1),'ERROR');
  await adapter.stop();
});
