'use strict';

const { AccountLifecycleEvent } = require('../accounts/account-lifecycle-event.model');
const { AccountBreachCleanupJob } = require('./account-breach-cleanup-job.model');
const { isInstantProduct } = require('./instant-execution-policy');

async function applyAccountRiskBreach({
  account, outcome, sequence, jobKey, order = null, deal = null, riskEventId = null, session, now,
  lifecycleModel = AccountLifecycleEvent,
  cleanupJobModel = AccountBreachCleanupJob,
  platformEventRelay = null,
}) {
  const reason = outcome.reason;
  const fromStatus = account.status;
  const tradingEnabledBefore = account.tradingEnabled === true;
  const breachAction = isInstantProduct(account.metadata)
    ? 'LIQUIDATE_AND_LOCK'
    : String(account.riskPolicy?.breachAction || 'LIQUIDATE_AND_LOCK').toUpperCase();
  account.status = 'BREACHED';
  account.tradingEnabled = false;
  if (!account.breachedAt) account.breachedAt = now;
  if (!(account.metadata instanceof Map)) account.metadata = new Map(Object.entries(account.metadata || {}));
  account.metadata.set('lastControlReason', reason);
  account.metadata.set('lastControlAt', now.toISOString());

  const lifecycle = new lifecycleModel({
    tenantId: account.tenantId,
    accountId: account._id,
    type: 'BREACHED',
    fromStatus,
    toStatus: 'BREACHED',
    tradingEnabledBefore,
    tradingEnabledAfter: false,
    reason,
    actorType: 'SERVICE',
    actorRef: riskEventId ? 'VALUATION_RISK' : 'POST_FILL_RISK',
    metadata: {
      riskSequence: String(sequence),
      ...(riskEventId
        ? { sourceRiskEventId: String(riskEventId) }
        : { sourceOrderId: String(order?._id || ''), sourceDealId: String(deal?._id || '') }),
    },
  });
  await lifecycle.save({ session });

  const cleanupJob = new cleanupJobModel({
    tenantId: account.tenantId,
    accountId: account._id,
    jobKey,
    ...(riskEventId
      ? { sourceRiskEventId: riskEventId }
      : { sourceOrderId: order._id, sourceDealId: deal._id }),
    riskSequence: sequence,
    reason,
    breachAction,
    evidence: outcome.evidence,
    state: 'PENDING',
    nextAttemptAt: now,
  });
  await cleanupJob.save({ session });

  await platformEventRelay?.enqueueControl({
    account, sourceEvent: 'trading.account.breached', session, evidence: outcome.evidence,
  });
  return { cleanupJob, lifecycle };
}

module.exports = { applyAccountRiskBreach };
