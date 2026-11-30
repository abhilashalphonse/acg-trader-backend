'use strict';

// Curated ACG simulated CFD holiday session windows, NOT Twelve Data uptime.
// Twelve Data's composite feeds can publish cached/unchanged prices after the
// reference market closes. Keep only dates and symbols with an independently
// reviewed product trading schedule. Hours below are America/New_York local.
// UTC conversion must be computed from the instrument timezone, including DST.
//
// 2026 Thanksgiving precious metals: Nov 26 early close 14:30 ET,
// then reopen at 18:00 ET; Nov 27 early close at 14:45 ET.
// XPT/XPD follow the same reviewed broker precious-metal holiday notice;
// do not extrapolate to oil, base metals or agricultural instruments.
// Reference holiday cutoffs: AllTick 2026 instrument hours (UTC):
// https://alltick.co/announcements/november-2026-holiday-trading-hours
// and Tickmill 2026 Thanksgiving notice (GMT+2 -> UTC):
// https://www.tickmill.com/news/thanksgiving-day-in-the-us-trading-schedule-2026
// Both are external reference schedules, not authoritative Twelve Data ticks.
//
// These are ACG PRODUCT trading-session constraints based on holiday notices,
// not a claim that Twelve Data's aggregate spot quotes stop at these times.
const PRECIOUS_METAL_THANKSGIVING_2026 = Object.freeze([
  Object.freeze({
    date: '2026-11-26',
    closed: false,
    sessions: Object.freeze([
      Object.freeze({ days: [4], open: '00:00', close: '14:30' }),
      Object.freeze({ days: [4], open: '18:00', close: '23:59' }),
    ]),
  }),
  Object.freeze({
    date: '2026-11-27',
    closed: false,
    sessions: Object.freeze([
      Object.freeze({ days: [5], open: '00:00', close: '14:45' }),
    ]),
  }),
]);

const HOLIDAY_SESSION_OVERRIDES_BY_SYMBOL = Object.freeze({
  XAUUSD: PRECIOUS_METAL_THANKSGIVING_2026,
  XAGUSD: PRECIOUS_METAL_THANKSGIVING_2026,
  XPTUSD: PRECIOUS_METAL_THANKSGIVING_2026,
  XPDUSD: PRECIOUS_METAL_THANKSGIVING_2026,
});

function holidaySessionOverrides(symbol) {
  return (HOLIDAY_SESSION_OVERRIDES_BY_SYMBOL[String(symbol || '').toUpperCase()] || [])
    .map(item => ({
      date: item.date,
      closed: item.closed,
      sessions: item.sessions.map(session => ({
        days: [...session.days], open: session.open, close: session.close,
      })),
    }));
}

module.exports = { holidaySessionOverrides, HOLIDAY_SESSION_OVERRIDES_BY_SYMBOL };
