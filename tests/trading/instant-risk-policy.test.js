'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { instantAccountFields } = require('./fixtures/instant-risk');
const {
  readInstantRisk, evaluateInstantRisk, validateInstantRiskForOpen, latchInstantDailyPause, planInstantScale, advanceInstantHighWater,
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

test('scaling retains the dollar drawdown buffer and adopts scaled daily and floating thresholds', () => {
  const instant = account();
  advanceInstantHighWater(instant, '5100');
  const before = readInstantRisk(instant);
  assert.equal(before.permanentFloor, '4800');
  const { credit, ...riskUpdate } = planInstantScale(instant, 5000, 7500);
  Object.assign(instant.instantRisk, riskUpdate);
  instant.state.dailyStartEquity = '7500';
  assert.equal(credit, '2500');
  const scaled = readInstantRisk(instant);
  assert.deepEqual([scaled.highWaterBalance, scaled.permanentFloor, scaled.dailyLossLimit, scaled.floatingLossLimit],
    ['7600', '7300', '225', '225']);
  advanceInstantHighWater(instant, '7700');
  assert.equal(readInstantRisk(instant).permanentFloor, '7300');
  advanceInstantHighWater(instant, '7800');
  assert.equal(readInstantRisk(instant).permanentFloor, '7350');
  instant.state.dailyStartEquity = '7800';
  assert.equal(evaluate(instant, '7575.0001', '-224.9999').dailyPaused, false);
  assert.equal(evaluate(instant, '7575', '-224.9999').dailyPaused, true);
  const floating = evaluate(instant, '7600', '-225');
  assert.equal(floating.reason, 'FLOATING_LOSS_LIMIT_REACHED');
  assert.equal(floating.evidence.limitAmount, '225');
  assert.equal(evaluate(instant, '7350').evidence.limitAmount, '450');
});

test('scaling preserves a locked floor at each step even when the new trailing formula is lower', () => {
  const instant = account();
  advanceInstantHighWater(instant, '5300');
  assert.equal(readInstantRisk(instant).permanentFloor, '5000');
  const first = planInstantScale(instant, 5000, 7500);
  Object.assign(instant.instantRisk, first);
  assert.equal(readInstantRisk(instant).floorLocked, true);
  assert.equal(readInstantRisk(instant).permanentFloor, '7500');
  assert.equal(evaluate(instant, '7500').reason, 'MAX_LOSS_LIMIT_REACHED');
  const second = planInstantScale(instant, 7500, 11250);
  Object.assign(instant.instantRisk, second);
  assert.equal(readInstantRisk(instant).floorLocked, true);
  assert.equal(readInstantRisk(instant).permanentFloor, '11250');
  assert.equal(evaluate(instant, '11500', '-337.5').reason, 'FLOATING_LOSS_LIMIT_REACHED');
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
