'use strict';

const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { AppError } = require('../../shared/errors/app-error');
const { compareDecimal, multiplyDecimal, normalizeDecimal, subtractDecimal } = require('../../shared/decimal/decimal');
const { TradingAccount } = require('../accounts/trading-account.model');
const { Position } = require('./position.model');
const { AccountLedger } = require('./account-ledger.model');
const { InstantSettlementReceipt } = require('./instant-settlement-receipt.model');
const { INSTANT_RISK_POLICY_VERSION, isInstantProduct } = require('./instant-execution-policy');
const { readInstantRisk } = require('./instant-risk-policy');
const { isUnknownCommitResult, runMongoTransaction } = require('./mongo-transaction');

/**
 * Internal Instant settlement mutation. The injected readers must load scoped,
 * verified and durable artifacts via the given Mongo session. Approval is the
 * committed authorization from Funded for this claim/checkpoint and may not be
 * revoked while Trader resolves that commit. Readers must not make network
 * calls inside the transaction. No authorization is inferred from command data.
 */
class InstantSettlementService {
  constructor({
    accountModel = TradingAccount,
    ledgerModel = AccountLedger,
    positionModel = Position,
    receiptModel = InstantSettlementReceipt,
    readCheckpoint,
    readAuthorization,
    runTransaction = runMongoTransaction,
    now = () => new Date(),
  } = {}) {
    Object.assign(this, { accountModel, ledgerModel, positionModel, receiptModel, readCheckpoint, readAuthorization, runTransaction, now });
    this.storageReady = false;
  }

  async prepareStorage() {
    // AccountLedger indexes are already managed by Trader startup.
    await this.receiptModel.createIndexes();
    this.storageReady = true;
  }

  async getReceipt({ tenantId, accountId, claimId }) {
    validateScope({ tenantId, accountId, claimId });
    const receipt = await this.receiptModel.findOne({ tenantId, accountId, claimId }).readConcern('majority').lean();
    return receipt ? serializeReceipt(receipt) : null;
  }

  async settle(command) {
    const { tenantId, accountId, claimId, checkpointId } = command;
    validateScope({ tenantId, accountId, claimId });
    if (!isId(checkpointId)) fail('INSTANT_CHECKPOINT_REQUIRED', 'A verified settlement checkpoint reference is required', 400);
    if (!this.storageReady || !this.readCheckpoint || !this.readAuthorization) {
      fail('INSTANT_SETTLEMENT_UNAVAILABLE', 'Instant settlement evidence and storage are unavailable', 503);
    }

    try {
      return await this.runTransaction(async session => {
        const existing = await this.receiptModel.findOne({ tenantId, claimId }).session(session).lean();
        if (existing) return serializeReceipt(assertReplay(existing, command));

        const account = await this.accountModel.findOne({ tenantId, _id: accountId }).session(session);
        if (!account) fail('ACCOUNT_NOT_FOUND', 'Trading account was not found', 404);
        const identity = { tenantId, accountId, claimId, checkpointId };
        const checkpoint = await this.readCheckpoint(identity, session);
        const authorization = await this.readAuthorization(identity, session);
        const openPosition = await this.positionModel.exists({ tenantId, accountId, status: 'OPEN' }).session(session);
        const newsEntryExists = isId(authorization?.newsBatchId) && await this.ledgerModel.exists({
          tenantId, accountId, idempotencyKey: ledgerKey('news', authorization.newsBatchId),
        }).session(session);
        const settledAt = this.now();
        const plan = planInstantSettlement({ ...identity, account, checkpoint, authorization, hasOpenPosition: Boolean(openPosition), settledAt });
        if (newsEntryExists && compareDecimal(plan.newsAdjustment, '0') > 0) {
          fail('INSTANT_NEWS_BATCH_APPLIED', 'News batch already has a settlement debit');
        }

        // Every supported exposure-increasing fill writes this account in its
        // own transaction. Taking this write first fences pending and market
        // fills across workers, and causes stale concurrent snapshots to retry.
        applySettlementAccountState(account, plan);
        await account.save({ session });

        const afterNews = subtractDecimal(plan.balanceBefore, plan.newsAdjustment);
        const entries = { tenantId, accountId, currency: 'USD', referenceType: 'SYSTEM', referenceId: claimId };
        let newsEntry = null;
        if (compareDecimal(plan.newsAdjustment, '0') > 0) {
          newsEntry = new this.ledgerModel({
            ...entries, type: 'ADJUSTMENT', amount: subtractDecimal('0', plan.newsAdjustment),
            balanceBefore: plan.balanceBefore, balanceAfter: afterNews, reason: 'INSTANT_NEWS_ADJUSTMENT',
            idempotencyKey: ledgerKey('news', plan.newsBatchId),
            metadata: { checkpointId, newsBatchId: plan.newsBatchId },
          });
          await newsEntry.save({ session });
        }
        const grossEntry = new this.ledgerModel({
          ...entries, type: 'WITHDRAWAL', amount: subtractDecimal('0', plan.grossAmount),
          balanceBefore: afterNews, balanceAfter: plan.balanceAfter, reason: 'INSTANT_GROSS_REWARD_DISTRIBUTION',
          idempotencyKey: ledgerKey('gross', claimId), metadata: { checkpointId },
        });
        await grossEntry.save({ session });

        const receiptData = {
          ...identity, ...plan, currency: 'USD',
          grossLedgerEntryId: grossEntry.entryId, newsLedgerEntryId: newsEntry?.entryId ?? null,
        };
        const evidenceHash = createHash('sha256')
          .update(JSON.stringify({ ...receiptData, tenantId: String(tenantId), accountId: String(accountId) }))
          .digest('hex');
        const receipt = new this.receiptModel({ ...receiptData, evidenceHash });
        await receipt.save({ session });
        return serializeReceipt(receipt.toObject());
      });
    } catch (error) {
      if (!isUnknownCommitResult(error) && error?.code !== 11000) throw error;
      const committed = await this.getReceipt(command);
      if (!committed) throw error;
      return assertReplay(committed, command);
    }
  }
}

function planInstantSettlement({ tenantId, accountId, claimId, checkpointId, account, checkpoint, authorization, hasOpenPosition, settledAt }) {
  const risk = readInstantRisk(account);
  const metadata = account?.metadata instanceof Map ? Object.fromEntries(account.metadata) : account?.metadata;
  const { riskPolicyVersion: policyVersion, fundedAccountId } = metadata ?? {};
  const customerId = account?.ownerExternalRef;
  if (!isInstantProduct(account?.metadata) || !risk || policyVersion !== INSTANT_RISK_POLICY_VERSION
    || !isId(fundedAccountId) || !isId(customerId)
    || account.status !== 'ACTIVE' || account.tradingEnabled !== true || account.marginStopOutState !== 'NONE'
    || account.currency !== 'USD' || String(account.tenantId) !== String(tenantId) || String(account._id) !== String(accountId)) {
    fail('INSTANT_ACCOUNT_NOT_SETTLEABLE', 'Instant account is unavailable for settlement');
  }

  const nowMs = instantMs(settledAt);
  if (!Number.isFinite(nowMs)) fail('INSTANT_SETTLEMENT_TIME_INVALID', 'Settlement time is invalid');
  const riskDayKey = settledAt.toISOString().slice(0, 10);
  if (account.riskDayKey !== riskDayKey) fail('INSTANT_RISK_DAY_PENDING', 'Current UTC risk day has not been reconciled');

  const riskSequence = account.riskSequence;
  if (!isRevision(riskSequence) || account.lastEvaluatedRiskSequence !== riskSequence || account.riskProcessingState !== 'RESOLVED') {
    fail('INSTANT_RISK_SEQUENCE_UNSETTLED', 'Instant risk sequence has not fully settled');
  }
  if (hasOpenPosition !== false) fail('INSTANT_OPEN_POSITIONS', 'Instant settlement requires a verified flat account');

  const financialRevisionBefore = account.financialRevision;
  if (!isRevision(financialRevisionBefore) || financialRevisionBefore >= Number.MAX_SAFE_INTEGER) {
    fail('INSTANT_FINANCIAL_REVISION_INVALID', 'Instant financial revision is invalid');
  }
  const boundary = { tenantId, accountId, claimId, checkpointId, policyVersion };
  if (!matchesBoundary(checkpoint, boundary)
    || !isDigest(checkpoint.evidenceHash)
    || checkpoint.financialRevision !== financialRevisionBefore || checkpoint.riskSequence !== riskSequence
    || checkpoint.riskDayKey !== riskDayKey || !(instantMs(checkpoint.expiresAt) > nowMs)) {
    fail('INSTANT_CHECKPOINT_STALE', 'Verified settlement checkpoint is missing or stale');
  }
  if (!matchesBoundary(authorization, boundary) || !(instantMs(authorization.expiresAt) > nowMs)) {
    fail('INSTANT_SETTLEMENT_NOT_AUTHORIZED', 'No current Funded authorization exists for the claim');
  }
  const {
    rewardPolicyVersion, cycleNumber, rewardShareBps, grossCents, walletCreditCents,
    reservationFinancialRevision, reservationCheckpointDigest,
  } = authorization;
  if (authorization.fundedAccountId !== fundedAccountId || authorization.customerId !== customerId
    || !isId(rewardPolicyVersion) || !Number.isSafeInteger(cycleNumber) || cycleNumber < 1
    || (rewardShareBps !== 8000 && rewardShareBps !== 9000)
    || !isRevision(reservationFinancialRevision) || reservationFinancialRevision > financialRevisionBefore
    || !isDigest(reservationCheckpointDigest) || !isPositiveCents(grossCents) || !isPositiveCents(walletCreditCents)
    || compareDecimal(walletCreditCents, grossCents) > 0) {
    fail('INSTANT_REWARD_RESERVATION_INVALID', 'The authorized reward reservation does not match the Instant account');
  }

  const state = account.state;
  const valuation = checkpoint.valuation;
  const valuedAt = instantMs(valuation?.valuedAt);
  if (valuation?.complete !== true || valuation.valuationStatus !== 'LIVE'
    || valuation.financialRevision !== financialRevisionBefore || !(valuedAt <= nowMs)
    || !(valuedAt >= Date.parse(riskDayKey)) || !sameMoney(checkpoint.permanentFloor, risk.permanentFloor)
    || !sameMoney(valuation.balance, state?.balance) || !sameMoney(valuation.equity, state?.balance)
    || !sameMoney(state?.equity, state?.balance) || !sameMoney(state?.usedMargin, '0')
    || !sameMoney(valuation.usedMargin, '0') || !sameMoney(valuation.floatingPnl, '0')
    || !sameMoney(state?.floatingPnl, '0') || !sameMoney(state?.dailyStartEquity, state?.dailyStartEquity)) {
    fail('INSTANT_VALUATION_UNRESOLVED', 'A live verified flat financial valuation is required');
  }

  const grossAmount = authorizationDecimal(authorization.grossAmount);
  const newsAdjustment = authorizationDecimal(authorization.newsAdjustment);
  const availableGross = authorizationDecimal(authorization.availableEligibleGross);
  const remainingGross = authorizationDecimal(authorization.remainingCycleCapacity);
  if (multiplyDecimal(grossAmount, '100') !== grossCents || compareDecimal(grossAmount, availableGross) > 0
    || compareDecimal(grossAmount, remainingGross) > 0 || compareDecimal(newsAdjustment, '0') < 0
    || ((compareDecimal(newsAdjustment, '0') > 0 || authorization.newsBatchId != null) && !isId(authorization.newsBatchId))) {
    fail('INSTANT_SETTLEMENT_AMOUNTS_UNAUTHORIZED', 'Settlement exceeds eligibility or lacks valid news batch evidence');
  }
  if (checkpoint.newsEvidenceDealIds && (
    (authorization.newsBatchId ?? null) !== checkpoint.newsBatchId
    || !sameMoney(newsAdjustment, checkpoint.newsAdjustmentUsd)
    || compareDecimal(grossCents, checkpoint.eligibleProfitBeforeReservationsCents) > 0
  )) fail('INSTANT_SETTLEMENT_LEDGER_AMOUNT_MISMATCH', 'The authorization does not match the verified realized balance and news batch.');

  const balanceBefore = normalizeDecimal(state.balance);
  const balanceAfter = subtractDecimal(subtractDecimal(balanceBefore, newsAdjustment), grossAmount);
  if (compareDecimal(balanceAfter, risk.permanentFloor) <= 0) {
    fail('INSTANT_SETTLEMENT_REACHES_FLOOR', 'Settlement would reach the permanent drawdown floor');
  }

  const dailyStartEquityBefore = normalizeDecimal(state.dailyStartEquity);
  const dailyStartEquityAfter = subtractDecimal(subtractDecimal(dailyStartEquityBefore, newsAdjustment), grossAmount);
  return {
    grossAmount, newsAdjustment, newsBatchId: authorization.newsBatchId ?? null,
    ...(checkpoint.newsEvidenceDealIds && { newsEvidenceDealIds: checkpoint.newsEvidenceDealIds }),
    ...(checkpoint.newsCostEvidenceDigest && { newsCostEvidenceDigest: checkpoint.newsCostEvidenceDigest }),
    ...(checkpoint.newsCalendarEvidenceDigest && {
      newsCalendarEvidenceDigest: checkpoint.newsCalendarEvidenceDigest,
      newsCalendarSnapshotIds: checkpoint.newsCalendarSnapshotIds,
    }),
    balanceBefore, balanceAfter, dailyStartEquityBefore, dailyStartEquityAfter,
    permanentFloor: risk.permanentFloor, highWaterBalance: risk.highWaterBalance,
    dailyPausedRiskDayKey: risk.dailyPausedRiskDayKey, policyVersion, riskDayKey, riskSequence,
    financialRevisionBefore, financialRevisionAfter: financialRevisionBefore + 1, settledAt,
    fundedAccountId, customerId, rewardPolicyVersion, cycleNumber, rewardShareBps, grossCents, walletCreditCents,
    reservationFinancialRevision, reservationCheckpointDigest, commitCheckpointDigest: checkpoint.evidenceHash,
  };
}

function applySettlementAccountState(account, plan) {
  account.financialRevision = plan.financialRevisionAfter;
  account.state.balance = plan.balanceAfter;
  account.state.equity = plan.balanceAfter;
  account.state.freeMargin = plan.balanceAfter;
  account.state.marginLevel = null;
  account.state.dailyStartEquity = plan.dailyStartEquityAfter;
}

function matchesBoundary(evidence, expected) {
  return evidence
    && String(evidence.tenantId) === String(expected.tenantId)
    && String(evidence.accountId) === String(expected.accountId)
    && evidence.claimId === expected.claimId
    && evidence.checkpointId === expected.checkpointId
    && evidence.policyVersion === expected.policyVersion;
}

function assertReplay(receipt, { accountId, checkpointId }) {
  if (String(receipt.traderAccountId ?? receipt.accountId) !== String(accountId) || receipt.checkpointId !== checkpointId) {
    fail('INSTANT_SETTLEMENT_REPLAY_CONFLICT', 'Claim already settled with another account or checkpoint');
  }
  return receipt;
}

function serializeReceipt({ _id, ...receipt }) {
  const amountFields = ['grossAmount', 'newsAdjustment', 'balanceBefore', 'balanceAfter',
    'dailyStartEquityBefore', 'dailyStartEquityAfter', 'highWaterBalance', 'permanentFloor'];
  return {
    ...receipt,
    ...Object.fromEntries(amountFields.map(field => [field, normalizeDecimal(receipt[field])])),
    receiptId: String(_id),
    tenantId: String(receipt.tenantId),
    traderAccountId: String(receipt.accountId),
    accountId: receipt.fundedAccountId,
    riskPolicyVersion: receipt.policyVersion,
    committedFromFinancialRevision: receipt.financialRevisionBefore,
    resultingFinancialRevision: receipt.financialRevisionAfter,
    committedAt: new Date(receipt.settledAt),
    settledAt: receipt.settledAt.toISOString(),
  };
}

function validateScope({ tenantId, accountId, claimId }) {
  if (!mongoose.isObjectIdOrHexString(tenantId) || !mongoose.isObjectIdOrHexString(accountId) || !isId(claimId)) {
    fail('INSTANT_SETTLEMENT_SCOPE_REQUIRED', 'Scoped account and stable claim identity are required', 400);
  }
}

function ledgerKey(kind, id) { return `instant-${kind}:${createHash('sha256').update(id).digest('hex')}`; }
function instantMs(value) { return value instanceof Date ? value.getTime() : NaN; }
function isId(value) { return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value; }
function isRevision(value) { return Number.isSafeInteger(value) && value >= 0; }
function isDigest(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function isPositiveCents(value) { return typeof value === 'string' && /^[1-9][0-9]{0,29}$/.test(value); }
function sameMoney(a, b) {
  try { return compareDecimal(a, b) === 0; }
  catch { return false; }
}
function authorizationDecimal(value) {
  if (typeof value !== 'string') fail('INSTANT_SETTLEMENT_AMOUNTS_UNAUTHORIZED', 'Funded authorization requires exact decimal strings');
  try { return normalizeDecimal(value); }
  catch { fail('INSTANT_SETTLEMENT_AMOUNTS_UNAUTHORIZED', 'Funded authorization contains an invalid amount'); }
}
function fail(code, message, statusCode = 409) { throw new AppError(message, { statusCode, code }); }

module.exports = { InstantSettlementService, planInstantSettlement };
