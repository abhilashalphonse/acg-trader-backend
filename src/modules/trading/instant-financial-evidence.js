'use strict';

const { createHash } = require('node:crypto');
const { AppError } = require('../../shared/errors/app-error');
const { addDecimal, compareDecimal, divideDecimal, multiplyDecimal, ROUNDING, subtractDecimal } = require('../../shared/decimal/decimal');
const { AccountLedger } = require('./account-ledger.model');
const { Deal } = require('./deal.model');
const { InstantSettlementReceipt } = require('./instant-settlement-receipt.model');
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

const OPEN_TYPES = new Set(['OPEN', 'REVERSE_OPEN']);
const COST_TYPES = new Set(['COMMISSION', 'SWAP']);

async function calculateInstantFinancialEvidence({ account, ledger, deals, priorReceipts, classifyDeal }) {
  const opening = ledger.filter(entry => entry.type === 'DEPOSIT');
  const risk = readInstantRisk(account);
  if (!risk || opening.length !== 1 || opening[0].idempotencyKey !== 'provision:' + account.externalRef
    || !moneyEqual(opening[0].amount, risk.originalAllocation) || !moneyEqual(opening[0].balanceBefore, '0')
    || ledger.some(entry => entry.currency !== 'USD')) throw review('Instant opening balance or ledger currency could not be verified.');

  const closeDeals = new Map(deals.filter(deal => !OPEN_TYPES.has(deal.type)).map(deal => [deal.dealId, deal]));
  const allDeals = new Map(deals.map(deal => [deal.dealId, deal]));
  const realized = new Map();
  const directCloseCosts = new Map();
  const unallocatedCosts = [];
  for (const entry of ledger) {
    if (entry.type === 'DEPOSIT') continue;
    if (entry.type === 'REALIZED_PNL' && entry.referenceType === 'DEAL' && closeDeals.has(entry.referenceId) && !realized.has(entry.referenceId)) {
      realized.set(entry.referenceId, entry.amount);
    } else if (COST_TYPES.has(entry.type) && compareDecimal(entry.amount, '0') <= 0) {
      if (entry.type === 'COMMISSION' && entry.referenceType === 'DEAL' && closeDeals.has(entry.referenceId)) {
        directCloseCosts.set(entry.referenceId, addDecimal(directCloseCosts.get(entry.referenceId) ?? '0', entry.amount));
      } else if (!moneyEqual(entry.amount, '0')) {
        unallocatedCosts.push(entry);
      }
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
  const net = subtractDecimal(balance, risk.originalAllocation);
  const knownEntries = new Set(ledger.map(entry => entry.entryId));
  if (priorReceipts.some(receipt => !knownEntries.has(receipt.grossLedgerEntryId)
    || (receipt.newsLedgerEntryId && (!knownEntries.has(receipt.newsLedgerEntryId) || !receipt.newsEvidenceDealIds?.length)))) {
    throw review('Prior Instant settlement evidence is incomplete.');
  }

  const consumed = new Set(priorReceipts.flatMap(receipt => receipt.newsEvidenceDealIds ?? []));
  const evidenceDealIds = [];
  for (const [dealId] of closeDeals) {
    if (consumed.has(dealId) || (!realized.has(dealId) && !directCloseCosts.has(dealId))) continue;
    const evidence = await classifyDeal(dealId);
    if (evidence?.status === 'QUALIFYING') evidenceDealIds.push(dealId);
    else if (evidence?.status !== 'NON_QUALIFYING') throw review('An Instant close has incomplete news evidence.');
  }
  evidenceDealIds.sort();

  // The balance already includes all costs. Attribute a direct close commission
  // once to its own news deal. Shared or unknown costs need a separate policy.
  const qualifyingPositions = new Set(evidenceDealIds.map(id => String(closeDeals.get(id).positionId || '')));
  if (evidenceDealIds.length && unallocatedCosts.some(entry => {
    const positionId = entry.referenceType === 'DEAL' ? allDeals.get(entry.referenceId)?.positionId : null;
    return !positionId || qualifyingPositions.has('') || qualifyingPositions.has(String(positionId));
  })) {
    throw review('Trading costs on this account require news batch attribution review.');
  }
  const news = sum(evidenceDealIds.map(id => addDecimal(realized.get(id) ?? '0', directCloseCosts.get(id) ?? '0')));
  const adjustment = compareDecimal(news, '0') > 0
    ? divideDecimal(news, '2', { scale: 2, rounding: ROUNDING.HALF_UP }) : '0';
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
