'use strict';

const { compareDecimal, multiplyDecimal } = require('../../shared/decimal/decimal');
const { isInstantProduct } = require('./instant-execution-policy');
const { AppError } = require('../../shared/errors/app-error');
const version = 'ACG_2STEP_V3';
const field = (account, key) => account?.metadata?.get?.(key) ?? account?.metadata?.[key];

function eligible(account) {
  if (!account || account.instantRisk || isInstantProduct(account.metadata)
    || field(account, 'challengeType') !== 'TWO_STEP' || !field(account, 'fundedAccountId')) return false;
  const phase = String(field(account, 'phase'));
  const declared = field(account, 'accountType');
  if (declared && declared !== account.accountType) return false;
  if (account.accountType === 'FUNDED') return phase === '2';
  return account.accountType === 'CHALLENGE' && (phase === '1' || phase === '2');
}
function active(account) {
  return eligible(account) && account.exposureV3?.version === version && !!account.exposureV3.activatedAt;
}
function conflict() {
  return new AppError('Exposure agreement does not match this challenge', { statusCode: 409, code: 'EXPOSURE_CONFLICT' });
}
function provision(input) {
  const receipt = field(input, 'exposureReceipt');
  if (receipt == null) return {};
  if (!eligible(input) || field(input,'exposureVersion') !== version || !/^[a-f0-9]{64}$/.test(receipt)) throw conflict();
  return { exposureV3: { version, receipt, activatedAt: new Date() } };
}
function marginCap(account, configured) {
  if (!active(account)) return configured;
  return configured && compareDecimal(configured, '50') < 0 ? configured : '50';
}
function leverageCap(account, instrument) {
  return active(account) && String(instrument?.symbol).toUpperCase() === 'XAUUSD' ? 25 : Infinity;
}
function atLossThreshold(initial, valuation) {
  return valuation.valuationStatus === 'LIVE' && valuation.floatingPnl != null && compareDecimal(initial, '0') > 0
    && compareDecimal(valuation.floatingPnl, multiplyDecimal(initial, '-0.03')) <= 0;
}
module.exports = { version, field, eligible, active, conflict, provision, marginCap, leverageCap, atLossThreshold };
