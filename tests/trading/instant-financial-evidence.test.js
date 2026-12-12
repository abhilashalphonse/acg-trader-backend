'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { calculateInstantFinancialEvidence } = require('../../src/modules/trading/instant-financial-evidence');
const { attributeInstantTradingCosts } = require('../../src/modules/trading/instant-news-costs');
const { addDecimal } = require('../../src/shared/decimal/decimal');

function fixture() {
  const account = {
    accountType: 'FUNDED', riskTimezone: 'UTC', externalRef: 'fixture',
    instantRisk: { originalAllocation: '5000', highWaterBalance: '5500' },
    state: { balance: '5470' },
  };
  const deals = [
    { dealId: 'news-close', positionId: 'news-position', type: 'CLOSE', realizedPnl: '200' },
    { dealId: 'regular-close', positionId: 'regular-position', type: 'CLOSE', realizedPnl: '300' },
  ];
  const entry = values => ({ currency: 'USD', ...values });
  const ledger = [
    entry({ entryId: 'deposit', type: 'DEPOSIT', amount: '5000', idempotencyKey: 'provision:fixture', balanceBefore: '0' }),
    entry({ entryId: 'regular-pnl', type: 'REALIZED_PNL', amount: '300', referenceType: 'DEAL', referenceId: 'regular-close' }),
    entry({ entryId: 'news-pnl', type: 'REALIZED_PNL', amount: '200', referenceType: 'DEAL', referenceId: 'news-close' }),
    entry({ entryId: 'regular-cost', type: 'COMMISSION', amount: '-10', referenceType: 'DEAL', referenceId: 'regular-close' }),
    entry({ entryId: 'news-cost', type: 'COMMISSION', amount: '-20', referenceType: 'DEAL', referenceId: 'news-close' }),
  ];
  return {
    account, deals, ledger, priorReceipts: [],
    classifyDeal: async id => ({ status: id === 'news-close' ? 'QUALIFYING' : 'NON_QUALIFYING' }),
  };
}

test('a close commission reduces its own news result without subtracting it twice from account profit', async () => {
  const result = await calculateInstantFinancialEvidence(fixture());
  assert.equal(result.unclaimedNetRealizedProfitUsd, '470');
  assert.equal(result.netUnadjustedNewsPnlUsd, '180');
  assert.equal(result.newsAdjustmentUsd, '90');
  assert.equal(result.eligibleProfitBeforeReservationsCents, '38000');
});

test('opening costs for an unrelated position stay in the balance without changing the news adjustment', async () => {
  const data = fixture();
  data.account.state.balance = '5465';
  data.deals.push({ dealId: 'ordinary-open', positionId: 'regular-position', type: 'OPEN' });
  data.ledger.push({ type: 'COMMISSION', currency: 'USD', amount: '-5', referenceType: 'DEAL', referenceId: 'ordinary-open' });
  assert.equal((await calculateInstantFinancialEvidence(data)).eligibleProfitBeforeReservationsCents, '37500');
});

test('opening costs with missing fill evidence and unlinked costs require review', async () => {
  const data = fixture();
  data.account.state.balance = '5465';
  data.deals.push({ dealId: 'news-open', positionId: 'news-position', type: 'OPEN' });
  data.ledger.push({ entryId: 'opening-cost', type: 'COMMISSION', currency: 'USD', amount: '-5', referenceType: 'DEAL', referenceId: 'news-open' });
  await assert.rejects(calculateInstantFinancialEvidence(data), { code: 'INSTANT_FINANCIAL_EVIDENCE_REVIEW' });
  data.ledger.at(-1).referenceId = 'unlinked';
  await assert.rejects(calculateInstantFinancialEvidence(data), { code: 'INSTANT_FINANCIAL_EVIDENCE_REVIEW' });
});

const now = minute => new Date(Date.UTC(2026, 11, 12, 12, minute));
const addLedgerEntry = (data, entry) => {
  data.ledger.push({ currency: 'USD', ...entry });
  data.account.state.balance = addDecimal(data.account.state.balance, entry.amount);
};

function partialFixture() {
  const data = fixture();
  const closing = data.deals[0];
  closing.volume = '1';
  closing.executedAt = now(20);
  closing.commission = '5';
  data.ledger.find(entry => entry.entryId === 'news-cost').amount = '-5';
  data.account.state.balance = '5485';
  data.deals.push(
    { dealId: 'origin', positionId: 'news-position', type: 'OPEN', executedAt: now(0), volume: '4', commission: '20' },
    { dealId: 'earlier-close', positionId: 'news-position', type: 'PARTIAL_CLOSE', executedAt: now(10), volume: '2', realizedPnl: '0' },
    { dealId: 'later-close', positionId: 'news-position', type: 'CLOSE', executedAt: now(30), volume: '1', realizedPnl: '0' },
  );
  addLedgerEntry(data, { entryId: 'open-fee', referenceType: 'DEAL', referenceId: 'origin', amount: '-20', type: 'COMMISSION' });
  addLedgerEntry(data, {
    entryId: 'swap-charge', referenceType: 'POSITION', referenceId: 'news-position', amount: '-20', type: 'SWAP',
    metadata: new Map([['accruedAt', now(15).toISOString()], ['exposedVolume', '2']]),
  });
  return data;
}

test('partial close takes $5 of opening commission and $10 of swap exposure after an earlier partial close', async () => {
  const data = partialFixture();
  const result = await calculateInstantFinancialEvidence(data);
  assert.equal(result.unclaimedNetRealizedProfitUsd, '445');
  assert.equal(result.netUnadjustedNewsPnlUsd, '180');
  assert.equal(result.newsAdjustmentUsd, '90');
  assert.equal(result.eligibleProfitBeforeReservationsCents, '35500');
  assert.deepEqual(result.newsEvidenceDealIds, ['news-close']);
  const reordered = await calculateInstantFinancialEvidence({ ...data, deals: [...data.deals].reverse(), ledger: [...data.ledger].reverse() });
  assert.equal(reordered.newsCostEvidenceDigest, result.newsCostEvidenceDigest);
});

test('signed swap credit increases qualifying net and incomplete exposure or missing commission requires review', async () => {
  const data = partialFixture();
  addLedgerEntry(data, { entryId: 'swap-credit', type: 'SWAP', referenceType: 'DEAL', referenceId: 'news-close', amount: '2' });
  assert.equal((await calculateInstantFinancialEvidence(data)).netUnadjustedNewsPnlUsd, '182');
  const incomplete = partialFixture();
  incomplete.ledger.find(entry => entry.entryId === 'swap-charge').metadata.set('exposedVolume', 'malformed');
  await assert.rejects(calculateInstantFinancialEvidence(incomplete), { code: 'INSTANT_FINANCIAL_EVIDENCE_REVIEW' });
  const ambiguous = partialFixture();
  ambiguous.ledger.find(entry => entry.entryId === 'swap-charge').metadata.set('accruedAt', now(10).toISOString());
  await assert.rejects(calculateInstantFinancialEvidence(ambiguous), { code: 'INSTANT_FINANCIAL_EVIDENCE_REVIEW' });
  const missing = partialFixture();
  missing.ledger = missing.ledger.filter(entry => entry.entryId !== 'open-fee');
  missing.account.state.balance = addDecimal(missing.account.state.balance, '20');
  await assert.rejects(calculateInstantFinancialEvidence(missing), { code: 'INSTANT_FINANCIAL_EVIDENCE_REVIEW' });
});

test('shared cost rounds at ledger precision and conserves the original charge over three partial closes', () => {
  const deals = [
    { dealId: 'open', positionId: 'position', type: 'OPEN', volume: '3', executedAt: now(0) },
    ...[1, 2, 3].map(index => ({ dealId: 'close-' + index, type: 'PARTIAL_CLOSE', positionId: 'position', volume: '1', executedAt: now(index) })),
  ];
  const attributed = attributeInstantTradingCosts({
    deals, trackedCloseIds: new Set(['close-1', 'close-2', 'close-3']),
    costEntries: [{ entryId: 'fee', type: 'COMMISSION', referenceType: 'DEAL', referenceId: 'open', amount: '-0.01' }],
  });
  const shares = [...attributed.values()].map(([cost]) => cost.amount);
  assert.deepEqual(shares, ['-0.003333333333333333', '-0.003333333333333334', '-0.003333333333333333']);
  assert.equal(shares.reduce(addDecimal, '0'), '-0.01');
});

test('a later batch cannot consume the old news costs and a late correction to a settled close blocks further settlement', async () => {
  const data = partialFixture();
  const first = await calculateInstantFinancialEvidence(data);
  addLedgerEntry(data, { entryId: 'debit', type: 'WITHDRAWAL', reason: 'INSTANT_GROSS_REWARD_DISTRIBUTION', amount: '-100' });
  addLedgerEntry(data, { entryId: 'news-adjustment', type: 'ADJUSTMENT', reason: 'INSTANT_NEWS_ADJUSTMENT', amount: '-90' });
  data.priorReceipts.push({
    grossLedgerEntryId: 'debit', grossAmount: '100', newsLedgerEntryId: 'news-adjustment', newsAdjustment: '90',
    newsEvidenceDealIds: first.newsEvidenceDealIds, newsCostEvidenceDigest: first.newsCostEvidenceDigest,
  });
  data.classifyDeal = async id => ({ status: id === 'later-close' ? 'QUALIFYING' : 'NON_QUALIFYING' });
  const next = await calculateInstantFinancialEvidence(data);
  assert.deepEqual(next.newsEvidenceDealIds, ['later-close']);
  assert.equal(next.netUnadjustedNewsPnlUsd, '-15');
  assert.equal(next.newsAdjustmentUsd, '0');
  addLedgerEntry(data, { entryId: 'late-close-credit', type: 'SWAP', referenceType: 'DEAL', referenceId: 'news-close', amount: '2' });
  await assert.rejects(calculateInstantFinancialEvidence(data), { code: 'INSTANT_FINANCIAL_EVIDENCE_REVIEW' });
});
