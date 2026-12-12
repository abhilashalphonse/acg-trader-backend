'use strict';

const { normalizeDecimal } = require('../../shared/decimal/decimal');
const { AccountLifecycleEvent } = require('../accounts/account-lifecycle-event.model');
const { AccountRiskEvent } = require('./account-risk-event.model');
const { AccountBreachCleanupJob } = require('./account-breach-cleanup-job.model');
const { evaluateRiskContext } = require('./challenge-risk-engine');
const { applyAccountRiskBreach } = require('./account-risk-breach');
const { instantJournalFields, latchInstantDailyPause } = require('./instant-risk-policy');

class PostFillRiskService {
  constructor({
    riskEventModel = AccountRiskEvent,
    lifecycleModel = AccountLifecycleEvent,
    cleanupJobModel = AccountBreachCleanupJob,
    platformEventRelay = null,
    now = () => new Date(),
  } = {}) {
    Object.assign(this, {
      riskEventModel,
      lifecycleModel,
      cleanupJobModel,
      platformEventRelay,
      now,
    });
  }

  async evaluateAndApply({ account, order, deal, session, now = this.now() }) {
    const context = buildPostFillRiskContext(account, {
      valuationSequence: deal?.quoteSequence ?? null,
      valuedAtMs: deal?.quoteReceivedAt ? new Date(deal.quoteReceivedAt).getTime() : now.getTime(),
      executionAt: now,
    });
    const outcome = evaluateRiskContext(context);
    latchInstantDailyPause(account, outcome);
    const sequence = Number(account.riskSequence || 0) + 1;
    const eventKey = `EXECUTION_RESULT:${String(order?.orderId || order?._id || '')}`;

    const event = new this.riskEventModel({
      accountId: account._id,
      sequence,
      eventKey,
      type: 'EXECUTION_RESULT',
      financialRevision: Number(account.financialRevision || 0),
      policyVersion: context.policyVersion,
      riskDayKey: context.riskDayKey,
      riskTimezone: context.riskTimezone,
      valuedAtMs: context.valuedAtMs,
      sourceSequence: context.valuationSequence,
      context,
      state: outcome.breached ? 'BREACHED' : 'EVALUATED',
      result: outcome,
      evaluatedAt: now,
    });
    await event.save({ session });

    account.riskSequence = sequence;
    if (Number(account.lastEvaluatedRiskSequence || 0) === sequence - 1) {
      account.lastEvaluatedRiskSequence = sequence;
    }

    if (!outcome.breached) return { breached: false, riskEvent: event, outcome };

    const { cleanupJob, lifecycle } = await applyAccountRiskBreach({
      account,
      order,
      deal,
      outcome,
      sequence,
      jobKey: `post-fill-breach:${String(order?.orderId || order?._id || '')}`,
      session,
      now,
      lifecycleModel: this.lifecycleModel,
      cleanupJobModel: this.cleanupJobModel,
      platformEventRelay: this.platformEventRelay,
    });

    return {
      breached: true,
      riskEvent: event,
      cleanupJob,
      lifecycle,
      outcome,
    };
  }
}

function buildPostFillRiskContext(account, { valuationSequence = null, valuedAtMs = Date.now(), executionAt = new Date() } = {}) {
  const metadata = account?.metadata instanceof Map ? Object.fromEntries(account.metadata) : (account?.metadata || {});
  const instant = instantJournalFields(account);
  const dailyBaselineUnavailable = Object.hasOwn(instant, 'instantRisk')
    && (account?.state?.dailyStartEquity == null || account?.riskDayKey !== executionAt.toISOString().slice(0, 10));
  return Object.freeze({
    financialRevision: Number(account?.financialRevision || 0),
    policyVersion: metadata.riskPolicyVersion || null,
    riskDayKey: account?.riskDayKey || null,
    riskTimezone: String(account?.riskTimezone || 'UTC'),
    initialBalance: decimal(account?.state?.initialBalance, '0'),
    dailyStartEquity: dailyBaselineUnavailable ? null : decimal(account?.state?.dailyStartEquity, account?.state?.initialBalance ?? '0'),
    dailyLossLimit: decimal(account?.riskPolicy?.dailyLoss?.limit, '0'),
    maxLossLimit: decimal(account?.riskPolicy?.maxLoss?.limit, '0'),
    balance: decimal(account?.state?.balance, '0'),
    floatingPnl: decimal(account?.state?.floatingPnl, '0'),
    equity: decimal(account?.state?.equity, '0'),
    usedMargin: decimal(account?.state?.usedMargin, '0'),
    freeMargin: decimal(account?.state?.freeMargin, '0'),
    marginLevel: account?.state?.marginLevel == null ? null : normalizeDecimal(account.state.marginLevel),
    valuationSequence: finiteNumber(valuationSequence),
    valuedAtMs: finiteNumber(valuedAtMs),
    ...instant,
  });
}

function decimal(value, fallback = '0') {
  if (value === null || value === undefined || value === '') return normalizeDecimal(String(fallback));
  return normalizeDecimal(value?.toString ? value.toString() : String(value));
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

module.exports = {
  PostFillRiskService,
  buildPostFillRiskContext,
};
