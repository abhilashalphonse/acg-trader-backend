'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const mongoose = require('mongoose');
const { AppError } = require('../../shared/errors/app-error');
const { compareDecimal, normalizeDecimal } = require('../../shared/decimal/decimal');
const { TradingAccount } = require('../accounts/trading-account.model');
const { AccountRiskEvent } = require('./account-risk-event.model');
const { Position } = require('./position.model');
const { INSTANT_RISK_POLICY_VERSION, isInstantProduct } = require('./instant-execution-policy');
const { readInstantRisk } = require('./instant-risk-policy');
const { runMongoTransaction } = require('./mongo-transaction');
const { valuationEventKey } = require('./risk-stream.service');

const DEFAULT_VALUATION_MAX_AGE_MS = 10_000; // Matches Funded's reservation checkpoint default.
const DAY_MS = 86_400_000;
const REFRESHABLE_CHECKPOINT_ERRORS = new Set([
  'INSTANT_RISK_DAY_PENDING', 'INSTANT_RISK_SEQUENCE_UNSETTLED', 'INSTANT_CHECKPOINT_VALUATION_REQUIRED',
]);

/**
 * Internal financial/risk checkpoint. It reconstructs evidence from the same
 * coherent Trader snapshot as settlement. No client-supplied valuation,
 * commercial entitlement or news evidence is accepted here.
 */
class InstantSettlementCheckpointService {
  constructor({
    accountModel = TradingAccount,
    eventModel = AccountRiskEvent,
    positionModel = Position,
    runTransaction = runMongoTransaction,
    readFinancialEvidence = null,
    publishFlatValuation = null,
    now = () => new Date(),
    valuationMaxAgeMs = DEFAULT_VALUATION_MAX_AGE_MS,
  } = {}) {
    if (!Number.isSafeInteger(valuationMaxAgeMs) || valuationMaxAgeMs <= 0) {
      throw new TypeError('Instant settlement valuation age must be a positive whole number of milliseconds');
    }
    Object.assign(this, { accountModel, eventModel, positionModel, runTransaction, readFinancialEvidence, publishFlatValuation, now, valuationMaxAgeMs });
    this.refreshing = new Map();
  }

  async createCheckpoint(command) {
    const snapshot = () => this.runTransaction(session => this.#checkpoint(command, session));
    try {
      return await snapshot();
    } catch (error) {
      if (!this.publishFlatValuation || !REFRESHABLE_CHECKPOINT_ERRORS.has(error.code)) throw error;
    }

    const key = command.tenantId + ':' + command.accountId;
    if (!this.refreshing.has(key)) {
      const task = this.#refreshCheckpoint(command, snapshot).finally(() => this.refreshing.delete(key));
      this.refreshing.set(key, task);
      return task;
    }
    await this.refreshing.get(key);
    return snapshot();
  }

  async readProgress({ tenantId, accountId }) {
    return this.runTransaction(async session => {
      const account = await this.accountModel.findOne({ tenantId, _id: accountId }).session(session).lean();
      const risk = readInstantRisk(account);
      const metadata = account?.metadata instanceof Map ? Object.fromEntries(account.metadata) : account?.metadata;
      if (!risk || metadata.riskPolicyVersion !== INSTANT_RISK_POLICY_VERSION || account.currency !== 'USD') {
        fail('INSTANT_PROGRESS_NOT_FOUND', 'Instant account was not found', 404);
      }
      const now = this.now();
      const event = await this.eventModel.findOne({ accountId: account._id, sequence: account.riskSequence }).session(session).lean();
      const hasOpenPositions = Boolean(await this.positionModel.exists({ tenantId, accountId, status: 'OPEN' }).session(session));
      const riskCurrent = account.riskDayKey === now.toISOString().slice(0, 10)
        && account.riskSequence === account.lastEvaluatedRiskSequence && account.riskProcessingState === 'RESOLVED'
        && event?.state === 'EVALUATED' && event.type === 'VALUATION' && event.financialRevision === account.financialRevision
        && event.valuedAtMs <= now.getTime() && now.getTime() - event.valuedAtMs < this.valuationMaxAgeMs;
      const progress = {
        accountId: String(account._id), fundedAccountId: metadata.fundedAccountId,
        customerId: account.ownerExternalRef, policyVersion: metadata.riskPolicyVersion,
        financialRevision: account.financialRevision, checkedAt: now, hasOpenPositions,
        risk: {
          status: account.status, permanentFloor: risk.permanentFloor, riskDayKey: account.riskDayKey,
          pausedRiskDayKey: risk.dailyPausedRiskDayKey, resolved: riskCurrent,
          ...(riskCurrent && {
            valuedAt: new Date(event.valuedAtMs), equity: normalizeDecimal(event.context.equity),
            dailyStartEquity: normalizeDecimal(event.context.dailyStartEquity), floatingPnl: normalizeDecimal(event.context.floatingPnl),
          }),
        },
      };
      if (!this.readFinancialEvidence || account.status !== 'ACTIVE') return progress;
      try {
        const evidence = await this.readFinancialEvidence({ tenantId, accountId, account, session, evaluatedAt: now });
        return {
          ...progress, eligibleProfitBeforeReservationsCents: evidence.eligibleProfitBeforeReservationsCents,
          evidenceHash: createHash('sha256').update(JSON.stringify(evidence)).digest('hex'),
        };
      } catch (error) {
        if (error.statusCode !== 409) throw error;
        if (error.code === 'INSTANT_CALENDAR_EVIDENCE_REVIEW') return { ...progress, rewardEvidenceStatus: 'CALENDAR_REVIEW' };
        return progress;
      }
    });
  }

  async #refreshCheckpoint({ tenantId, accountId }, snapshot) {
    const account = await this.runTransaction(async session => {
      const current = await this.accountModel.findOne({ tenantId, _id: accountId, status: 'ACTIVE', tradingEnabled: true }).session(session).lean();
      if (!current || !isInstantProduct(current.metadata)) fail('INSTANT_ACCOUNT_NOT_SETTLEABLE', 'Instant account is unavailable for settlement');
      const openPosition = await this.positionModel.exists({ tenantId, accountId, status: 'OPEN' }).session(session);
      if (openPosition) fail('INSTANT_OPEN_POSITIONS', 'A flat account is required for a settlement checkpoint');
      return current;
    });
    this.publishFlatValuation(account);

    // Let the normal ordered risk engine evaluate the journal before requiring
    // a signed checkpoint. Newly opened positions invalidate the snapshot.
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await snapshot();
      } catch (error) {
        if (attempt === 5 || !REFRESHABLE_CHECKPOINT_ERRORS.has(error.code)) throw error;
        await delay(50);
      }
    }
  }

  // Pass this reader, bound to its service, to InstantSettlementService.
  async readCheckpoint(command, session) {
    if (!session) throw new TypeError('The settlement transaction session is required');
    const current = await this.#checkpoint(command, session);
    return current.checkpointId === command.checkpointId ? current : null;
  }

  async #checkpoint({ tenantId, accountId, claimId }, session) {
    if (!mongoose.isObjectIdOrHexString(tenantId) || !mongoose.isObjectIdOrHexString(accountId) || !isId(claimId)) {
      fail('INSTANT_CHECKPOINT_SCOPE_REQUIRED', 'Scoped account and stable claim identity are required', 400);
    }
    const account = await this.accountModel.findOne({ tenantId, _id: accountId }).session(session).lean();
    if (!account) fail('ACCOUNT_NOT_FOUND', 'Trading account was not found', 404);
    const event = await this.eventModel.findOne({ accountId: account._id, sequence: account.riskSequence }).session(session).lean();
    const openPosition = await this.positionModel.exists({ tenantId, accountId, status: 'OPEN' }).session(session);
    const checkpoint = buildInstantSettlementCheckpoint({
      tenantId, accountId, claimId, account, event, hasOpenPosition: Boolean(openPosition),
      now: this.now(), valuationMaxAgeMs: this.valuationMaxAgeMs,
    });
    if (!this.readFinancialEvidence) return checkpoint;
    const financialEvidence = await this.readFinancialEvidence({
      tenantId, accountId, account, session, evaluatedAt: checkpoint.checkedAt,
    });
    const evidenceHash = createHash('sha256')
      .update(JSON.stringify([checkpoint.evidenceHash, financialEvidence])).digest('hex');
    return Object.freeze({ ...checkpoint, ...financialEvidence, evidenceHash, checkpointId: 'instant-cp:' + evidenceHash });
  }
}

function buildInstantSettlementCheckpoint({ tenantId, accountId, claimId, account, event, hasOpenPosition, now, valuationMaxAgeMs }) {
  const risk = readInstantRisk(account);
  const metadata = account?.metadata instanceof Map ? Object.fromEntries(account.metadata) : account?.metadata;
  const { riskPolicyVersion: policyVersion, fundedAccountId } = metadata ?? {};
  const customerId = account?.ownerExternalRef;
  if (!isInstantProduct(account?.metadata) || !risk || policyVersion !== INSTANT_RISK_POLICY_VERSION
    || account.currency !== 'USD' || account.status !== 'ACTIVE' || account.tradingEnabled !== true
    || account.marginStopOutState !== 'NONE' || !isId(fundedAccountId) || !isId(customerId)
    || String(account._id) !== String(accountId) || String(account.tenantId) !== String(tenantId)) {
    fail('INSTANT_ACCOUNT_NOT_SETTLEABLE', 'Instant account is unavailable for settlement');
  }

  const nowMs = instantMs(now);
  if (!Number.isFinite(nowMs)) fail('INSTANT_CHECKPOINT_CLOCK_INVALID', 'Checkpoint time is invalid', 503);
  const riskDayKey = now.toISOString().slice(0, 10);
  const dayStartMs = Date.parse(riskDayKey);
  if (account.riskDayKey !== riskDayKey) fail('INSTANT_RISK_DAY_PENDING', 'Current UTC risk day has not been reconciled');

  const { riskSequence, financialRevision } = account;
  if (!isRevision(financialRevision) || !isRevision(riskSequence) || riskSequence === 0
    || account.lastEvaluatedRiskSequence !== riskSequence || account.riskProcessingState !== 'RESOLVED') {
    fail('INSTANT_RISK_SEQUENCE_UNSETTLED', 'Instant risk sequence has not fully settled');
  }
  if (hasOpenPosition !== false) fail('INSTANT_OPEN_POSITIONS', 'A flat account is required for a settlement checkpoint');

  const context = event?.context;
  const result = event?.result;
  const valuedAtMs = event?.valuedAtMs;
  const evaluatedAtMs = instantMs(event?.evaluatedAt);
  const sourceSequence = event?.sourceSequence;
  const expiresAtMs = Math.min(valuedAtMs + valuationMaxAgeMs, dayStartMs + DAY_MS);
  // RiskStreamService creates VALUATION rows only for complete LIVE inputs.
  // An execution result or pending/unresolved evaluation is not that evidence.
  if (!event?._id || String(event.accountId) !== String(accountId) || event.type !== 'VALUATION'
    || event.state !== 'EVALUATED' || event.sequence !== riskSequence || event.financialRevision !== financialRevision
    || event.policyVersion !== policyVersion || event.riskTimezone !== 'UTC' || event.riskDayKey !== riskDayKey
    || !isRevision(sourceSequence) || !Number.isSafeInteger(valuedAtMs) || valuedAtMs < dayStartMs
    || !(valuedAtMs <= evaluatedAtMs && evaluatedAtMs <= nowMs) || !(nowMs < expiresAtMs)
    || context?.financialRevision !== financialRevision || context.policyVersion !== policyVersion
    || context.riskTimezone !== 'UTC' || context.riskDayKey !== riskDayKey
    || context.valuationSequence !== sourceSequence || context.valuedAtMs !== valuedAtMs
    || result?.breached !== false || result.unresolved === true
    || result.policyVersion !== policyVersion || result.riskDayKey !== riskDayKey
    || event.eventKey !== valuationEventKey({
      sequence: sourceSequence, valuedAtMs, equity: context.equity, usedMargin: context.usedMargin,
    }, financialRevision, riskDayKey)) {
    fail('INSTANT_CHECKPOINT_VALUATION_REQUIRED', 'A current evaluated live valuation is required');
  }

  const state = account.state;
  const journalRisk = context.instantRisk;
  const equalValues = [
    [state?.balance, state?.equity],
    [state?.balance, state?.freeMargin],
    [state?.balance, context.balance],
    [state?.balance, context.equity],
    [state?.balance, context.freeMargin],
    [state?.balance, result.equity],
    [state?.dailyStartEquity, context.dailyStartEquity],
    [state?.floatingPnl, '0'],
    [context.floatingPnl, '0'],
    [state?.usedMargin, '0'],
    [context.usedMargin, '0'],
    [risk.originalAllocation, journalRisk?.originalAllocation],
    [risk.scaledAllocation ?? risk.originalAllocation, journalRisk?.scaledAllocation ?? journalRisk?.originalAllocation],
    [risk.highWaterBalance, journalRisk?.highWaterBalance],
    [risk.permanentFloor, journalRisk?.permanentFloor],
  ];
  if (!equalValues.every(([left, right]) => sameMoney(left, right))
    || compareDecimal(state.balance, risk.permanentFloor) <= 0) {
    fail('INSTANT_CHECKPOINT_RISK_EVIDENCE_CHANGED', 'The live valuation, flat balance or permanent loss floor no longer matches');
  }

  const valuation = Object.freeze({
    complete: true,
    valuationStatus: 'LIVE',
    financialRevision,
    valuedAt: new Date(valuedAtMs),
    balance: normalizeDecimal(state.balance),
    equity: normalizeDecimal(state.equity),
    usedMargin: '0',
    floatingPnl: '0',
  });
  const evidence = {
    tenantId: String(tenantId), accountId: String(accountId), claimId, policyVersion,
    fundedAccountId, customerId, financialRevision, riskDayKey, riskSequence,
    riskEventId: String(event._id), riskEventKey: event.eventKey, sourceSequence,
    permanentFloor: risk.permanentFloor, highWaterBalance: risk.highWaterBalance,
    dailyStartEquity: normalizeDecimal(state.dailyStartEquity), dailyPausedRiskDayKey: risk.dailyPausedRiskDayKey,
    valuation, checkedAt: new Date(evaluatedAtMs), expiresAt: new Date(expiresAtMs),
  };
  const evidenceHash = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
  return Object.freeze({ ...evidence, evidenceHash, checkpointId: `instant-cp:${evidenceHash}` });
}

function isId(value) { return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value; }
function isRevision(value) { return Number.isSafeInteger(value) && value >= 0; }
function instantMs(value) { return value instanceof Date ? value.getTime() : NaN; }
function sameMoney(left, right) {
  try { return compareDecimal(left, right) === 0; }
  catch { return false; }
}
function fail(code, message, statusCode = 409) { throw new AppError(message, { statusCode, code }); }

module.exports = { InstantSettlementCheckpointService, buildInstantSettlementCheckpoint };
