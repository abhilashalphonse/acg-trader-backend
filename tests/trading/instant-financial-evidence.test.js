'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { calculateInstantFinancialEvidence } = require('../../src/modules/trading/instant-financial-evidence');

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

test('shared opening costs and unlinked charges on a qualifying position require review', async () => {
  const data = fixture();
  data.account.state.balance = '5465';
  data.deals.push({ dealId: 'news-open', positionId: 'news-position', type: 'OPEN' });
  data.ledger.push({ type: 'COMMISSION', currency: 'USD', amount: '-5', referenceType: 'DEAL', referenceId: 'news-open' });
  await assert.rejects(calculateInstantFinancialEvidence(data), { code: 'INSTANT_FINANCIAL_EVIDENCE_REVIEW' });
  data.ledger.at(-1).referenceId = 'unlinked';
  await assert.rejects(calculateInstantFinancialEvidence(data), { code: 'INSTANT_FINANCIAL_EVIDENCE_REVIEW' });
});
