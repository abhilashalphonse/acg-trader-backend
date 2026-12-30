'use strict';
const twoStep = require('./two-step-exposure');

const mongoose = require('mongoose');
const { AppError } = require('../../shared/errors/app-error');
const { addDecimal, subtractDecimal } = require('../../shared/decimal/decimal');
const { TradingAccount } = require('../accounts/trading-account.model');
const { Position } = require('./position.model');
const { isInstantProduct } = require('./instant-execution-policy');
const { WEEKEND_MARKED } = require('./weekend-marks');
const {
  calculatePositionValuation,
  aggregateAccountValuation,
  normalizePosition,
} = require('./valuation-calculator');

class ValuationEngine {
  constructor({
    eventBus,
    quoteStore,
    currencyConverter = null,
    closingConverter = null,
    marketPriority = null,
    logger,
    accountModel = TradingAccount,
    positionModel = Position,
  }) {
    this.eventBus = eventBus;
    this.quoteStore = quoteStore;
    this.currencyConverter = currencyConverter;
    this.closingConverter = closingConverter;
    this.markedSymbols = new Set();
    this.marketPriority = marketPriority;
    this.logger = logger;
    this.accountModel = accountModel;
    this.positionModel = positionModel;

    this.positions = new Map();
    this.positionValuations = new Map();
    this.accountBases = new Map();
    this.exposureAlerts = new Set();
    this.accountValuations = new Map();
    this.positionsBySymbol = new Map();
    this.positionsByAccount = new Map();
    this.accountsByConversionSymbol = new Map();
    this.conversionSymbolsByAccount = new Map();
    this.sequence = 0;
    this.started = false;
    this.pendingAccountRevalues = new Set();
    this.accountRevalueScheduled = false;

    this.onTick = quote => this.#safeEvent('market.tick', () => this.#handleQuote(quote));
    this.onStaleQuote = quote => { if (quote?.isStale) this.#safeEvent('market.quote', () => this.#handleQuote(quote)); };
    this.onPositionOpened = position => this.#safeEvent('trading.position.opened', () => this.#upsertPosition(position));
    this.onPositionUpdated = position => this.#safeEvent('trading.position.updated', () => this.#upsertPosition(position));
    this.onPositionClosed = position => this.#safeEvent('trading.position.closed', () => this.#removePosition(position));
    this.onAccountUpdated = account => this.#safeEvent('trading.account.updated', () => this.#upsertAccount(account));
  }

  async start() {
    if (this.started) return;
    this.started = true;
    this.#attachListeners();
    try {
      const openPositions = await this.positionModel.find({ status: 'OPEN' }).lean();
      const accountIds = [...new Set(openPositions.map(position => String(position.accountId)))];
      const accounts = accountIds.length ? await this.accountModel.find({ _id: mongoose.trusted({ $in: accountIds }) }).lean() : [];
      for (const account of accounts) this.#storeAccountBase(account);
      for (const position of openPositions) this.#storePosition(position);
      for (const position of openPositions) this.#revaluePosition(String(position._id), this.quoteStore.get(position.symbol), false);
      for (const accountId of accountIds) this.#recalculateAccount(accountId, false);
      if (this.closingConverter) {
        this.markTimer = setInterval(() => this.#safeEvent('weekend.marks', () => this.#refreshMarks()), 1000);
        this.markTimer.unref?.();
      }
      this.logger?.info({ openPositions: this.positions.size, accounts: this.accountBases.size }, 'Realtime valuation engine recovered');
    } catch (error) {
      this.#detachListeners();
      this.started = false;
      throw error;
    }
  }

  async stop() {
    clearInterval(this.markTimer);
    this.markedSymbols.clear();
    if (!this.started) return;
    this.#detachListeners();
    this.started = false;
    for (const position of this.positions.values()) this.marketPriority?.release?.(position.symbol);
    for (const symbols of this.conversionSymbolsByAccount.values()) {
      for (const symbol of symbols) this.marketPriority?.release?.(symbol);
    }
    this.positions.clear();
    this.positionValuations.clear();
    this.accountBases.clear();
    this.exposureAlerts.clear();
    this.accountValuations.clear();
    this.positionsBySymbol.clear();
    this.positionsByAccount.clear();
    this.accountsByConversionSymbol.clear();
    this.conversionSymbolsByAccount.clear();
    this.pendingAccountRevalues.clear();
    this.accountRevalueScheduled = false;
  }

  scheduleAccountRevalue(accountId) {
    const key = String(accountId || '');
    if (!key || !this.started) return;
    this.pendingAccountRevalues.add(key);
    if (this.accountRevalueScheduled) return;
    this.accountRevalueScheduled = true;
    queueMicrotask(() => {
      this.accountRevalueScheduled = false;
      const pending = [...this.pendingAccountRevalues];
      this.pendingAccountRevalues.clear();
      for (const id of pending) {
        this.#safeEvent('valuation.account.revalue', () => this.#recalculateAccount(id, true));
      }
    });
  }

  health() {
    const statuses = { LIVE: 0, STALE: 0, WAITING: 0 };
    for (const valuation of this.accountValuations.values()) statuses[valuation.valuationStatus] = (statuses[valuation.valuationStatus] || 0) + 1;
    const weekendMarkedAccounts = [...this.accountValuations.values()].filter(v => v.weekendCloseSymbols?.length).length;
    return { started: this.started, openPositions: this.positions.size, accounts: this.accountValuations.size, statuses, weekendMarkedAccounts };
  }

  getPositionSnapshot(positionId) {
    const snapshot = this.positionValuations.get(String(positionId));
    return snapshot ? clone(snapshot) : null;
  }

  getAccountSnapshot(accountId) {
    const snapshot = this.accountValuations.get(String(accountId));
    return snapshot ? clone(snapshot) : null;
  }

  async getOrLoadAccountSnapshot(accountId) {
    const key = String(accountId || '');
    const account = await this.accountModel.findById(key).lean();
    if (!account) return null;
    await this.ensureAccountRevision(account);
    return this.getAccountSnapshot(key);
  }

  valueAccountState(account, positions) {
    // Value a consistent database read without replacing live execution caches.
    // In particular, a delayed reconnect snapshot must not restore an older SL/order state.
    const valuedAtMs = Date.now();
    const positionValuations = positions.map(position => ({
      ...calculatePositionValuation({ position, quote: this.quoteStore.get(position.symbol) }),
      sequence: ++this.sequence, valuedAtMs,
    }));
    return {
      positionValuations,
      valuation: {
        ...aggregateAccountValuation({ account: normalizeAccount(account), positionValuations, currencyConverter: this.currencyConverter, closingConverter: this.closingConverter, nowMs: valuedAtMs }),
        financialRevision: Number(account.financialRevision || 0), sequence: ++this.sequence, valuedAtMs,
      },
    };
  }

  async ensureAccountRevision(account, { session = null } = {}) {
    const key = String(account?._id || account?.id || '');
    if (!key) return;
    const base = this.accountBases.get(key);
    if (base && Number(base.financialRevision || 0) === Number(account.financialRevision || 0)) return;
    let query = this.positionModel.find({ accountId: key, status: 'OPEN' });
    if (session) query = query.session(session);
    const positions = await query.lean();
    if (!session) {
      // Outside an execution transaction, bracket the position read with the account revision.
      const current = await this.accountModel.findById(key).lean();
      if (!current || Number(current.financialRevision || 0) !== Number(account.financialRevision || 0)) {
        throw new AppError('Account changed while reloading valuation', { statusCode: 409, code: 'STALE_VALUATION_REVISION' });
      }
    }
    this.replaceAccountState(account, positions);
  }

  replaceAccountState(account, positions) {
    const key = String(account?._id || account?.id || '');
    const base = this.accountBases.get(key);
    // A late snapshot must never rewind a locally committed financial revision.
    if (base && Number(base.financialRevision || 0) > Number(account.financialRevision || 0)) return false;
    for (const id of [...(this.positionsByAccount.get(key) || [])]) {
      const position = this.positions.get(id);
      if (position) this.#unindexPosition(position);
      this.positions.delete(id);
      this.positionValuations.delete(id);
    }
    this.#storeAccountBase(account);
    for (const position of positions) {
      const id = this.#storePosition(position);
      if (id) this.#revaluePosition(id, this.quoteStore.get(position.symbol), false);
    }
    this.#refreshConversionIndex(key);
    this.pendingAccountRevalues.delete(key);
    this.#recalculateAccount(key, false);
    return true;
  }

  projectAccountDocument(account) {
    if (!account) return null;
    const accountId = String(account._id || account.id || '');
    const base = this.accountBases.get(accountId);
    const documentRevision = Number(account.financialRevision || 0);
    const valuationRevision = Number(base?.financialRevision || 0);
    if (base && valuationRevision !== documentRevision) {
      return {
        accountId,
        complete: false,
        valuationStatus: 'WAITING',
        staleFinancialRevision: true,
        financialRevision: valuationRevision,
        currentFinancialRevision: documentRevision,
      };
    }
    return {
      ...aggregateAccountValuation({
        account,
        positionValuations: this.#valuationsForAccount(accountId),
        currencyConverter: this.currencyConverter,
        closingConverter: this.closingConverter,
        nowMs: Date.now(),
      }),
      financialRevision: documentRevision,
    };
  }

  overlayAccountDocument(account, { requireLive = false } = {}) {
    const projection = this.projectAccountDocument(account);
    if (!projection) return null;
    if (projection.staleFinancialRevision) {
      throw new AppError('Account valuation was calculated from an older financial revision', {
        statusCode: 409,
        code: 'STALE_VALUATION_REVISION',
        details: {
          valuationRevision: projection.financialRevision,
          currentFinancialRevision: projection.currentFinancialRevision,
        },
      });
    }
    if (requireLive && projection.valuationStatus !== 'LIVE') {
      throw new AppError('Account valuation is not live; new exposure is paused until all open positions and currency conversions have executable quotes', {
        statusCode: 409,
        code: 'ACCOUNT_VALUATION_NOT_LIVE',
        details: { valuationStatus: projection.valuationStatus, staleSymbols: projection.staleSymbols },
      });
    }
    if (!projection.complete) return projection;
    if (projection.weekendCloseSymbols?.length) {
      Object.defineProperty(account, WEEKEND_MARKED, { configurable: true, value: {
        symbols: new Set(projection.weekendCloseSymbols), converter: this.closingConverter,
      } });
    } else delete account[WEEKEND_MARKED];
    if (projection.valuationStatus === 'LIVE' && isInstantProduct(account.metadata)
      && account.riskDayKey !== new Date().toISOString().slice(0, 10)) {
      this.scheduleAccountRevalue(account._id || account.id);
    }
    const balance = account.state.balance.toString();
    account.state.floatingPnl = projection.floatingPnl;
    account.state.equity = addDecimal(balance, projection.floatingPnl);
    account.state.usedMargin = projection.usedMargin;
    account.state.freeMargin = subtractDecimal(account.state.equity, projection.usedMargin);
    account.state.marginLevel = projection.marginLevel;
    return { ...projection, balance, equity: account.state.equity.toString(), freeMargin: account.state.freeMargin.toString(), marginLevel: projection.marginLevel };
  }

  #safeEvent(event, callback) {
    try { callback(); } catch (error) { this.logger?.error({ err: error, event }, 'Realtime valuation event failed'); }
  }
  #attachListeners() {
    this.eventBus.on('market.tick', this.onTick);
    this.eventBus.on('market.quote', this.onStaleQuote);
    this.eventBus.on('trading.position.opened', this.onPositionOpened);
    this.eventBus.on('trading.position.updated', this.onPositionUpdated);
    this.eventBus.on('trading.position.closed', this.onPositionClosed);
    this.eventBus.on('trading.account.updated', this.onAccountUpdated);
  }
  #detachListeners() {
    this.eventBus.off('market.tick', this.onTick);
    this.eventBus.off('market.quote', this.onStaleQuote);
    this.eventBus.off('trading.position.opened', this.onPositionOpened);
    this.eventBus.off('trading.position.updated', this.onPositionUpdated);
    this.eventBus.off('trading.position.closed', this.onPositionClosed);
    this.eventBus.off('trading.account.updated', this.onAccountUpdated);
  }
  // A session can close or reopen without another tick. Reprice affected
  // accounts at the transition. Transaction projections always recheck now.
  #refreshMarks() {
    const now = Date.now();
    const symbols = new Set([...this.positionsBySymbol.keys(), ...this.accountsByConversionSymbol.keys()]);
    const next = new Set();
    for (const symbol of symbols) {
      const active = Boolean(this.closingConverter.weekendMarks.get(symbol, now));
      if (active) next.add(symbol);
      if (active === this.markedSymbols.has(symbol)) continue;
      for (const id of this.positionsBySymbol.get(symbol) || []) this.scheduleAccountRevalue(this.positions.get(id)?.accountId);
      for (const id of this.accountsByConversionSymbol.get(symbol) || []) this.scheduleAccountRevalue(id);
    }
    this.markedSymbols = next;
  }
  #handleQuote(quote) {
    if (!quote?.symbol) return;
    const symbol = String(quote.symbol).toUpperCase();
    const ids = [...(this.positionsBySymbol.get(symbol) || [])];
    const touchedAccounts = new Set(this.accountsByConversionSymbol.get(symbol) || []);
    for (const id of ids) {
      const position = this.positions.get(id);
      if (!position) continue;
      touchedAccounts.add(position.accountId);
      this.#revaluePosition(id, quote, true);
    }
    // Recalculate accounts whose position price changed and accounts whose
    // account-currency conversion path depends on this quote. This keeps
    // challenge equity/current free margin live without an O(all accounts)
    // fan-out on every market tick.
    for (const accountId of touchedAccounts) this.#recalculateAccount(accountId, true);
  }
  #upsertPosition(position) {
    const normalized = normalizePosition(position);
    if (!normalized.id || normalized.status !== 'OPEN') { this.#removePosition(position); return; }
    this.#storePosition(position);
    this.#revaluePosition(normalized.id, this.quoteStore.get(normalized.symbol), true);
    this.scheduleAccountRevalue(normalized.accountId);
  }
  #removePosition(position) {
    const id = String(position?.id || position?._id || '');
    const existing = this.positions.get(id);
    const accountId = existing?.accountId || String(position?.accountId || '');
    if (!id) return;
    if (existing) this.#unindexPosition(existing);
    this.positions.delete(id);
    this.positionValuations.delete(id);
    if (accountId) {
      this.#refreshConversionIndex(accountId);
      this.scheduleAccountRevalue(accountId);
    }
  }
  #upsertAccount(account) {
    const accountId = this.#storeAccountBase(account);
    if (!accountId) return;
    this.#refreshConversionIndex(accountId);
    this.pendingAccountRevalues.delete(accountId);
    this.#recalculateAccount(accountId, true);
  }
  #storeAccountBase(account) {
    const id = String(account?.id || account?._id || account?.accountId || '');
    if (!id) return null;
    this.accountBases.set(id, normalizeAccount(account));
    return id;
  }
  #storePosition(position) {
    const normalized = normalizePosition(position);
    if (!normalized.id) return null;
    const previous = this.positions.get(normalized.id);
    if (previous) this.#unindexPosition(previous);
    this.positions.set(normalized.id, normalized);
    this.marketPriority?.retain?.(normalized.symbol);
    addIndex(this.positionsBySymbol, normalized.symbol, normalized.id);
    addIndex(this.positionsByAccount, normalized.accountId, normalized.id);
    this.#refreshConversionIndex(normalized.accountId);
    if (previous && previous.accountId !== normalized.accountId) this.#refreshConversionIndex(previous.accountId);
    return normalized.id;
  }
  #unindexPosition(position) {
    this.marketPriority?.release?.(position.symbol);
    removeIndex(this.positionsBySymbol, position.symbol, position.id);
    removeIndex(this.positionsByAccount, position.accountId, position.id);
  }
  #refreshConversionIndex(accountId) {
    const key = String(accountId || '');
    if (!key) return;

    const previous = this.conversionSymbolsByAccount.get(key) || new Set();
    for (const symbol of previous) removeIndex(this.accountsByConversionSymbol, symbol, key);

    const next = new Set();
    const accountCurrency = String(this.accountBases.get(key)?.currency || '').toUpperCase();
    const positionIds = this.positionsByAccount.get(key) || new Set();
    for (const id of positionIds) {
      const pnlCurrency = String(this.positions.get(id)?.quoteCurrency || '').toUpperCase();
      for (const symbol of conversionSymbols(pnlCurrency, accountCurrency)) next.add(symbol);
    }

    // Closed FX books may send no ticks on reconnect. Request the last book
    // for conversion legs as well as positions, once per account and leg.
    for (const symbol of previous) if (!next.has(symbol)) this.marketPriority?.release?.(symbol);
    for (const symbol of next) if (!previous.has(symbol)) this.marketPriority?.retain?.(symbol);
    if (next.size) this.conversionSymbolsByAccount.set(key, next);
    else this.conversionSymbolsByAccount.delete(key);
    for (const symbol of next) addIndex(this.accountsByConversionSymbol, symbol, key);
  }

  #revaluePosition(id, quote, emit) {
    const position = this.positions.get(id);
    if (!position) return null;
    const valuation = { ...calculatePositionValuation({ position, quote }), sequence: ++this.sequence, valuedAtMs: Date.now() };
    this.positionValuations.set(id, valuation);
    if (emit) this.eventBus.emit('valuation.position.updated', clone(valuation));
    return valuation;
  }
  #recalculateAccount(accountId, emit) {
    const base = this.accountBases.get(String(accountId));
    if (!base) return null;
    const valuation = {
      ...aggregateAccountValuation({
        account: base,
        positionValuations: this.#valuationsForAccount(accountId),
        currencyConverter: this.currencyConverter,
        closingConverter: this.closingConverter,
        nowMs: Date.now(),
      }),
      financialRevision: Number(base.financialRevision || 0),
      sequence: ++this.sequence,
      valuedAtMs: Date.now(),
    };
    this.accountValuations.set(String(accountId), valuation);
    if (base.monitorExposure && valuation.valuationStatus === 'LIVE') {
      // Observation must never affect valuation, order acceptance or breach decisions.
      try {
        const key = String(accountId);
        if (!twoStep.atLossThreshold(base.initialBalance, valuation)) this.exposureAlerts.delete(key);
        else if (!this.exposureAlerts.has(key)) {
          this.exposureAlerts.add(key);
          this.logger?.info({ accountId: key, policy: twoStep.version, observedAt: valuation.valuedAtMs }, 'Two-step floating loss reached 3% (monitor only)');
        }
      } catch { /* telemetry is best effort */ }
    }
    if (emit) this.eventBus.emit('valuation.account.updated', clone(valuation));
    return valuation;
  }
  #valuationsForAccount(accountId) {
    const ids = this.positionsByAccount.get(String(accountId)) || new Set();
    return [...ids].map(id => this.positionValuations.get(id)).filter(Boolean);
  }
}

function normalizeAccount(account) {
  const state = account?.state || {};
  return {
    id: String(account?.id || account?._id || account?.accountId || ''),
    _id: account?._id,
    monitorExposure: twoStep.active(account) || account?.capabilities?.exposureVersion === twoStep.version,
    initialBalance: valueString(state.initialBalance, '0'),
    accountCode: account?.accountCode || null,
    currency: account?.currency || null,
    financialRevision: Number(account?.financialRevision || 0),
    state: {
      balance: valueString(state.balance, '0'),
      realizedPnlToday: valueString(state.realizedPnlToday, '0'),
      dailyStartEquity: valueString(state.dailyStartEquity, '0'),
    },
  };
}
function conversionSymbols(fromCurrency, toCurrency) {
  const from = String(fromCurrency || '').trim().toUpperCase();
  const to = String(toCurrency || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to) || from === to) return [];

  const symbols = new Set([`${from}${to}`, `${to}${from}`]);
  if (from !== 'USD' && to !== 'USD') {
    symbols.add(`${from}USD`);
    symbols.add(`USD${from}`);
    symbols.add(`USD${to}`);
    symbols.add(`${to}USD`);
  }
  return [...symbols];
}

function valueString(value, fallback = null) { if (value === null || value === undefined) return fallback; return value.toString(); }
function addIndex(map, key, value) { if (!key) return; let set = map.get(key); if (!set) { set = new Set(); map.set(key, set); } set.add(value); }
function removeIndex(map, key, value) { const set = map.get(key); if (!set) return; set.delete(value); if (!set.size) map.delete(key); }
function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }

module.exports = { ValuationEngine, conversionSymbols };
