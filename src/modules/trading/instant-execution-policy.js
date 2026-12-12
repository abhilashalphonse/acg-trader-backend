'use strict';

const { AppError } = require('../../shared/errors/app-error');
const { compareDecimal } = require('../../shared/decimal/decimal');
const { COMMODITIES } = require('../instruments/instrument-catalog');
const { normalizeSymbol } = require('../market-data/market.utils');

const INSTANT_PRODUCT = 'ACG_INSTANT';
const INSTANT_RISK_POLICY_VERSION = 'ACG_INSTANT_V5';
const MAX_MARGIN_USAGE_PERCENT = '50';
const INSTANT_MINIMUM_LOT = '0.01';
const INSTANT_FX_SYMBOLS = Object.freeze([
  'AUDCAD', 'AUDCHF', 'AUDJPY', 'AUDNZD', 'AUDSGD', 'AUDUSD', 'CADCHF', 'CADJPY', 'CHFJPY',
  'EURAUD', 'EURCAD', 'EURCHF', 'EURCNH', 'EURCZK', 'EURDKK', 'EURGBP', 'EURHUF', 'EURJPY',
  'EURNZD', 'EURSGD', 'EURTRY', 'EURUSD', 'GBPAUD', 'GBPCAD', 'GBPCHF', 'GBPJPY', 'GBPNZD',
  'GBPSGD', 'GBPUSD', 'NZDCAD', 'NZDCHF', 'NZDJPY', 'NZDSGD', 'NZDUSD', 'USDCAD', 'USDCHF',
  'USDCZK', 'USDDKK', 'USDHUF', 'USDJPY', 'USDMXN', 'USDNOK', 'USDSEK', 'USDSGD', 'USDTRY', 'USDZAR',
]);
const instantFxSymbols = new Set(INSTANT_FX_SYMBOLS);
const LEVERAGE_CAPS = Object.freeze({
  FOREX: 50,
  METAL: 15,
  COMMODITY: 15,
  ENERGY: 15,
  INDEX: 15,
  CRYPTO: 2,
});
const commoditySymbols = new Set(
  COMMODITIES.filter(spec => spec.assetClass === 'OTHER').map(spec => spec.symbol),
);

function isInstantProduct(metadata) {
  const product = metadata instanceof Map ? metadata.get('commercialProduct') : metadata?.commercialProduct;
  return product === INSTANT_PRODUCT;
}

function isInstantFxSymbol(symbol) {
  return instantFxSymbols.has(normalizeSymbol(symbol));
}

function instantLeverageCap(instrument) {
  const assetClass = String(instrument.assetClass || '').trim().toUpperCase();
  const symbol = normalizeSymbol(instrument.symbol);
  // The catalog uses OTHER both as an extension point and for known commodities.
  const policyClass = assetClass === 'OTHER' && commoditySymbols.has(symbol) ? 'COMMODITY' : assetClass;
  if (!Object.hasOwn(LEVERAGE_CAPS, policyClass)) {
    throw new AppError('Symbol is not allowed for this Instant account', {
      statusCode: 403,
      code: 'SYMBOL_NOT_ALLOWED',
      details: { symbol, assetClass },
    });
  }
  return LEVERAGE_CAPS[policyClass];
}

function instantMarginUsageCap(configuredLimit) {
  if (configuredLimit != null && compareDecimal(configuredLimit, '0') > 0
      && compareDecimal(configuredLimit, MAX_MARGIN_USAGE_PERCENT) < 0) {
    return configuredLimit;
  }
  return MAX_MARGIN_USAGE_PERCENT;
}

module.exports = {
  INSTANT_PRODUCT,
  INSTANT_RISK_POLICY_VERSION,
  INSTANT_MINIMUM_LOT,
  INSTANT_FX_SYMBOLS,
  LEVERAGE_CAPS,
  INSTANT_COMMODITY_SYMBOLS: Object.freeze([...commoditySymbols]),
  isInstantProduct,
  isInstantFxSymbol,
  instantLeverageCap,
  instantMarginUsageCap,
};
