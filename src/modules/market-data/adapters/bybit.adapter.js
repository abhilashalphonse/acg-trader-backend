'use strict';

const EventEmitter = require('events');
const WebSocket = require('ws');
const { REFERENCE_MAPPINGS } = require('../bybit-reference-mappings');
const { TIMEFRAME_MS, candleBucketOpenTimeMs } = require('../market.constants');

const INTERVALS = Object.freeze({ '1m':'1', '5m':'5', '15m':'15', '30m':'30', '1h':'60', '4h':'240', '1d':'D', '1w':'W' });
const ALLOWED = new Set(['BTCUSDT','ETHUSDT','SOLUSDT','XRPUSDT']);
function positive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function volume(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function permitted(symbol, category) {
  return category === 'spot' ? ALLOWED.has(symbol) : Object.values(REFERENCE_MAPPINGS).some(x => x.category === category && x.providerSymbol === symbol);
}
function assertSymbol(symbol, category) {
  if (!permitted(symbol, category)) throw new Error('Unsupported Bybit instrument: ' + symbol);
}
function normalizeTicker(row, timestamp, symbol, category = 'spot') {
  if (row?.symbol !== symbol || !permitted(symbol, category)) return null;
  const price = positive(row.lastPrice), providerTimestampMs = positive(timestamp);
  if (price == null || providerTimestampMs == null || providerTimestampMs > Date.now() + 5000) return null;
  const bid = positive(row.bid1Price), ask = positive(row.ask1Price);
  return { providerSymbol: symbol, price,
    bid: bid != null && ask != null && bid <= ask ? bid : null,
    ask: bid != null && ask != null && bid <= ask ? ask : null,
    providerTimestampMs, dayVolume: volume(row.volume24h), source: 'bybit' };
}

class BybitAdapter extends EventEmitter {
  constructor({ category = 'spot', wsUrl = 'wss://stream.bybit.com/v5/public/' + category, apiBase = 'https://api.bybit.com',
    fetchImpl = globalThis.fetch, WebSocketImpl = WebSocket, httpTimeoutMs = 10000 } = {}) {
    super();
    Object.assign(this, { category, wsUrl, apiBase, fetchImpl, WebSocketImpl, httpTimeoutMs });
    this.providerName = category === 'spot' ? 'bybit' : 'bybit-' + category;
    this.canonicalSymbols = new Map();
    this.subscriptions = new Set();
    this.socket = null;
    this.retry = 0;
    this.stopping = true;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
  }

  async start(items = []) {
    this.stopping = false;
    this.subscriptions = new Set();
    this.canonicalSymbols.clear();
    const fails = [];
    for (const item of items) {
      const mapping = REFERENCE_MAPPINGS[item.symbol];
      const valid = this.category === 'spot'
        ? item.symbol === item.providerSymbol && ALLOWED.has(item.symbol)
        : mapping?.category === this.category && mapping.providerSymbol === item.providerSymbol;
      if (!valid) { fails.push({symbol:item.providerSymbol,message:'Unapproved Bybit mapping'}); continue; }
      if (this.category !== 'spot') {
        try {
          const info = await this.request('/v5/market/instruments-info', {symbol:item.providerSymbol});
          const row = info.result.list.find(x => x.symbol === item.providerSymbol);
          if (!row || row.status !== 'Trading' || row.contractType !== (this.category === 'inverse' ? 'InversePerpetual' : 'LinearPerpetual')) throw new Error('Instrument is not an active perpetual');
        } catch (error) {
          const detail = Number.isInteger(error?.statusCode) ? `HTTP ${error.statusCode}` : Number.isInteger(error?.retCode) ? `retCode ${error.retCode}` : 'metadata unavailable';
          fails.push({symbol:item.providerSymbol,message:'Bybit instrument verification failed: ' + detail});
          this.emit('adapter-error', Object.assign(new Error('Bybit metadata check failed: ' + detail), {provider:this.providerName, code:'BYBIT_METADATA_UNAVAILABLE', statusCode:error?.statusCode}));
          continue;
        }
      }
      this.subscriptions.add(item.providerSymbol);
      this.canonicalSymbols.set(item.providerSymbol,item.symbol);
    }
    if (fails.length) this.emit('subscription-status', {provider:this.providerName, status:'error', fails});
    if (this.subscriptions.size) this.connect();
    else this.state('ERROR');
  }

  state(state) { this.emit('connection', {provider:this.providerName, state, timestamp:Date.now()}); }

  connect() {
    if (this.stopping || this.socket) return;
    this.state('CONNECTING');
    const socket = new this.WebSocketImpl(this.wsUrl, { handshakeTimeout: 10000 });
    this.socket = socket;
    let lastMessage = Date.now();
    const snapshots = new Map();
    const sequences = new Map();
    const bookTimes = new Map();
    socket.on('open', () => {
      if (this.stopping || this.socket !== socket) return;
      lastMessage = Date.now();
      socket.send(JSON.stringify({op:'subscribe', args:[...this.subscriptions].flatMap(s => this.category === 'spot' ? ['tickers.' + s] : ['tickers.' + s, 'orderbook.1.' + s])}));
      this.heartbeatTimer = setInterval(() => {
        if (this.socket !== socket || this.stopping) return;
        if (Date.now() - lastMessage > 45000) return socket.terminate();
        if (socket.readyState === 1) socket.send(JSON.stringify({op:'ping'}));
      }, 20000);
      this.heartbeatTimer.unref?.();
    });
    socket.on('message', raw => {
      if (this.stopping || this.socket !== socket) return;
      let packet;
      try { packet = JSON.parse(String(raw)); } catch { return; }
      lastMessage = Date.now();
      if (packet.op === 'subscribe' && packet.success === false) {
        this.emit('subscription-status', {provider:this.providerName,status:'error',fails:[...this.subscriptions].map(symbol=>({symbol,message:'Bybit subscription rejected'}))});
        this.emit('adapter-error', new Error('Bybit subscription rejected'));
        socket.terminate();
        return;
      }
      if (packet.op === 'subscribe' && packet.success === true) {
        this.retry = 0;
        this.state('LIVE');
        this.emit('subscription-status', {provider:this.providerName,status:'ok',success:[...this.subscriptions]});
        return;
      }
      // Level-one snapshots reconfirm the complete BBO even when unchanged.
      // Only a new, fresh book snapshot may refresh a derivative execution quote.
      if (this.category !== 'spot' && typeof packet.topic === 'string' && packet.topic.startsWith('orderbook.1.')) {
        const symbol = packet.topic.slice('orderbook.1.'.length);
        if (!this.subscriptions.has(symbol) || packet.type !== 'snapshot' || packet.data?.s !== symbol) return;
        const ts = positive(packet.ts);
        const age = Date.now() - ts;
        if (ts == null || age < -1000 || age > 5000 || ts <= (bookTimes.get(symbol) ?? -Infinity)) return;
        bookTimes.set(symbol, ts);
        const bid = positive(packet.data.b?.[0]?.[0]), ask = positive(packet.data.a?.[0]?.[0]);
        const bidSize = positive(packet.data.b?.[0]?.[1]), askSize = positive(packet.data.a?.[0]?.[1]);
        if (bid == null || ask == null || bidSize == null || askSize == null || bid > ask) return;
        // ACG's simulated reference is the live BBO midpoint, not a possibly old last trade.
        const price = bid + (ask - bid) / 2;
        this.emit('price', {providerSymbol:symbol, symbol:this.canonicalSymbols.get(symbol),
          price, bid, ask, providerTimestampMs:ts, dayVolume:volume(snapshots.get(symbol)?.volume24h), source:this.providerName});
        return;
      }
      if (!['snapshot','delta'].includes(packet.type) || typeof packet.topic !== 'string' || !packet.topic.startsWith('tickers.')) return;
      const symbol = packet.topic.slice(8);
      if (!this.subscriptions.has(symbol)) return;
      if (!packet.data || typeof packet.data !== 'object' || (packet.data.symbol && packet.data.symbol !== symbol)) return;
      if (this.category === 'spot' && packet.type !== 'snapshot') return;
      const previous = snapshots.get(symbol);
      if (packet.type === 'delta' && !previous) return;
      const seq = Number(packet.cs);
      if (packet.type === 'delta' && Number.isFinite(seq) && seq < (sequences.get(symbol) ?? -Infinity)) return;
      const row = packet.type === 'snapshot' ? packet.data : {...previous,...packet.data};
      snapshots.set(symbol,row);
      if (Number.isFinite(seq)) sequences.set(symbol,seq);
      // Tickers supply derivative statistics only; their timestamps cannot refresh BBO.
      if (this.category !== 'spot') return;
      const quote = normalizeTicker(row, packet.ts, symbol, this.category);
      if (!quote) return;
      this.emit('price', {...quote, symbol:this.canonicalSymbols.get(symbol), source:this.providerName});
    });
    socket.on('error', error => {
      if (!this.stopping && this.socket === socket) this.emit('adapter-error', error);
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      clearInterval(this.heartbeatTimer);
      if (this.stopping) return;
      this.state('DISCONNECTED');
      const delay = Math.min(30000, 1000 * 2 ** Math.min(this.retry++, 5));
      this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
      this.reconnectTimer.unref?.();
    });
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeatTimer);
    this.reconnectTimer = this.heartbeatTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) socket.terminate();
    this.state('STOPPED');
  }

  async request(path, params) {
    const url = new URL(path, this.apiBase);
    url.search = new URLSearchParams({category:this.category, ...params}).toString();
    const response = await this.fetchImpl(url, {signal:AbortSignal.timeout(this.httpTimeoutMs)});
    if (!response.ok) throw Object.assign(new Error('Bybit market HTTP request rejected'), {statusCode:response.status});
    const body = await response.json();
    if (body?.retCode !== 0 || !Array.isArray(body?.result?.list)) throw Object.assign(new Error('Bybit market response rejected'), {retCode:body?.retCode});
    return body;
  }

  async fetchLatestPrice({ providerSymbol }) {
    assertSymbol(providerSymbol, this.category);
    // Derivative REST response time is not an exchange quote timestamp.
    if (this.category !== 'spot') throw new Error('Executable reference requires live WebSocket quote');
    const body = await this.request('/v5/market/tickers', {symbol:providerSymbol});
    const quote = normalizeTicker(body.result.list.find(row => row.symbol === providerSymbol), body.time, providerSymbol);
    if (!quote) throw new Error('Invalid Bybit ticker');
    return {...quote, source:'bybit-rest'};
  }

  supportsHistory(timeframe) { return Object.hasOwn(INTERVALS, timeframe); }

  async fetchHistorical({providerSymbol, timeframe, limit = 160, beforeMs = null}) {
    assertSymbol(providerSymbol, this.category);
    if (!this.supportsHistory(timeframe)) return [];
    const count = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 160)));
    const params = {symbol:providerSymbol, interval:INTERVALS[timeframe], limit:String(count)};
    if (positive(beforeMs) != null) params.end = String(Math.trunc(Number(beforeMs)) - 1);
    const body = await this.request('/v5/market/kline', params);
    if (body.result.symbol !== providerSymbol || body.result.category !== this.category) throw new Error('Bybit history identity mismatch');
    const now = Date.now(), step = TIMEFRAME_MS[timeframe], bars = new Map();
    for (const row of body.result.list) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const [time, open, high, low, close] = row.slice(0,5).map(positive);
      if ([time,open,high,low,close].includes(null) || high < Math.max(open,close) || low > Math.min(open,close) || high < low) continue;
      if (time > now || candleBucketOpenTimeMs(time,timeframe) !== time || (beforeMs != null && time >= Number(beforeMs))) continue;
      bars.set(time,{openTimeMs:time,closeTimeMs:time+step,open,high,low,close,providerVolume:volume(row[5]),complete:time+step<=now});
    }
    return [...bars.values()].sort((a,b)=>a.openTimeMs-b.openTimeMs).slice(-count);
  }
}

module.exports = { BybitAdapter, normalizeTicker };
