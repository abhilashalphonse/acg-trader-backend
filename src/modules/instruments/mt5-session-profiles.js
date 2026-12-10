'use strict';

const { commoditySessionProfile } = require('./commodity-session-profiles');

const NEW_YORK = 'America/New_York';

function puPrimeSessionProfile(canonicalSymbol, brokerSymbol) {
  if (canonicalSymbol === 'EURUSD' && brokerSymbol === 'EURUSD.s') {
    return { timezone: NEW_YORK, tradingSessions: [
      { days: [0], open: '17:00', close: '23:59' },
      { days: [1, 2, 3, 4], open: '00:00', close: '23:59' },
      { days: [5], open: '00:00', close: '16:57' },
    ] };
  }
  if (canonicalSymbol === 'US500' && brokerSymbol === 'SP500.s') return commoditySessionProfile('XAUUSD');
  if (canonicalSymbol === 'XAUUSD' && brokerSymbol === 'XAUUSD.s') {
    const profile = commoditySessionProfile('XAUUSD');
    profile.tradingSessions.find(item => item.days.includes(5)).close = '16:57';
    return profile;
  }
  return null;
}

module.exports = { puPrimeSessionProfile };
