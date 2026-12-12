'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { instantAccountFields } = require('./fixtures/instant-risk');
const {
  readInstantRisk, evaluateInstantRisk, validateInstantRiskForOpen, latchInstantDailyPause,
} = require('../../src/modules/trading/instant-risk-policy');
const {
  applyCloseAccountAndPositionMutation, applyOpenAccountMutation,
} = require('../../src/modules/trading/market-order.service');

function account() {
  return {
    ...instantAccountFields('2026-09-26', { originalAllocation: '5000' }),
    financialRevision: 7,
    status: 'ACTIVE',
    state: {
      balance: '5000', equity: '5000', floatingPnl: '0',
      realizedPnlToday: '0', usedMargin: '100', dailyStartEquity: '5000',
    },
  };
}

function evaluate(account, equity, floatingPnl = '0') {
  return evaluateInstantRisk({
    instantRisk: readInstantRisk(account),
    riskDayKey: account.riskDayKey,
    dailyStartEquity: account.state.dailyStartEquity,
    equity, floatingPnl,
  });
}

function close(account, realizedPnl, commission = '0') {
  const position = { openVolume: '1', margin: '100', realizedPnl: '0', commissionPaid: '0' };
  class LedgerRow { constructor(data) { Object.assign(this, data); } }
  return applyCloseAccountAndPositionMutation({
    account, position,
    plan: { realizedPnl, commission, fullClose: true, remainingVolume: '0', releasedMargin: '100' },
    deal: { dealId: 'd1' },
    clientOrderId: 'test',
    ledgerModel: LedgerRow,
    now: new Date('2026-09-26T14:00:00.000Z'),
    flatAfterClose: true,
  });
}

test('only final net committed trading balance ratchets the 6% Instant high-water and floor', () => {
  const instant = account();
  assert.equal(readInstantRisk(instant).permanentFloor, '4700');

  applyOpenAccountMutation(instant, { projectedAccountState: {
    ...instant.state, floatingPnl: '1000', equity: '6000',
  } });
  assert.equal(readInstantRisk(instant).highWaterBalance, '5000');
  const ledgers = close(instant, '300', '2');
  assert.equal(ledgers[0].balanceAfter, '5300');
  assert.equal(instant.state.balance, '5298');
  assert.equal(instant.financialRevision, 9);
  assert.equal(readInstantRisk(instant).highWaterBalance, '5298');
  assert.equal(readInstantRisk(instant).permanentFloor, '4998');
  close(instant, '100');
  assert.equal(readInstantRisk(instant).permanentFloor, '5000');
  close(instant, '-125');
  assert.equal(readInstantRisk(instant).permanentFloor, '5000');
  assert.equal(readInstantRisk(instant).highWaterBalance, '5398');
});

test('hard losses use exact equity/floating equality and origination allocation', () => {
  const instant = account();
  assert.equal(evaluate(instant, '4700.000000001', '-149.999999999').breached, false);
  const floor = evaluate(instant, '4700');
  assert.equal(floor.reason, 'MAX_LOSS_LIMIT_REACHED');
  assert.equal(floor.evidence.breachAmount, '0');
  const floating = evaluate(instant, '4900', '-150');
  assert.equal(floating.reason, 'FLOATING_LOSS_LIMIT_REACHED');
  assert.deepEqual(floating.evidence.triggeredRules, ['FLOATING_LOSS']);
  const both = evaluate(instant, '4700', '-151');
  assert.deepEqual(both.evidence.triggeredRules, ['MAX_DRAWDOWN', 'FLOATING_LOSS']);
  assert.equal(both.evidence.dailyPaused, true);
});

test('daily loss latch survives recovery but is scoped to the next evaluated UTC day', () => {
  const instant = account();
  const hit = evaluate(instant, '4850');
  assert.equal(hit.breached, false);
  assert.equal(hit.dailyPaused, true);
  latchInstantDailyPause(instant, hit);
  assert.equal(instant.instantRisk.dailyPausedRiskDayKey, '2026-09-26');
  assert.equal(evaluate(instant, '5000').dailyPaused, true);
  assert.throws(() => validateInstantRiskForOpen(instant, '2026-09-26'), { code: 'INSTANT_DAILY_LOSS_PAUSED' });
  assert.throws(() => validateInstantRiskForOpen(instant, '2026-09-27'), { code: 'INSTANT_RISK_DAY_PENDING' });
  instant.riskDayKey = '2026-09-27';
  latchInstantDailyPause(instant, hit); // delayed event from the previous day
  assert.doesNotThrow(() => validateInstantRiskForOpen(instant, '2026-09-27'));
  instant.riskSequence = 1;
  assert.throws(() => validateInstantRiskForOpen(instant, '2026-09-27'), { code: 'RISK_STATE_UNRESOLVED' });
});
