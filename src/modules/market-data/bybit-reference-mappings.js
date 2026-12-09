'use strict';

// These are reference prices for ACG simulation, not Bybit execution contracts.
// No automatic mapping by similar ticker or assumed USDT/USD conversion.
// Enable each symbol only after operator review of pricing, sessions and open exposure.
const REFERENCE_MAPPINGS = Object.freeze({
  BTCUSD: Object.freeze({category:'inverse', providerSymbol:'BTCUSD', assetClass:'CRYPTO'}),
  ETHUSD: Object.freeze({category:'inverse', providerSymbol:'ETHUSD', assetClass:'CRYPTO'}),
  EURUSD: Object.freeze({category:'linear', providerSymbol:'EURUSDUSDT', assetClass:'FOREX'}),
  GBPUSD: Object.freeze({category:'linear', providerSymbol:'GBPUSDUSDT', assetClass:'FOREX'}),
  USDJPY: Object.freeze({category:'linear', providerSymbol:'USDJPYUSDT', assetClass:'FOREX'}),
  XAUUSD: Object.freeze({category:'linear', providerSymbol:'XAUUSDT', assetClass:'METAL'}),
  XAGUSD: Object.freeze({category:'linear', providerSymbol:'XAGUSDT', assetClass:'METAL'}),
});
function resolveReferenceMapping(symbol, assetClass, approved) {
  const mapping = REFERENCE_MAPPINGS[symbol];
  return approved?.has(symbol) && mapping?.assetClass === assetClass ? mapping : null;
}
module.exports = { REFERENCE_MAPPINGS, resolveReferenceMapping };
