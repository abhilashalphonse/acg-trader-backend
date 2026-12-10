'use strict';

const { readFileSync } = require('node:fs');
const { ACG_INSTRUMENT_CATALOG } = require('../../src/modules/instruments/instrument-catalog');

const CASH_ALIASES = Object.freeze({
  US500: 'SP500.s', US100: 'NAS100.s', US30: 'DJ30.s', ESP35: 'ES35.s',
  JPN225: 'Nikkei225.s', AUS200: 'SPI200.s', WTIUSD: 'USOUSD.s', XBRUSD: 'UKOUSD.s',
  NGASUSD: 'NG-Cs', GASOLINE: 'GAS-Cs', COPPER: 'COPPER-Cs', WHEAT: 'Wheat-Cs',
  SOYBEAN: 'Soybean-Cs', SUGAR: 'Sugar-Cs', COFFEE: 'Coffee-Cs', COCOA: 'Cocoa-Cs', COTTON: 'Cotton-Cs',
  'BRK.B': 'BRKB', ALGOUSD: 'ALGUSD', ATOMUSD: 'ATMUSD', AVAXUSD: 'AVAUSD',
  DOGEUSD: 'DOGUSD', LINKUSD: 'LNKUSD', NEARUSD: 'NERUSD',
});

const PATH_GROUPS = Object.freeze({
  FOREX: /^Forex \.s\\/, METAL: /^(?:Gold \.s|Silver \.s|Commodities\.s)\\/,
  INDEX: /^Indices(?:-JP)?\.s\\/, ENERGY: /^(?:Oil\.s|Commodities\.s)\\/,
  OTHER: /^Commodities\.s\\/, EQUITY: /^Equity-US\\/, CRYPTO: /^Cryptos\\/,
});

function mapCatalog(inventory) {
  const broker = new Map(inventory.symbols.map(item => [item.name, item]));
  const mapped = [];
  const review = [];
  for (const instrument of ACG_INSTRUMENT_CATALOG) {
    const { symbol, assetClass, quoteCurrency, baseCurrency } = instrument;
    const suffix = ['FOREX', 'METAL', 'INDEX', 'ENERGY'].includes(assetClass) ? '.s' : '';
    const name = CASH_ALIASES[symbol] || `${symbol}${suffix}`;
    const candidate = broker.get(name);
    if (!candidate || candidate.trade_mode !== 4 || !PATH_GROUPS[assetClass]?.test(candidate.path) ||
        candidate.currency_profit !== quoteCurrency || (assetClass === 'FOREX' && candidate.currency_base !== baseCurrency)) {
      review.push({ symbol, assetClass, candidate: candidate?.name || null,
        reason: !candidate ? 'No confirmed broker symbol' : 'Review product, currency, or trading status' });
      continue;
    }
    mapped.push({ symbol, brokerSymbol: candidate.name, assetClass, quoteCurrency, description: candidate.description });
  }
  return { server: inventory.server, brokerInstrumentCount: broker.size, mapped, review };
}

if (require.main === module) {
  const inventory = JSON.parse(readFileSync(process.argv[2], 'utf8').trim().split(/\r?\n/, 1)[0]);
  process.stdout.write(`${JSON.stringify(mapCatalog(inventory), null, 2)}\n`);
}

module.exports = { mapCatalog };
