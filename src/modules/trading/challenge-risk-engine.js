'use strict';

const { normalizeDecimal, subtractDecimal, compareDecimal } = require('../../shared/decimal/decimal');
const { RiskStreamService, valuationAccountId } = require('./risk-stream.service');
const { evaluateInstantRisk } = require('./instant-risk-policy');

const BATCH_SIZE = 8;
const RETRY_DELAY_MS = 1000;

class ChallengeRiskEngine {
  constructor({
    eventBus,
    accountControlService,
    riskStreamService = new RiskStreamService(),
    logger = null,
    concurrency = 4,
  } = {}) {
    this.eventBus = eventBus;
    this.accountControlService = accountControlService;
    this.riskStreamService = riskStreamService;
    this.logger = logger;
    this.concurrency = concurrency;
    this.started = false;
    this.accounts = new Map();
    this.ready = new Set();
    this.inFlight = new Map();
    this.onValuation = valuation => {
      const accountId = valuationAccountId(valuation);
      if (accountId) this.#schedule(accountId, valuation);
    };
  }

  async start() {
    if (this.started) return;
    this.started = true;
    this.eventBus?.on('valuation.account.updated', this.onValuation);
    const pending = await this.riskStreamService.pendingAccountIds();
    for (const accountId of pending) this.#schedule(accountId);
  }

  async stop() {
    if (!this.started) return;
    this.eventBus?.off('valuation.account.updated', this.onValuation);
    this.started = false;
    for (const [accountId, entry] of this.accounts) {
      clearTimeout(entry.retry);
      entry.retry = null;
      if (!this.inFlight.has(accountId)) this.ready.add(accountId);
    }
    this.#pump();
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight.values()]);
  }

  health() {
    return {
      started: this.started,
      inFlight: this.inFlight.size,
      rerunAccounts: this.accounts.size - this.inFlight.size,
      pendingValuations: [...this.accounts.values()].reduce((count, entry) => count + entry.valuations.length, 0),
      durableOrderedRisk: true,
    };
  }

  #schedule(accountId, valuation) {
    if (!this.started) return;
    if (!this.accounts.has(accountId)) this.accounts.set(accountId, { valuations: [], retry: null });
    const entry = this.accounts.get(accountId);
    if (valuation) entry.valuations.push(valuation);
    if (entry.retry || this.inFlight.has(accountId)) return;
    this.ready.add(accountId);
    this.#pump();
  }

  #pump() {
    for (const accountId of this.ready) {
      if (this.inFlight.size >= this.concurrency) return;
      this.ready.delete(accountId);
      const entry = this.accounts.get(accountId);
      const work = this.#process(accountId, entry).finally(() => {
        this.inFlight.delete(accountId);
        this.#pump();
      });
      this.inFlight.set(accountId, work);
    }
  }

  async #process(accountId, entry) {
    const batch = entry.valuations.slice(0, BATCH_SIZE);
    let ingested = batch.length === 0;
    try {
      if (!ingested) {
        await this.riskStreamService.ingestValuations(accountId, batch);
        entry.valuations.splice(0, batch.length);
        ingested = true;
      }
      const more = await this.#drain(accountId);
      if (more || entry.valuations.length) this.ready.add(accountId);
      else this.accounts.delete(accountId);
    } catch (error) {
      const message = ingested ? 'Challenge risk replay failed' : 'Durable challenge risk ingestion failed';
      this.logger?.error({ err: error, accountId, pendingValuations: entry.valuations.length }, message);
      if (!this.started) {
        this.accounts.delete(accountId);
        return;
      }
      entry.retry = setTimeout(() => {
        entry.retry = null;
        this.#schedule(accountId);
      }, RETRY_DELAY_MS);
      entry.retry.unref?.();
    }
  }

  async #drain(accountId) {
    // Limit each account's turn so a hot stream cannot occupy a worker indefinitely.
    for (let processed = 0; processed < BATCH_SIZE; processed++) {
      const next = await this.riskStreamService.getNext(accountId);
      if (!next?.account || next.gap || !next.event) return false;

      const event = next.event;
      if (event.state && event.state !== 'RECEIVED') {
        await this.riskStreamService.complete(accountId, event.sequence, {
          state: event.state,
          result: event.result || null,
        });
        continue;
      }

      // Breached accounts cannot resume trading. Historical valuations still
      // occupy durable sequence slots and must be acknowledged in order;
      // otherwise startup replay leaves a permanent RECEIVED backlog.
      if (String(next.account.status || '').toUpperCase() === 'BREACHED' && event.type === 'VALUATION') {
        await this.riskStreamService.complete(accountId, event.sequence, {
          state: 'IGNORED',
          result: { type: 'VALUATION', reason: 'ACCOUNT_ALREADY_BREACHED' },
        });
        continue;
      }

      if (event.type !== 'VALUATION') {
        await this.riskStreamService.complete(accountId, event.sequence, {
          state: 'EVALUATED',
          result: { type: event.type, applied: true },
        });
        continue;
      }

      const outcome = evaluateRiskContext(event.context || {});
      if (!outcome.breached) {
        await this.riskStreamService.complete(accountId, event.sequence, {
          state: 'EVALUATED',
          result: outcome,
        });
        continue;
      }

      const currentStatus = String(next.account.status || '').toUpperCase();
      if (!Object.hasOwn(event.context || {}, 'instantRisk') && currentStatus === 'ACTIVE' && next.account.tradingEnabled === true) {
        await this.accountControlService.breach(accountId, {
          reason: outcome.reason,
          evidence: outcome.evidence,
        });
      }

      await this.riskStreamService.complete(accountId, event.sequence, {
        state: 'BREACHED',
        result: outcome,
      });
    }
    return true;
  }
}

function evaluateRiskContext(context) {
  if (Object.hasOwn(context, 'instantRisk')) return evaluateInstantRisk(context);
  const equity = normalizeDecimal(context.equity ?? '0');
  const dailyStart = normalizeDecimal(context.dailyStartEquity ?? '0');
  const initial = normalizeDecimal(context.initialBalance ?? '0');
  const dailyLimit = normalizeDecimal(context.dailyLossLimit ?? '0');
  const maxLimit = normalizeDecimal(context.maxLossLimit ?? '0');

  const maxBreached = compareDecimal(maxLimit, '0') > 0
    && compareDecimal(equity, subtractDecimal(initial, maxLimit)) <= 0;
  const dailyBreached = compareDecimal(dailyLimit, '0') > 0
    && compareDecimal(equity, subtractDecimal(dailyStart, dailyLimit)) <= 0;

  if (!maxBreached && !dailyBreached) {
    return {
      breached: false,
      equity,
      riskDayKey: context.riskDayKey || null,
      policyVersion: context.policyVersion || null,
    };
  }

  const reason = maxBreached ? 'MAX_LOSS_LIMIT_REACHED' : 'DAILY_LOSS_LIMIT_REACHED';
  return {
    breached: true,
    reason,
    evidence: buildBreachEvidence({
      reason,
      maxBreached,
      dailyBreached,
      context,
      equity,
      dailyStart,
      initial,
      dailyLimit,
      maxLimit,
    }),
  };
}

function buildBreachEvidence({ reason, maxBreached, dailyBreached, context, equity, dailyStart, initial, dailyLimit, maxLimit }) {
  const maxBreach = reason === 'MAX_LOSS_LIMIT_REACHED';
  const reference = maxBreach ? initial : dailyStart;
  const limit = maxBreach ? maxLimit : dailyLimit;
  const triggeredRules = [];
  if (dailyBreached) triggeredRules.push('DAILY_DRAWDOWN');
  if (maxBreached) triggeredRules.push('MAX_DRAWDOWN');
  const threshold = subtractDecimal(reference, limit);
  const rawLoss = subtractDecimal(reference, equity);
  const actualLoss = compareDecimal(rawLoss, '0') > 0 ? rawLoss : '0';
  const rawBreachAmount = subtractDecimal(actualLoss, limit);
  const breachAmount = compareDecimal(rawBreachAmount, '0') > 0 ? rawBreachAmount : '0';

  return Object.freeze({
    reason,
    rule: maxBreach ? 'MAX_DRAWDOWN' : 'DAILY_DRAWDOWN',
    triggeredRules,
    balance: value(context.balance, '0'),
    equity,
    floatingPnl: value(context.floatingPnl, '0'),
    usedMargin: value(context.usedMargin, '0'),
    freeMargin: value(context.freeMargin, '0'),
    marginLevel: value(context.marginLevel, null),
    dailyStartEquity: dailyStart,
    initialBalance: initial,
    limitAmount: limit,
    thresholdEquity: threshold,
    actualLoss,
    breachAmount,
    riskDayKey: context.riskDayKey || null,
    riskTimezone: context.riskTimezone || 'UTC',
    policyVersion: context.policyVersion || null,
    financialRevision: Number(context.financialRevision || 0),
    valuationSequence: Number.isFinite(Number(context.valuationSequence)) ? Number(context.valuationSequence) : null,
    valuedAtMs: Number.isFinite(Number(context.valuedAtMs)) ? Number(context.valuedAtMs) : null,
  });
}

function value(input, fallback) {
  if (input === null || input === undefined) return fallback == null ? null : String(fallback);
  return input?.toString ? input.toString() : String(input);
}

module.exports = {
  ChallengeRiskEngine,
  evaluateRiskContext,
  buildBreachEvidence,
};
