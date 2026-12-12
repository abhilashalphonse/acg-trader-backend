'use strict';

// Read-only survey of the candidate sources and reviewed publisher records.
const { resolve } = require('node:path');
const { createInstantCombinedCalendar } = require('../src/modules/trading/instant-combined-calendar');

async function main() {
  const path = process.argv[2];
  if (!path) throw new Error('Provide the reviewed official schedule JSON path');
  const source = createInstantCombinedCalendar({ officialSchedulePath: resolve(path), timeoutMs: 12000 });
  const result = await source.load({ now: Date.now() });
  process.stdout.write(JSON.stringify({
    feed: source.key, ready: result.ready, coverageFrom: result.coverageFrom, coverageTo: result.coverageTo,
    ...result.verification,
    proposedOfficial: result.events.filter(event => event.id.startsWith('official:')).map(event => ({
      id: event.id, timestamp: event.timestamp, date: event.date, currency: event.instantFxCurrency,
      status: event.calendarStatus, provenance: event.provenance,
    })),
  }, null, 2) + '\n');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
