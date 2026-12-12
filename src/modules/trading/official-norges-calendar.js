'use strict';

const { zonedDateTimeToUtcMs, zonedParts } = require('../instruments/session-calendar');

const ORIGIN = 'https://www.norges-bank.no';
const DAY_MS = 86_400_000;
const ZONE = 'Europe/Oslo';

async function loadNorgesRateDecisions({ getText, from, through }) {
  const index = await getText(ORIGIN + '/en/news-events/calendar/?tab=calendar');
  const urls = new Map([...index.matchAll(/href="(\/en\/news-events\/calendar\/policy-rate-decisions\/(\d{2})-(\d{2})-(\d{2})\/)"/g)]
    .map(([, path, year, month, day]) => [path, `20${year}-${month}-${day}`]));
  if (!urls.size || urls.size > 40) throw new Error('Norges Bank calendar links are unavailable or excessive');
  const upcoming = [...urls].filter(([, date]) => {
    const midnight = Date.parse(date + 'T00:00:00Z');
    return midnight < through + DAY_MS && midnight >= from - DAY_MS;
  });
  if (upcoming.length > 3) throw new Error('Unexpected number of Norges Bank policy releases');
  const events = await Promise.all(upcoming.map(async ([path, date]) => {
    const sourceUrl = ORIGIN + path;
    const page = await getText(sourceUrl);
    const times = [...page.matchAll(/<time\b[^>]*\bdatetime="(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):00"[^>]*>/g)]
      .filter(([, localDay]) => localDay === date);
    if (times.length !== 1) throw new Error('Norges Bank has no unambiguous release time');
    const [, , hours, minutes] = times[0];
    const [year, month, day] = date.split('-').map(Number);
    const hour = Number(hours);
    const minute = Number(minutes);
    const at = zonedDateTimeToUtcMs({ year, month, day, hour, minute }, ZONE);
    const local = zonedParts(at, ZONE);
    if (local.year !== year || local.month !== month || local.day !== day
      || local.hour !== hour || local.minute !== minute) throw new Error('Norges Bank release clock is invalid');
    const timestamp = new Date(at).toISOString();
    return {
      id: 'official:norges-decision-' + date, currency: 'NOK', series: 'rate-decision',
      date: timestamp.slice(0, 10), timestamp, status: 'scheduled', qualifies: false,
      sourceUrl, title: 'Norges Bank rate decision',
    };
  }));
  return events.filter(event => Date.parse(event.timestamp) >= from && Date.parse(event.timestamp) < through);
}

module.exports = { loadNorgesRateDecisions };
