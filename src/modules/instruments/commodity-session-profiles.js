'use strict';

// ACG simulated CFD product sessions mapped from the reference instrument's
// listed exchange hours. Twelve Data is a composite provider; its HTTP/WS
// availability is not a claim that our product remains executable. No session
// here creates prices. All local clocks use IANA time zones (DST-safe).
//
// Source references by market:
// CME metals/energy (Sun-Fri 18:00–17:00 ET with 17:00–18:00 ET daily break):
// https://www.cmegroup.com/markets/metals/precious/gold/specs
// https://www.forex.com/en/help-and-support/metals/
// https://www.cmegroup.com/markets/energy/crude-oil/light-sweet-crude.html
// https://www.cmegroup.com/markets/metals/base/aluminum/specs
// ICE Brent futures (01:00–23:00 London): https://www.ice.com/products/219/Brent-Crude-Oil-Futures
// CBOT corn/wheat/soybeans (overnight 19:00–07:45 and day 08:30–13:20 CT):
// https://www.cmegroup.com/markets/agriculture/grains/corn/specs
// https://www.cmegroup.com/markets/agriculture/grains/wheat/specs
// https://www.cmegroup.com/markets/agriculture/oilseeds/soybean/specs
// ICE US sugar/coffee/cocoa/cotton contract hours:
// https://www.ice.com/products/23/sugar-no-11-futures
// https://www.ice.com/products/15/data
// https://www.ice.com/products/7/Cocoa-Futures
// https://www.ice.com/products/254/Cotton-No-2-Futures
// CME live cattle/hogs weekday 08:30–13:05 CT:
// https://www.cmegroup.com/markets/agriculture/livestock/live-cattle/specs
// https://www.cmegroup.com/markets/agriculture/livestock/lean-hogs/specs

const NEW_YORK_23_HOUR_SESSIONS = Object.freeze([
  Object.freeze({days:[0],open:'18:00',close:'23:59'}),
  Object.freeze({days:[1,2,3,4],open:'00:00',close:'17:00'}),
  Object.freeze({days:[1,2,3,4],open:'18:00',close:'23:59'}),
  Object.freeze({days:[5],open:'00:00',close:'17:00'}),
]);
const CBOT_GRAIN_SESSIONS=Object.freeze([
  Object.freeze({days:[0,1,2,3,4],open:'19:00',close:'07:45'}),
  Object.freeze({days:[1,2,3,4,5],open:'08:30',close:'13:20'}),
]);
const ICE_BRENT_SESSIONS=Object.freeze([
  Object.freeze({days:[1,2,3,4,5],open:'01:00',close:'23:00'}),
]);
const LIVE_STOCK_SESSIONS=Object.freeze([
  Object.freeze({days:[1,2,3,4,5],open:'08:30',close:'13:05'}),
]);
const ICE_COTTON_SESSIONS=Object.freeze([
  Object.freeze({days:[0,1,2,3,4],open:'21:00',close:'14:20'}),
]);

const METAL_23_HOUR_SYMBOLS=Object.freeze(['XAUUSD','XAGUSD','XPTUSD','XPDUSD','COPPER','ALUMINUM']);
const NYMEX_23_HOUR_SYMBOLS=Object.freeze(['WTIUSD','NGASUSD','GASOLINE','HEATOIL']);
const SUPPORTED_DAILY_BREAK_SYMBOLS=Object.freeze([...METAL_23_HOUR_SYMBOLS,...NYMEX_23_HOUR_SYMBOLS]);

const PRODUCT_SESSION_PROFILES=Object.freeze({
  ...Object.fromEntries(SUPPORTED_DAILY_BREAK_SYMBOLS.map(symbol=>[symbol,{timezone:'America/New_York',sessions:NEW_YORK_23_HOUR_SESSIONS}])),
  XBRUSD:{timezone:'Europe/London',sessions:ICE_BRENT_SESSIONS},
  ...Object.fromEntries(['CORN','WHEAT','SOYBEAN'].map(symbol=>[symbol,{timezone:'America/Chicago',sessions:CBOT_GRAIN_SESSIONS}])),
  SUGAR:{timezone:'America/New_York',sessions:[{days:[1,2,3,4,5],open:'03:30',close:'13:00'}]},
  COFFEE:{timezone:'America/New_York',sessions:[{days:[1,2,3,4,5],open:'04:15',close:'13:30'}]},
  COCOA:{timezone:'America/New_York',sessions:[{days:[1,2,3,4,5],open:'04:45',close:'13:30'}]},
  COTTON:{timezone:'America/New_York',sessions:ICE_COTTON_SESSIONS},
  CATTLE:{timezone:'America/Chicago',sessions:LIVE_STOCK_SESSIONS},
  HOGS:{timezone:'America/Chicago',sessions:LIVE_STOCK_SESSIONS},
});
const SUPPORTED_COMMODITY_SESSION_SYMBOLS=Object.freeze(Object.keys(PRODUCT_SESSION_PROFILES));

function commoditySessionProfile(symbol) {
  const profile=PRODUCT_SESSION_PROFILES[String(symbol || '').trim().toUpperCase()];
  if (!profile)return null;
  return {
    timezone:profile.timezone,
    tradingSessions:profile.sessions.map(item=>({
      days:[...item.days],open:item.open,close:item.close,
    })),
  };
}

module.exports={
  NEW_YORK_23_HOUR_SESSIONS,
  METAL_23_HOUR_SYMBOLS,
  NYMEX_23_HOUR_SYMBOLS,
  SUPPORTED_DAILY_BREAK_SYMBOLS,
  SUPPORTED_COMMODITY_SESSION_SYMBOLS,
  commoditySessionProfile,
};
