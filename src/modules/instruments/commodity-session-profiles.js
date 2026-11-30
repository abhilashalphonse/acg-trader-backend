'use strict';

// ACG's product-session policy for commodities with independently reviewed
// 23-hour trading. These are not Twelve Data feed-availability guarantees.
// America/New_York makes 17:00-18:00 ET daily breaks DST-safe instead of
// assuming the same UTC maintenance window all year.
//
// Sources:
// CME gold (GC) contract: Sunday–Friday 18:00–17:00 ET, 17:00–18:00 break
// https://www.cmegroup.com/markets/metals/precious/gold/specs
// FOREX.com metals: XAU/XAG spot and XPT/XPD futures CFDs have a daily 17–18 ET break
// https://www.forex.com/en/help-and-support/metals/
// CME energy & COMEX copper trading sessions:
// https://www.cmegroup.com/markets/energy/crude-oil/light-sweet-crude.html
// https://www.cmegroup.com/markets/energy/natural-gas/natural-gas.html
// https://www.cmegroup.com/markets/metals/base/copper.html
//
// This mapping deliberately excludes XBRUSD (ICE/Brent) and agricultural,
// soft-commodity and livestock symbols; their native sessions differ. Only add
// a symbol when its *ACG product* session schedule is independently validated.
const NEW_YORK_23_HOUR_SESSIONS = Object.freeze([
  Object.freeze({days: Object.freeze([0]), open:'18:00', close:'23:59'}),
  Object.freeze({days: Object.freeze([1,2,3,4]), open:'00:00', close:'17:00'}),
  Object.freeze({days: Object.freeze([1,2,3,4]), open:'18:00', close:'23:59'}),
  Object.freeze({days: Object.freeze([5]), open:'00:00', close:'17:00'}),
]);

const METAL_23_HOUR_SYMBOLS = Object.freeze(['XAUUSD','XAGUSD','XPTUSD','XPDUSD','COPPER']);
const NYMEX_23_HOUR_SYMBOLS = Object.freeze(['WTIUSD','NGASUSD','GASOLINE','HEATOIL']);
const SUPPORTED_DAILY_BREAK_SYMBOLS = Object.freeze([...METAL_23_HOUR_SYMBOLS,...NYMEX_23_HOUR_SYMBOLS]);

function commoditySessionProfile(symbol) {
  const key=String(symbol || '').trim().toUpperCase();
  if (!SUPPORTED_DAILY_BREAK_SYMBOLS.includes(key)) return null;
  return {
    timezone:'America/New_York',
    tradingSessions:NEW_YORK_23_HOUR_SESSIONS.map(session=>({
      days:[...session.days],open:session.open,close:session.close,
    })),
  };
}

module.exports={
  NEW_YORK_23_HOUR_SESSIONS,
  METAL_23_HOUR_SYMBOLS,
  NYMEX_23_HOUR_SYMBOLS,
  SUPPORTED_DAILY_BREAK_SYMBOLS,
  commoditySessionProfile,
};
