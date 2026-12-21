'use strict';

const { TradingAccount } = require('../accounts/trading-account.model');
const { AppError } = require('../../shared/errors/app-error');
const { Order } = require('./order.model');
const { Deal } = require('./deal.model');
const { IdempotencyRecord } = require('./idempotency.model');
const { hashCommandPayload, placementScope } = require('./idempotency.service');
const { runMongoTransaction, isUnknownCommitResult, isTransientTransactionError } = require('./mongo-transaction');

const ABANDONED = 'CONFIRMED_NOT_EXECUTED';
const terminal = new Set(['REJECTED', 'CANCELLED', 'EXPIRED']);
const active = new Set(['ACCEPTED', 'PENDING', 'TRIGGERED']);

async function orderOutcome(owner, scope, order, record, session) {
  const pending = scope === 'PENDING_CREATE';
  if (order.targetPositionId || (pending ? !['LIMIT','STOP','STOP_LIMIT'].includes(order.type) : order.type !== 'MARKET')) return 'CONFLICT';
  if (record?.state === 'COMPLETED') {
    const saved = record.response?.order;
    if (record.resourceType !== 'ORDER' || record.resourceId !== order.orderId ||
        (saved && (saved.id !== String(order._id) || saved.clientOrderId !== order.clientOrderId ||
          saved.accountId !== String(owner.accountId)))) return 'CONFLICT';
  } else if (record && record.state !== 'IN_PROGRESS') {
    // A duplicate after receipt TTL may have hit the permanent order index.
    // Contradictory records must be reviewed, never overwritten.
    return 'CONFLICT';
  }

  const deal = await Deal.findOne({ ...owner, orderId: order._id }).select('type volume').session(session).lean();
  if (order.status === 'FILLED') {
    return deal?.type === 'OPEN' && Number(deal.volume) > 0 &&
      String(deal.volume) === String(order.filledVolume) ? 'EXECUTED' : 'CONFLICT';
  }
  if (deal || Number(order.filledVolume) !== 0) return 'CONFLICT';
  if (terminal.has(order.status)) return order.status;
  if (pending && active.has(order.status)) return 'PENDING_ACCEPTED';
  return 'UNKNOWN';
}

async function executionStatus({ tenantId, accountId, clientOrderId, scope }, finalize = false) {
  const identity = { accountId, clientOrderId, scope };
  const result = (state, canFinalize = false) => ({ ...identity, state, canFinalize });
  if (!tenantId || !accountId || !scope || placementScope(clientOrderId) !== scope) return result('CONFLICT');
  const owner = { tenantId, accountId };
  const key = { ...owner, scope, key: clientOrderId };

  try {
    return await runMongoTransaction(async session => {
      if (!await TradingAccount.exists({ _id: accountId, tenantId }).session(session)) {
        throw new AppError('Account access denied', { statusCode: 403, code: 'ACCOUNT_ACCESS_FORBIDDEN' });
      }
      const record = await IdempotencyRecord.findOne(key).session(session).lean();
      // Pre-upgrade clients may have supplied inconsistent scope metadata.
      const other = scope === 'MARKET_OPEN' ? 'PENDING_CREATE' : 'MARKET_OPEN';
      if (await IdempotencyRecord.exists({ ...key, scope: other }).session(session)) return result('CONFLICT');
      const order = await Order.findOne({ ...owner, clientOrderId })
        .select('orderId clientOrderId targetPositionId type status filledVolume').session(session).lean();
      if (order) return result(await orderOutcome(owner, scope, order, record, session));
      // Deals reference the order's Mongo _id. Placements can only persist
      // them in the transaction that also inserts the order and completes key.
      if (record && (record.resourceId || record.response?.order ||
          !['IN_PROGRESS', 'FAILED'].includes(record.state))) return result('CONFLICT');
      if (record?.state === 'IN_PROGRESS' && record.leaseExpiresAt > new Date()) return result('IN_PROGRESS');

      const rejected = record?.state === 'FAILED' && record.retryable === false && record.failureCode !== ABANDONED;
      const outcome = rejected ? 'REJECTED' : ABANDONED;
      if (record?.state === 'FAILED' && record.retryable === false && record.expiresAt === null) return result(outcome);
      if (!finalize) return result('UNKNOWN', true);

      // Linearization point is majority commit, never the missing read. A
      // concurrent insert competes on the placement's unique key. Completion,
      // takeover and failure must write this same document, so one transaction
      // aborts on a write conflict. Null is outside the Date TTL index policy.
      const fence = {
        state: 'FAILED', retryable: false, leaseExpiresAt: null, expiresAt: null,
        ...(!rejected && {
          failureCode: ABANDONED,
          response: { error: { code: ABANDONED, statusCode: 409, message: 'Previous order was not executed' } },
        }),
      };
      if (record) {
        const updated = await IdempotencyRecord.updateOne(
          { ...key, _id: record._id, state: record.state, leaseExpiresAt: record.leaseExpiresAt },
          { $set: fence }, { session },
        );
        if (updated.matchedCount !== 1) return result('UNKNOWN');
      } else {
        await IdempotencyRecord.create([{ ...key, ...fence,
          requestHash: hashCommandPayload({ abandoned: clientOrderId, scope }),
        }], { session });
      }
      return result(outcome);
    });
  } catch (error) {
    if (error?.code === 11000 || isUnknownCommitResult(error) || isTransientTransactionError(error)) return result('UNKNOWN');
    throw error;
  }
}

module.exports = { executionStatus, placementScope };
