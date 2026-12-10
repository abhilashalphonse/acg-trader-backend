'use strict';

const express = require('express');
const { AppError } = require('../../shared/errors/app-error');
const { normalizeSymbol } = require('./market.utils');
const { isInstrumentSessionOpen } = require('../instruments/session-calendar');
const { createMarketRouter } = require('./market.routes');

const MAX_PUBLIC_STREAMS = 100;
const MAX_WATCH_SYMBOLS = 30;
const MAX_HISTORY_IN_FLIGHT = 4;
const STREAM_INTERVAL_MS = 250;

// Never pass raw runtime objects or provider/tenant/account metadata to a guest.
function pick(value, keys) {
  return Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
}
function publicQuote(value) {
  if (!value || !['mt5','mt5-rest'].includes(value.source) || !Number.isFinite(Number(value.providerTimestampMs)) || Number(value.providerTimestampMs)<=0 || !Number.isFinite(Number(value.last ?? value.price)) || Number(value.last ?? value.price) <= 0) return null;
  return pick(value, ['symbol','sequence','price','last','bid','ask','mid','spread','timeMs','providerTimestampMs','receivedAtMs','isStale','sessionOpen','change','changePercent','previousClose','dayVolume']);
}
function publicCandle(value) {
  if (!value || !['mt5','mt5-rest'].includes(value.provider) || value.synthetic === true || value.source === 'SYNTHETIC') return null;
  if (!['open','high','low','close'].every(k => Number.isFinite(Number(value[k])) && Number(value[k]) > 0) || (!Number.isFinite(Number(value.openTimeMs)) || Number(value.openTimeMs)<=0)) return null;
  return pick(value, ['symbol','timeframe','time','openTimeMs','closeTimeMs','open','high','low','close','tickCount','providerVolume','displayVolume','volumeSource','volumeMode','complete','synthetic','stateEpoch','stateVersion']);
}

function createPublicMarketRouter(runtime, settings = process.env) {
  const router = express.Router();
  const enabled = settings.ACG_PUBLIC_MARKET_DATA_ENABLED === 'true';
  const approved = new Set(String(settings.ACG_PUBLIC_MARKET_SYMBOLS || '').split(',').map(normalizeSymbol).filter(Boolean));
  const allows = symbol => {
    const row = runtime.instrumentRegistry?.get?.(symbol);
    return enabled && runtime.enabled && approved.has(symbol) && runtime.symbols.includes(symbol)
      && row?.configured === true && row.provider === 'mt5' && row.chartEnabled && row.status === 'ACTIVE';
  };
  const symbols = () => runtime.symbols.filter(allows);
  let histories = 0;
  let streams = 0;
  const policy = { allows, candle:publicCandle, acquireHistory(){
    if (histories >= MAX_HISTORY_IN_FLIGHT) throw new AppError('Public history is busy; retry shortly', {statusCode:429,code:'PUBLIC_HISTORY_BUSY'});
    histories++;
    return () => { histories--; };
  }};
  // Strict GET-only surface. No account session, priority retain, on-demand
  // quote refresh, provider credentials or trading commands are accepted.
  router.use((req,res,next)=>{
    res.setHeader('Cache-Control','no-store');
    if (!enabled || !runtime.enabled || !symbols().length) return res.status(503).json({error:{code:'PUBLIC_MARKET_DISABLED',message:'Public market access is not enabled'}});
    if (req.method !== 'GET' || !['/catalog','/candles','/stream'].includes(req.path)) return res.status(404).json({error:{code:'PUBLIC_ROUTE_NOT_FOUND',message:'Not found'}});
    return next();
  });
  router.get('/catalog', (_req,res)=>{
    const now=Date.now();
    const instruments=symbols().map(symbol=>{
      const row=runtime.instrumentRegistry.get(symbol);
      return {...pick(row,['symbol','displaySymbol','name','assetClass','baseCurrency','quoteCurrency','digits','tickSize','pipSize','tradingSessions','tradingHolidays','sessionOverrides','timezone','maxQuoteAgeMs','softQuoteAgeMs']),
        sessionOpen:isInstrumentSessionOpen(row,now),executionEnabled:false};
    });
    res.json({instruments,timeframes:runtime.timeframes,asOf:new Date(now).toISOString()});
  });
  router.get('/stream',(req,res)=>{
    const symbol=normalizeSymbol(req.query.symbol);
    const timeframe=String(req.query.timeframe||'').toLowerCase();
    const watch=[...new Set([symbol,...String(req.query.watch||'').split(',').map(normalizeSymbol).filter(Boolean)])];
    if(!allows(symbol)||!runtime.timeframes.includes(timeframe)||watch.length>MAX_WATCH_SYMBOLS||watch.some(s=>!allows(s)))return res.status(400).json({error:{code:'INVALID_PUBLIC_SUBSCRIPTION',message:'Invalid public market subscription'}});
    if(streams>=MAX_PUBLIC_STREAMS)return res.status(429).json({error:{code:'PUBLIC_STREAM_LIMIT',message:'Public stream capacity reached'}});
    streams++;
    const selected=new Set(watch);
    const pending=new Map();
    let closed=false;
    const cleanups=[];
    let flushTimer,heartbeatTimer;
    const cleanup=()=>{
      if(closed)return;
      closed=true;streams--;
      clearInterval(flushTimer);clearInterval(heartbeatTimer);
      for(const [event,listener] of cleanups)runtime.eventBus.off(event,listener);
      pending.clear();
    };
    const write=data=>{
      if(closed||res.destroyed)return false;
      if(!res.write(data)){cleanup();res.destroy();return false;}
      return true;
    };
    const send=(type,data)=>data&&write('data: '+JSON.stringify({type,data})+'\n\n');
    const on=(event,listener)=>{runtime.eventBus.on(event,listener);cleanups.push([event,listener]);};
    res.on('close',cleanup);
    res.on('error',cleanup);
    res.setHeader('Content-Type','text/event-stream; charset=utf-8');
    res.setHeader('X-Accel-Buffering','no');
    res.setHeader('Cache-Control','no-store, no-transform');
    res.flushHeaders();
    send('connection.ready',{symbol,timeframe});
    for(const s of watch)send('market.quote',publicQuote(runtime.quoteStore.get(s)));
    const matches=c=>c?.symbol===symbol&&c.timeframe===timeframe;
    send('market.candle.update',publicCandle(runtime.candleEngine.getCurrent(symbol,timeframe)));
    on('market.status',status=>{if(status?.state==='STOPPED'){cleanup();res.end();}});
    on('market.quote',quote=>{if(selected.has(quote?.symbol))pending.set('q:'+quote.symbol,['market.quote',publicQuote(quote)]);});
    on('market.candle.update',c=>{if(matches(c))pending.set('c',['market.candle.update',publicCandle(c)]);});
    for(const type of ['market.candle.closed','market.candle.corrected'])on(type,c=>{
      if(matches(c)){pending.delete('c');send(type,publicCandle(c));}
    });
    flushTimer=setInterval(()=>{for(const [type,data] of pending.values()){if(data&&!send(type,data))break;}pending.clear();},STREAM_INTERVAL_MS);
    heartbeatTimer=setInterval(()=>write(': keepalive\n\n'),15_000);
    flushTimer.unref?.();heartbeatTimer.unref?.();
    if(closed){clearInterval(flushTimer);clearInterval(heartbeatTimer);for(const [event,listener] of cleanups)runtime.eventBus.off(event,listener);}
  });
  router.use(createMarketRouter(runtime,null,policy));
  return router;
}

module.exports={createPublicMarketRouter,publicQuote,publicCandle};
