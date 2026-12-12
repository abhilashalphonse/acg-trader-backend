'use strict';

const { createHash } = require('node:crypto');
const { AppError } = require('../../shared/errors/app-error');
const { addDecimal, compareDecimal, divideDecimal, multiplyDecimal, ROUNDING, subtractDecimal } = require('../../shared/decimal/decimal');
const { AccountLedger } = require('./account-ledger.model');
const { Deal } = require('./deal.model');
const { InstantSettlementReceipt } = require('./instant-settlement-receipt.model');
const { OPEN_TYPES, attributeInstantTradingCosts, instantNewsCostDigest } = require('./instant-news-costs');
const { readInstantRisk } = require('./instant-risk-policy');

function review(message) {
  return new AppError(message, { statusCode: 409, code: 'INSTANT_FINANCIAL_EVIDENCE_REVIEW' });
}

function sum(values) {
  return values.reduce((total, value) => addDecimal(total, value), '0');
}

function moneyEqual(left, right) {
  return compareDecimal(left, right) === 0;
}

const COST_TYPES = new Set(['COMMISSION', 'SWAP']);

function newsAdjustment(news) {
  return compareDecimal(news, '0') > 0 ? divideDecimal(news, '2', { scale: 2, rounding: ROUNDING.HALF_UP }) : '0';
}

async function calculateInstantFinancialEvidence({ account, ledger, deals, priorReceipts, classifyDeal }) {
  const opening = ledger.filter(entry => entry.type === 'DEPOSIT');
  const risk = readInstantRisk(account);
  if (!risk || opening.length !== 1 || opening[0].idempotencyKey !== 'provision:' + account.externalRef
    || !moneyEqual(opening[0].amount, risk.originalAllocation) || !moneyEqual(opening[0].balanceBefore, '0')
    || ledger.some(entry => entry.currency !== 'USD')) throw review('Instant opening balance or ledger currency could not be verified.');

  const closeDeals = new Map(deals.filter(deal => !OPEN_TYPES.has(deal.type)).map(deal => [deal.dealId, deal]));
  const openingDeals = new Map(deals.filter(deal => OPEN_TYPES.has(deal.type)).map(deal => [deal.dealId, deal]));
  const realized = new Map();
  const costEntries = [];
  let scaleCredits = '0';
  for (const entry of ledger) {
    if (entry.type === 'DEPOSIT') continue;
    if (entry.type === 'ADJUSTMENT' && entry.reason === 'INSTANT_SCALE_CREDIT'
      && entry.referenceType === 'SYSTEM' && entry.idempotencyKey === `instant-scale:${entry.referenceId}`
      && compareDecimal(entry.amount, '0') > 0) {
      scaleCredits = addDecimal(scaleCredits, entry.amount);
      continue;
    }
    if (entry.type === 'REALIZED_PNL' && entry.referenceType === 'DEAL' && closeDeals.has(entry.referenceId) && !realized.has(entry.referenceId)) {
      realized.set(entry.referenceId, entry.amount);
    } else if (COST_TYPES.has(entry.type) && (entry.type === 'SWAP' || compareDecimal(entry.amount, '0') <= 0)) {
      if (!moneyEqual(entry.amount, '0')) costEntries.push(entry);
    } else if ((entry.type === 'WITHDRAWAL' && entry.reason === 'INSTANT_GROSS_REWARD_DISTRIBUTION')
      || (entry.type === 'ADJUSTMENT' && entry.reason === 'INSTANT_NEWS_ADJUSTMENT')) {
      const expected = priorReceipts.find(receipt =>
        (entry.type === 'WITHDRAWAL' ? receipt.grossLedgerEntryId : receipt.newsLedgerEntryId) === entry.entryId,
      );
      const expectedAmount = entry.type === 'WITHDRAWAL' ? expected?.grossAmount : expected?.newsAdjustment;
      if (!expected || !moneyEqual(entry.amount, subtractDecimal('0', expectedAmount))) {
        throw review('A previous Instant debit lacks a matching settlement receipt.');
      }
    } else {
      throw review('An unclassified balance movement requires Instant settlement review.');
    }
  }

  for (const [dealId, deal] of closeDeals) {
    if (!moneyEqual(realized.get(dealId) ?? '0', deal.realizedPnl)) throw review('A closed deal disagrees with its realized ledger entry.');
  }
  const balance = sum(ledger.map(entry => entry.amount));
  if (!moneyEqual(balance, account.state.balance)) throw review('Instant ledger did not reconcile to the current trading balance.');
  const principal = risk.scaledAllocation ?? risk.originalAllocation;
  if (!moneyEqual(scaleCredits, subtractDecimal(principal, risk.originalAllocation))) {
    throw review('Instant scaling ledger does not match the account allocation.');
  }
  const net = subtractDecimal(balance, principal);
  const knownEntries = new Set(ledger.map(entry => entry.entryId));
  if (priorReceipts.some(receipt => !knownEntries.has(receipt.grossLedgerEntryId)
    || (receipt.newsLedgerEntryId && (!knownEntries.has(receipt.newsLedgerEntryId) || !receipt.newsEvidenceDealIds?.length)))) {
    throw review('Prior Instant settlement evidence is incomplete.');
  }

  const priorDealIds = priorReceipts.flatMap(receipt => receipt.newsEvidenceDealIds ?? []);
  const consumed = new Set(priorDealIds);
  if (consumed.size !== priorDealIds.length || priorDealIds.some(id => !closeDeals.has(id))) {
    throw review('A prior Instant news batch has conflicting close evidence.');
  }
  const costDealIds = new Set(costEntries.filter(entry => entry.referenceType === 'DEAL').map(entry => entry.referenceId));
  const costPositionIds = new Set(costEntries.filter(entry => entry.referenceType === 'POSITION').map(entry => entry.referenceId));
  for (const [openingId, deal] of openingDeals) {
    if (deal.positionId && (costDealIds.has(openingId) || !moneyEqual(deal.commission ?? '0', '0')
      || !moneyEqual(deal.swap ?? '0', '0'))) costPositionIds.add(String(deal.positionId));
  }
  const evidenceDealIds = [];
  const calendarEvidence = [];
  for (const [dealId, deal] of closeDeals) {
    if (consumed.has(dealId)) continue;
    if (!realized.has(dealId) && !costDealIds.has(dealId) && !costPositionIds.has(String(deal.positionId))
      && moneyEqual(deal.commission ?? '0', '0') && moneyEqual(deal.swap ?? '0', '0')) continue;
    const evidence = await classifyDeal(dealId);
    if (evidence?.status === 'QUALIFYING') evidenceDealIds.push(dealId);
    else if (evidence?.status !== 'NON_QUALIFYING') {
      if (evidence?.reviewReasons?.some(reason => reason.startsWith('CALENDAR_') || reason === 'NEWS_WINDOW_OPEN')) {
        throw new AppError('This reward needs review because a relevant news window or its calendar evidence is incomplete.', {
          statusCode: 409, code: 'INSTANT_CALENDAR_EVIDENCE_REVIEW',
        });
      }
      throw review('An Instant close has incomplete news evidence.');
    }
    if (evidence.captureReferences?.length) calendarEvidence.push({
      dealId, relevanceVersion: evidence.relevanceVersion, status: evidence.status,
      captures: evidence.captureReferences, events: evidence.matchedEvents,
    });
  }
  evidenceDealIds.sort();
  calendarEvidence.sort((left, right) => left.dealId.localeCompare(right.dealId));

  const allocations = attributeInstantTradingCosts({ deals, costEntries, trackedCloseIds: new Set([...consumed, ...evidenceDealIds]) });
  function netNews(ids) {
    return sum(ids.map(id => {
      const costs = allocations.get(id) ?? [];
      return addDecimal(realized.get(id) ?? '0', sum(costs.map(cost => cost.amount)));
    }));
  }
  for (const receipt of priorReceipts) {
    const ids = receipt.newsEvidenceDealIds ?? [];
    if (!ids.length) continue;
    const sameCosts = receipt.newsCostEvidenceDigest
      ? instantNewsCostDigest(ids, allocations) === receipt.newsCostEvidenceDigest
      : ids.every(id => (allocations.get(id) ?? []).every(cost => cost.kind === 'CLOSE_COMMISSION'));
    if (!sameCosts || !moneyEqual(newsAdjustment(netNews(ids)), receipt.newsAdjustment)) {
      throw review('Trading costs on a settled news batch changed and require reconciliation.');
    }
  }
  const news = netNews(evidenceDealIds);
  const adjustment = newsAdjustment(news);
  const eligibleCents = divideDecimal(
    multiplyDecimal(subtractDecimal(net, adjustment), '100'), '1',
    { scale: 0, rounding: ROUNDING.FLOOR },
  );
  return {
    unclaimedNetRealizedProfitUsd: net,
    netUnadjustedNewsPnlUsd: news,
    eligibleProfitBeforeReservationsCents: eligibleCents,
    newsAdjustmentUsd: adjustment,
    newsBatchId: evidenceDealIds.length
      ? 'instant-news:' + createHash('sha256').update(JSON.stringify(evidenceDealIds)).digest('hex') : null,
    newsEvidenceDealIds: evidenceDealIds,
    ...(evidenceDealIds.length && { newsCostEvidenceDigest: instantNewsCostDigest(evidenceDealIds, allocations) }),
    ...(calendarEvidence.length && {
      newsCalendarSnapshotIds: [...new Set(calendarEvidence.flatMap(row => row.captures.map(capture => capture.snapshotVersion)))].sort(),
      newsCalendarEvidenceDigest: createHash('sha256').update(JSON.stringify(calendarEvidence)).digest('hex'),
    }),
    postingScale: 18,
  };
}

function createInstantFinancialEvidenceReader({ newsEvidence, ledgerModel = AccountLedger, dealModel = Deal, receiptModel = InstantSettlementReceipt }) {
  return async ({ account, tenantId, accountId, session, evaluatedAt }) => {
    const scope = { tenantId, accountId };
    // Mongo transactions use one session sequentially.
    const ledger = await ledgerModel.find(scope).session(session).lean();
    const deals = await dealModel.find(scope).session(session).lean();
    const priorReceipts = await receiptModel.find(scope).session(session).lean();
    return calculateInstantFinancialEvidence({
      account, ledger, deals, priorReceipts,
      classifyDeal: dealId => newsEvidence.evaluate({ ...scope, evaluatedAt, dealId }),
    });
  };
}

module.exports = { createInstantFinancialEvidenceReader, calculateInstantFinancialEvidence };
