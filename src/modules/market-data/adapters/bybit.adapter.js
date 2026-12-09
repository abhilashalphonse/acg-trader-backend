'use strict';

const EventEmitter = require('events');
const WebSocket = require('ws');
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
function assertSymbol(symbol) {
  if (!ALLOWED.has(symbol)) throw new Error('Unsupported Bybit spot instrument: ' + symbol);
}
function normalizeTicker(row, timestamp, symbol) {
  if (row?.symbol !== symbol || !ALLOWED.has(symbol)) return null;
  const price = positive(row.lastPrice), providerTimestampMs = positive(timestamp);
  if (price == null || providerTimestampMs == null || providerTimestampMs > Date.now() + 5000) return null;
  const bid = positive(row.bid1Price), ask = positive(row.ask1Price);
  return { providerSymbol: symbol, price,
    bid: bid != null && ask != null && bid <= ask ? bid : null,
    ask: bid != null && ask != null && bid <= ask ? ask : null,
    providerTimestampMs, dayVolume: volume(row.volume24h), source: 'bybit' };
}

class BybitAdapter extends EventEmitter {
  constructor({ wsUrl = 'wss://stream.bybit.com/v5/public/spot', apiBase = 'https://api.bybit.com',
    fetchImpl = globalThis.fetch, WebSocketImpl = WebSocket, httpTimeoutMs = 10000 } = {}) {
    super();
    Object.assign(this, { wsUrl, apiBase, fetchImpl, WebSocketImpl, httpTimeoutMs });
    this.providerName = 'bybit';
    this.subscriptions = new Set();
    this.socket = null;
    this.retry = 0;
    this.stopping = true;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
  }

  start(items = []) {
    this.stopping = false;
    this.subscriptions = new Set();
    const fails = [];
    for (const item of items) {
      // No aliasing, USD/USDT substitution, or derivatives in this pilot.
      if (item.symbol === item.providerSymbol && ALLOWED.has(item.symbol)) this.subscriptions.add(item.symbol);
      else fails.push({ symbol: item.providerSymbol, message: 'Not an explicitly supported Bybit spot pair' });
    }
    if (fails.length) this.emit('subscription-status', {provider:'bybit', status:'error', fails});
    if (this.subscriptions.size) this.connect();
  }

  state(state) { this.emit('connection', {provider:'bybit', state, timestamp:Date.now()}); }

  connect() {
    if (this.stopping || this.socket) return;
    this.state('CONNECTING');
    const socket = new this.WebSocketImpl(this.wsUrl, { handshakeTimeout: 10000 });
    this.socket = socket;
    let lastMessage = Date.now();
    socket.on('open', () => {
      if (this.stopping || this.socket !== socket) return;
      lastMessage = Date.now();
      socket.send(JSON.stringify({op:'subscribe', args:[...this.subscriptions].map(s => 'tickers.' + s)}));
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
        this.emit('subscription-status', {provider:'bybit',status:'error',fails:[...this.subscriptions].map(symbol=>({symbol,message:'Bybit subscription rejected'}))});
        this.emit('adapter-error', new Error('Bybit subscription rejected'));
        socket.terminate();
        return;
      }
      if (packet.op === 'subscribe' && packet.success === true) {
        this.retry = 0;
        this.state('LIVE');
        this.emit('subscription-status', {provider:'bybit',status:'ok',success:[...this.subscriptions]});
        return;
      }
      if (packet.type !== 'snapshot' || typeof packet.topic !== 'string' || !packet.topic.startsWith('tickers.')) return;
      const symbol = packet.topic.slice(8);
      if (!this.subscriptions.has(symbol)) return;
      const quote = normalizeTicker(packet.data, packet.ts, symbol);
      if (quote) this.emit('price', {symbol, ...quote});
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
    url.search = new URLSearchParams({category:'spot', ...params}).toString();
    const response = await this.fetchImpl(url, {signal:AbortSignal.timeout(this.httpTimeoutMs)});
    const body = await response.json();
    if (!response.ok || body?.retCode !== 0 || !Array.isArray(body?.result?.list)) throw new Error('Bybit market request failed');
    return body;
  }

  async fetchLatestPrice({ providerSymbol }) {
    assertSymbol(providerSymbol);
    const body = await this.request('/v5/market/tickers', {symbol:providerSymbol});
    const quote = normalizeTicker(body.result.list.find(row => row.symbol === providerSymbol), body.time, providerSymbol);
    if (!quote) throw new Error('Invalid Bybit ticker');
    return {...quote, source:'bybit-rest'};
  }

  supportsHistory(timeframe) { return Object.hasOwn(INTERVALS, timeframe); }

  async fetchHistorical({providerSymbol, timeframe, limit = 160, beforeMs = null}) {
    assertSymbol(providerSymbol);
    if (!this.supportsHistory(timeframe)) return [];
    const count = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 160)));
    const params = {symbol:providerSymbol, interval:INTERVALS[timeframe], limit:String(count)};
    if (positive(beforeMs) != null) params.end = String(Math.trunc(Number(beforeMs)) - 1);
    const body = await this.request('/v5/market/kline', params);
    if (body.result.symbol !== providerSymbol || body.result.category !== 'spot') throw new Error('Bybit history identity mismatch');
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
