'use strict';

const EventEmitter = require('events');
const { env } = require('../../config/env');
const { logger } = require('../../infrastructure/logger/logger');
const { InstrumentRegistry } = require('./instrument-registry');
const { QuoteStore } = require('./quote-store');
const { CandleEngine } = require('./candle-engine');
const { ClosedCandleReconciler } = require('./closed-candle-reconciler');
const { Mt5HistoryAudit } = require('./mt5-history-audit');
const { TwelveDataAdapter } = require('./adapters/twelve-data.adapter');
const { AccelpixAdapter } = require('./adapters/accelpix.adapter');
const { Mt5Adapter } = require('./adapters/mt5.adapter');
const { MultiProviderAdapter } = require('./adapters/multi-provider.adapter');
const { MarketGateway } = require('./market-gateway');
const { MarketHistoryService } = require('./history.service');
const { DayChangeService } = require('./day-change.service');
const { createMarketWebSocketServer } = require('../../realtime/market-ws-server');
const { ACG_INSTRUMENT_CATALOG } = require('../instruments/instrument-catalog');
const { ACG_INDIA_PILOT_CATALOG } = require('../instruments/india-pilot-catalog');

function createMarketRuntime() {
  const eventBus = new EventEmitter();
  eventBus.setMaxListeners(0);
  const includeIndiaPilot = env.market.indiaEnabled && env.market.provider === 'multi' && env.instrumentCatalogAutoSeed;
  const catalogUniverse = includeIndiaPilot
    ? [...ACG_INSTRUMENT_CATALOG, ...ACG_INDIA_PILOT_CATALOG]
    : ACG_INSTRUMENT_CATALOG;
  const pausedIndiaSymbols = new Set(ACG_INDIA_PILOT_CATALOG.map(item => item.symbol));
  const mt5Only = env.market.provider === 'mt5';
  const symbols = (env.market.useCatalogUniverse
    ? catalogUniverse.filter(item => item.chartEnabled && item.status === 'ACTIVE').map(item => item.symbol)
    : env.market.symbols).filter(symbol => (env.market.indiaEnabled || !pausedIndiaSymbols.has(symbol)) &&
      (!mt5Only || env.mt5.symbolMap.has(symbol)));
  if (env.market.enabled && mt5Only && !symbols.length) throw new Error('MT5-only market universe has no mapped catalog symbols');
  const instrumentRegistry = new InstrumentRegistry({ symbols: symbols, defaultMaxQuoteAgeMs: env.market.defaultMaxQuoteAgeMs, mt5SymbolMap: env.mt5.symbolMap, logger });
  const quoteStore = new QuoteStore();
  const providers = {};
  if (!mt5Only) {
    providers['twelve-data'] = new TwelveDataAdapter({ ...env.twelveData, logger });
    providers['twelve-data'].providerName = 'twelve-data';
  }
  if (env.market.provider === 'multi' && env.market.indiaEnabled) providers.accelpix = new AccelpixAdapter({ ...env.accelpix, logger });
  if (env.mt5.symbolMap.size) providers.mt5 = new Mt5Adapter({ ...env.mt5 });
  // Keep the per-provider status and recovery event path for MT5-only mode.
  const adapter = mt5Only || Object.keys(providers).length > 1
    ? new MultiProviderAdapter({ adapters: providers, logger }) : providers['twelve-data'];
  const candleEngine = new CandleEngine({ eventBus, timeframes: env.market.candleTimeframes, persistTimeframes: env.market.persistTimeframes, flushIntervalMs: env.market.candleFlushIntervalMs, maxSyntheticGapBars: env.market.maxSyntheticGapBars, instrumentRegistry, logger });
  const historyService = new MarketHistoryService({ adapter, instrumentRegistry, persistTimeframes: env.market.persistTimeframes, logger });
  const invalidateHistory = (symbol, timeframe) => historyService.invalidateSeries(symbol, timeframe);
  const closedCandleReconciler = new ClosedCandleReconciler({
    eventBus, adapter, instrumentRegistry, candleEngine, logger,
    requestIntervalMs: env.market.closedCandleRequestIntervalMs,
    mt5IntervalMs: env.market.mt5CandleRequestIntervalMs,
    invalidateHistory,
    audit: providers.mt5 ? new Mt5HistoryAudit({ adapter, instrumentRegistry, candleEngine, invalidateHistory, logger }) : null,
  });
  const dayChangeService = new DayChangeService({ adapter, instrumentRegistry, quoteStore, eventBus, logger });
  const gateway = new MarketGateway({
    adapter,
    instrumentRegistry,
    quoteStore,
    candleEngine,
    eventBus,
    dayChangeService,
    symbols: symbols,
    staleCheckMs: env.market.staleCheckMs,
    logger,
    // Any history cached before/during a provider outage can be incomplete.
    // Clear it before clients receive the recovered gateway status so their
    // forced history reconciliation fetches authoritative missing OHLC.
    onStreamRecovered: () => {
      historyService.clearCache();
      dayChangeService.invalidate?.();
      candleEngine.invalidateHydration?.();
    },
  });
  async function hydrateCandleState(symbol, timeframe) {
    const token = candleEngine.beginHydration?.(symbol, timeframe);
    if (!token || token.skipped) return candleEngine.getCurrent(symbol, timeframe);

    try {
      const page = await historyService.getCandlePage({
        symbol,
        timeframe,
        limit: 2,
        beforeMs: null,
      });
      if (token.owner) {
        candleEngine.completeHydration?.(token, page.candles[page.candles.length - 1] || null, page.candles);
      } else {
        await candleEngine.waitForHydration?.(token);
      }
      return candleEngine.getCurrent(symbol, timeframe);
    } catch (error) {
      if (token.owner) candleEngine.abortHydration?.(token);
      throw error;
    }
  }

  let wsServer = null;
  let started = false;

  return {
    enabled: env.market.enabled,
    symbols: symbols,
    timeframes: env.market.candleTimeframes,
    persistTimeframes: env.market.persistTimeframes,
    quoteStore,
    candleEngine,
    instrumentRegistry,
    eventBus,
    historyService,
    dayChangeService,
    retainPriority(symbol) { return gateway.retainPriority(symbol); },
    releasePriority(symbol) { return gateway.releasePriority(symbol); },
    priorityCount(symbol) { return gateway.priorityCount(symbol); },
    ensureFreshQuote(symbol, options) { return gateway.ensureFreshQuote(symbol, options); },
    hydrateCandle(symbol, timeframe) { return hydrateCandleState(symbol, timeframe); },
    async start() {
      if (started) return;
      if (!env.market.enabled) {
        started = true;
        logger.warn('Market Gateway is disabled by configuration');
        return;
      }
      if (env.market.closedCandleReconciliationEnabled) closedCandleReconciler.start();
      try { await gateway.start(); }
      catch (error) { await closedCandleReconciler.stop(); throw error; }
      started = true;
      logger.info({ symbols: symbols, timeframes: env.market.candleTimeframes }, 'ACG Market Gateway started');
    },
    attachWebSocket(server, authService, tradingRuntime) {
      if (wsServer) return wsServer;
      wsServer = createMarketWebSocketServer({ server, runtime: this, tradingRuntime, authService, path: env.market.wsPath, corsOrigins: env.corsOrigins, isProduction: env.isProduction, pingIntervalMs: env.market.wsPingIntervalMs, maxBufferBytes: env.market.wsMaxBufferBytes, quoteCoalesceMs: env.market.wsQuoteCoalesceMs, valuationCoalesceMs: env.market.wsValuationCoalesceMs, logger });
      return wsServer;
    },
    async stop() {
      await closedCandleReconciler.stop();
      if (wsServer) { await wsServer.close(); wsServer = null; }
      if (env.market.enabled && started) await gateway.stop();
      started = false;
    },
    health() {
      const websocket = wsServer?.health?.() || { clients: 0, accountSubscriptions: 0, path: env.market.wsPath };
      const historyCache = historyService.cacheStats?.() || null;
      if (!env.market.enabled) return { enabled: false, state: 'DISABLED', symbols: symbols, websocket, historyCache };
      return { enabled: true, ...gateway.status(), websocket, historyCache, closedCandleReconciliation: closedCandleReconciler.status() };
    },
  };
}

module.exports = { createMarketRuntime };
