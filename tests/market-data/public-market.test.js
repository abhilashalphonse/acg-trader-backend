'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {EventEmitter}=require('node:events');
const {createPublicMarketRouter,publicQuote,publicCandle}=require('../../src/modules/market-data/public-market.routes');
const real={symbol:'EURUSD',timeframe:'1m',openTimeMs:1700000000000,closeTimeMs:1700000060000,open:1.1,high:1.2,low:1.0,close:1.15,synthetic:false,provider:'mt5',providerSymbol:'PRIVATE',accountId:'PRIVATE'};
test('public market serialization strips internal fields and synthetic bars',()=>{
 assert.equal(publicCandle({...real,synthetic:true}),null);
 assert.equal(publicCandle({...real,source:'SYNTHETIC'}),null);
 assert.equal(publicCandle(real).close,1.15);
 assert.equal(publicCandle({...real,provider:'twelve-data'}),null);
 assert.equal(publicQuote({symbol:'EURUSD',last:1.1,source:'twelve-data'}),null);
 assert.equal(publicCandle(real).providerSymbol,undefined);
 assert.equal(publicQuote({symbol:'EURUSD',last:1.1,source:'mt5',providerTimestampMs:1700000000000,accountId:'PRIVATE'}).accountId,undefined);
});
test('public market is opt-in and only serves allowed MT5 display data',async()=>{
 const bus=new EventEmitter();
 const runtime={enabled:true,symbols:['EURUSD','BTCUSD'],timeframes:['1m'],eventBus:bus,
 instrumentRegistry:{get:s=>({symbol:s,configured:true,provider:'mt5',chartEnabled:true,status:'ACTIVE',name:s,timezone:'UTC',tradingSessions:[],providerSymbol:'PRIVATE'})},
 quoteStore:{get:s=>({symbol:s,last:1.1,source:'mt5',providerTimestampMs:1700000000000,providerSymbol:'PRIVATE'})},
 candleEngine:{getCurrent:()=>real,getLastClosed:()=>null},
 historyService:{getCandlePage:async()=>({candles:[real,{...real,openTimeMs:1700000060000,synthetic:true}],hasMore:false,nextBefore:null})}};
 const app=express();app.use('/off',createPublicMarketRouter(runtime,{}));
 app.use('/on',createPublicMarketRouter(runtime,{ACG_PUBLIC_MARKET_DATA_ENABLED:'true',ACG_PUBLIC_MARKET_SYMBOLS:'EURUSD'}));
 app.use((err,req,res,next)=>res.status(err.statusCode||500).json({error:{code:err.code}}));
 const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 const url='http://127.0.0.1:'+server.address().port;
 const controller=new AbortController();
 try{
  assert.equal((await fetch(url+'/off/catalog')).status,503);
  const catalog=await (await fetch(url+'/on/catalog')).json();
  assert.deepEqual(catalog.instruments.map(x=>x.symbol),['EURUSD']);
  assert.equal(catalog.instruments[0].executionEnabled,false);
  assert.equal(catalog.instruments[0].providerSymbol,undefined);
  assert.equal((await fetch(url+'/on/quote/refresh',{method:'POST'})).status,404);
  assert.equal((await fetch(url+'/on/candles?symbol=BTCUSD&timeframe=1m')).status,404);
  assert.equal((await fetch(url+'/on/stream?symbol=EURUSD&timeframe=1m&watch=BTCUSD')).status,400);
  const history=await (await fetch(url+'/on/candles?symbol=EURUSD&timeframe=1m')).json();
  assert.equal(history.candles.length,1);assert.equal(history.candles[0].providerSymbol,undefined);
  const response=await fetch(url+'/on/stream?symbol=EURUSD&timeframe=1m',{signal:controller.signal});
  assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/text\/event-stream/);
  const reader=response.body.getReader();
  let output='';
  for(let i=0;i<5&&!output.includes('market.candle.update');i++)output+=Buffer.from((await reader.read()).value).toString();
  assert.match(output,/market.quote/);assert.match(output,/market.candle.update/);assert.doesNotMatch(output,/PRIVATE/);
  assert.equal(bus.listenerCount('trading.account.updated'),0);
  assert.equal(bus.listenerCount('market.quote'),1);
  controller.abort();
  for(let i=0;i<50&&bus.listenerCount('market.quote');i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(bus.listenerCount('market.quote'),0);
 }finally{controller.abort();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
