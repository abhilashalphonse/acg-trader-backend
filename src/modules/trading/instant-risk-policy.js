'use strict';

const { AppError } = require('../../shared/errors/app-error');
const { normalizeDecimal, multiplyDecimal, subtractDecimal, compareDecimal, addDecimal } = require('../../shared/decimal/decimal');
const { instantMarginUsageCap, isInstantProduct } = require('./instant-execution-policy');

const TRAILING_LOSS_RATE = '0.06';
const DAILY_AND_FLOATING_LOSS_RATE = '0.03';

function instantStagingRiskPolicy(allocation) {
  return {
    dailyLoss: { limit: multiplyDecimal(allocation, DAILY_AND_FLOATING_LOSS_RATE), reference: 'DAILY_START_EQUITY' },
    maxLoss: { limit: multiplyDecimal(allocation, TRAILING_LOSS_RATE), reference: 'PERMANENT_TRAILING_CLOSED_BALANCE' },
    maxMarginUsagePercent: instantMarginUsageCap(null),
    breachAction: 'LIQUIDATE_AND_LOCK',
  };
}

function readInstantRisk(account) {
  const state = account?.instantRisk;
  let originalAllocation, highWaterBalance;
  try {
    originalAllocation = state?.originalAllocation == null ? null : normalizeDecimal(state.originalAllocation);
    highWaterBalance = state?.highWaterBalance == null ? null : normalizeDecimal(state.highWaterBalance);
  } catch {
    return null;
  }
  if (account?.accountType !== 'FUNDED' || account.riskTimezone !== 'UTC'
    || originalAllocation == null || compareDecimal(originalAllocation, '0') <= 0
    || highWaterBalance == null || compareDecimal(highWaterBalance, originalAllocation) < 0) return null;

  const trailingLossLimit = multiplyDecimal(originalAllocation, TRAILING_LOSS_RATE);
  const trailingThreshold = subtractDecimal(highWaterBalance, trailingLossLimit);
  const permanentFloor = compareDecimal(trailingThreshold, originalAllocation) < 0 ? trailingThreshold : originalAllocation;
  const dailyLossLimit = multiplyDecimal(originalAllocation, DAILY_AND_FLOATING_LOSS_RATE);
  return {
    originalAllocation,
    highWaterBalance,
    permanentFloor,
    dailyLossLimit,
    floatingLossLimit: dailyLossLimit,
    dailyPausedRiskDayKey: state.dailyPausedRiskDayKey || null,
  };
}

function instantJournalFields(account) {
  return isInstantProduct(account?.metadata) ? { instantRisk: readInstantRisk(account) } : {};
}

function advanceInstantHighWater(account, closedBalance) {
  if (!isInstantProduct(account?.metadata)) return;
  const risk = readInstantRisk(account);
  if (risk && compareDecimal(closedBalance, risk.highWaterBalance) > 0) {
    account.instantRisk.highWaterBalance = normalizeDecimal(closedBalance);
  }
}

function latchInstantDailyPause(account, outcome) {
  if (outcome.dailyPaused && account.instantRisk && account.riskDayKey === outcome.riskDayKey) {
    account.instantRisk.dailyPausedRiskDayKey = outcome.riskDayKey;
  }
}

function evaluateInstantRisk(context) {
  const risk = context.instantRisk;
  const riskDayKey = context.riskDayKey || null;
  const base = { breached: false, dailyPaused: false, riskDayKey, policyVersion: context.policyVersion || null };
  if (!risk || !riskDayKey || context.equity == null || context.floatingPnl == null) {
    return { ...base, unresolved: true };
  }

  const equity = normalizeDecimal(context.equity);
  const floatingPnl = normalizeDecimal(context.floatingPnl);
  const dailyStartEquity = context.dailyStartEquity == null ? null : normalizeDecimal(context.dailyStartEquity);
  const dailyLossFloor = dailyStartEquity == null ? null : subtractDecimal(dailyStartEquity, risk.dailyLossLimit);
  const floatingPnlThreshold = subtractDecimal('0', risk.floatingLossLimit);
  const floorReached = compareDecimal(equity, risk.permanentFloor) <= 0;
  const floatingLossReached = compareDecimal(floatingPnl, floatingPnlThreshold) <= 0;
  const dailyPause = risk.dailyPausedRiskDayKey === riskDayKey
    || (dailyLossFloor != null && compareDecimal(equity, dailyLossFloor) <= 0);
  const outcome = { ...base, equity, dailyPaused: dailyPause };
  if (!floorReached && !floatingLossReached) return dailyLossFloor == null ? { ...outcome, unresolved: true } : outcome;

  const reason = floorReached ? 'MAX_LOSS_LIMIT_REACHED' : 'FLOATING_LOSS_LIMIT_REACHED';
  const limitAmount = floorReached ? multiplyDecimal(risk.originalAllocation, TRAILING_LOSS_RATE) : risk.floatingLossLimit;
  const breachAmount = floorReached ? subtractDecimal(risk.permanentFloor, equity) : subtractDecimal(floatingPnlThreshold, floatingPnl);
  return {
    ...outcome,
    breached: true,
    reason,
    evidence: {
      reason,
      rule: floorReached ? 'MAX_DRAWDOWN' : 'FLOATING_LOSS',
      triggeredRules: [
        ...(floorReached ? ['MAX_DRAWDOWN'] : []),
        ...(floatingLossReached ? ['FLOATING_LOSS'] : []),
      ],
      balance: context.balance,
      equity,
      floatingPnl,
      dailyStartEquity,
      dailyLossFloor,
      dailyPaused: dailyPause,
      initialBalance: risk.originalAllocation,
      originalAllocation: risk.originalAllocation,
      highWaterBalance: risk.highWaterBalance,
      permanentFloor: risk.permanentFloor,
      floatingPnlThreshold,
      thresholdEquity: floorReached ? risk.permanentFloor : null,
      limitAmount,
      actualLoss: addDecimal(limitAmount, breachAmount),
      breachAmount,
      usedMargin: context.usedMargin,
      freeMargin: context.freeMargin,
      marginLevel: context.marginLevel,
      riskDayKey,
      riskTimezone: 'UTC',
      policyVersion: context.policyVersion || null,
      financialRevision: context.financialRevision,
      valuationSequence: context.valuationSequence,
      valuedAtMs: context.valuedAtMs,
    },
  };
}

function validateInstantRiskForOpen(account, utcDayKey) {
  if (account.riskDayKey !== utcDayKey) {
    throw new AppError('Instant trading is waiting for its UTC risk-day baseline', {
      statusCode: 409, code: 'INSTANT_RISK_DAY_PENDING',
    });
  }
  const state = account.state;
  const outcome = evaluateInstantRisk({
    instantRisk: readInstantRisk(account),
    riskDayKey: utcDayKey,
    equity: state?.equity,
    floatingPnl: state?.floatingPnl,
    dailyStartEquity: state?.dailyStartEquity,
  });
  if (outcome.unresolved || Number(account.riskSequence || 0) !== Number(account.lastEvaluatedRiskSequence || 0)) {
    throw new AppError('Instant trading is waiting for its risk state to be reconciled', {
      statusCode: 409, code: 'RISK_STATE_UNRESOLVED',
    });
  }
  if (outcome.breached) {
    throw new AppError('An Instant hard loss limit has been reached', {
      statusCode: 409, code: outcome.reason, details: outcome.evidence,
    });
  }
  if (outcome.dailyPaused) {
    throw new AppError('New exposure is paused for the remainder of the UTC trading day', {
      statusCode: 409, code: 'INSTANT_DAILY_LOSS_PAUSED', details: { riskDayKey: utcDayKey },
    });
  }
}

module.exports = {
  instantStagingRiskPolicy,
  readInstantRisk,
  instantJournalFields,
  advanceInstantHighWater,
  latchInstantDailyPause,
  evaluateInstantRisk,
  validateInstantRiskForOpen,
};
