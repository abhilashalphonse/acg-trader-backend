'use strict';

require('dotenv').config();
const mongoose = require('mongoose');
const { Candle } = require('../src/modules/market-data/candle.model');
const { Instrument } = require('../src/modules/instruments/instrument.model');
const { isInstrumentSessionOpen, candleOverlapsInstrumentSession } = require('../src/modules/instruments/session-calendar');
const { TIMEFRAME_MS } = require('../src/modules/market-data/market.constants');

const BATCH_SIZE = 1000;

function requestedSymbols() {
  const arg = process.argv.find(value => value.startsWith('--symbols=') || value.startsWith('--symbol='));
  if (!arg) return null;
  const value = arg.slice(arg.indexOf('=') + 1);
  const symbols = value.split(',').map(item => item.trim().toUpperCase()).filter(Boolean);
  return symbols.length ? new Set(symbols) : null;
}

function utcArg(name) {
  const match = process.argv.find(value => value.startsWith(`--${name}=`));
  if (!match) return null;
  const value = match.slice(name.length + 3);
  const timeMs = Date.parse(value);
  if (!Number.isFinite(timeMs) || !/Z$/.test(value)) {
    throw new Error(`--${name} must be a valid ISO-8601 UTC timestamp ending Z`);
  }
  return new Date(timeMs);
}

function expectedCandidates() {
  const value = process.argv.find(item => item.startsWith('--expected-candidates='));
  if (!value) return null;
  const raw = value.split('=')[1];
  if (!/^\d+$/.test(raw)) throw new Error('Expected candidate count must be a nonnegative integer');
  return Number(raw);
}

function summaryKey(row, reason) {
  return `${reason}:${row.timeframe || 'unknown'}:${row.source || 'unknown'}`;
}

function legacyCommoditySynthetic(row, instrument) {
  return ['METAL','ENERGY','OTHER'].includes(String(instrument?.assetClass || '').toUpperCase())
    && (row?.synthetic === true || row?.source === 'SYNTHETIC');
}

function candleCloseTimeMs(row, openTimeMs) {
  const stored = new Date(row?.closeTime).getTime();
  if (Number.isFinite(stored) && stored > openTimeMs) return stored;
  const stepMs = TIMEFRAME_MS[row?.timeframe];
  if (Number.isFinite(stepMs) && stepMs > 0) return openTimeMs + stepMs;
  return null;
}

async function deleteIds(ids) {
  if (!ids.length) return 0;
  const result = await Candle.deleteMany({ _id: { $in: ids } });
  return Number(result.deletedCount || 0);
}

async function main() {
  const apply = process.argv.includes('--apply');
  const symbols = requestedSymbols();
  const from = utcArg('from');
  const to = utcArg('to');
  const expected = expectedCandidates();
  if ((from && !to) || (!from && to) || (from && from >= to)) {
    throw new Error('Provide both --from and --to in increasing UTC order');
  }
  if (apply && (!symbols || !from || !to || expected === null
    || to.getTime() - from.getTime() > 4 * 24 * 60 * 60 * 1000
    || symbols.size > 3)) {
    throw new Error('APPLY requires <=3 --symbols, <=4-day --from/--to and matching --expected-candidates; run a dry-run and verify backups first');
  }
  const uri = String(process.env.MONGODB_URI || '').trim();
  if (!uri) throw new Error('MONGODB_URI is required');

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000 });

  try {
    const docs = await Instrument.find(symbols ? { symbol: { $in: [...symbols] } } : {})
      .select('symbol assetClass status timezone tradingSessions tradingHolidays sessionOverrides')
      .sort({ symbol: 1 })
      .lean();

    const instruments = docs.filter(item => Array.isArray(item.tradingSessions) && item.tradingSessions.length > 0);
    const summary = {
      mode: apply ? 'APPLY' : 'DRY_RUN',
      instrumentsScanned: instruments.length,
      candlesScanned: 0,
      outOfSessionCandles: 0,
      syntheticCommodityCandles: 0,
      cleanupCandidates: 0,
      deletedCandles: 0,
      bySymbol: {},
      from: from?.toISOString() || null,
      to: to?.toISOString() || null,
    };

    const allCandidateIds = [];
    for (const instrument of instruments) {
      // Historical cleanup is based on the configured calendar, not the
      // instrument's current operational status. A presently HALTED symbol
      // must not make every historical candle look invalid.
      const calendarInstrument = { ...instrument, status: 'ACTIVE' };
      const byBucket = {};
      let scanned = 0;
      let candidates = 0;
      let boundaryOverlapsPreserved = 0;
      const sampleCandidates = [];
      const samplePreservedBoundaryCandles = [];

      const cursor = Candle.find({
        symbol: instrument.symbol,
        ...(from ? { openTime: { $gte: from, $lt: to } } : {}),
      })
        .select('_id openTime closeTime timeframe source synthetic')
        .sort({ _id: 1 })
        .lean()
        .cursor({ batchSize: BATCH_SIZE });

      for await (const row of cursor) {
        scanned += 1;
        summary.candlesScanned += 1;

        const openTimeMs = new Date(row.openTime).getTime();
        if (!Number.isFinite(openTimeMs)) continue;
        const closeTimeMs = candleCloseTimeMs(row, openTimeMs);
        const synthetic = legacyCommoditySynthetic(row, calendarInstrument);
        const fullyClosed = !candleOverlapsInstrumentSession(calendarInstrument, openTimeMs, closeTimeMs);
        // Reevaluate every bar against the same calendar as the chart REST
        // path. A genuine constant-price candle inside an open session is safe.
        if (!synthetic && !fullyClosed && !isInstrumentSessionOpen(calendarInstrument, openTimeMs)) {
          boundaryOverlapsPreserved += 1;
          if (samplePreservedBoundaryCandles.length < 5) {
            samplePreservedBoundaryCandles.push({
              timeframe: row.timeframe,
              source: row.source || null,
              openTime: new Date(openTimeMs).toISOString(),
              closeTime: Number.isFinite(closeTimeMs) ? new Date(closeTimeMs).toISOString() : null,
            });
          }
          continue;
        }
        if (!synthetic && !fullyClosed) continue;

        const reason = synthetic ? 'LEGACY_SYNTHETIC' : 'FULLY_CLOSED';
        candidates += 1;
        summary.cleanupCandidates += 1;
        if (synthetic) summary.syntheticCommodityCandles += 1;
        else summary.outOfSessionCandles += 1;
        const key = summaryKey(row,reason);
        byBucket[key] = (byBucket[key] || 0) + 1;
        if (sampleCandidates.length < 8) {
          sampleCandidates.push({
            timeframe: row.timeframe,
            source: row.source || null,
            reason,
            openTime: new Date(openTimeMs).toISOString(),
            closeTime: Number.isFinite(closeTimeMs) ? new Date(closeTimeMs).toISOString() : null,
          });
        }

        // First pass is strictly read-only, even for --apply. Candidate totals
        // must be compared to the independently reviewed dry-run count first.
        if (apply) {
          allCandidateIds.push(row._id);
          if (allCandidateIds.length > 50000) {
            throw new Error('Cleanup exceeds 50,000 candidates; narrow the time range');
          }
        }
      }


      if (candidates > 0) {
        summary.bySymbol[instrument.symbol] = {
          scanned,
          candidates,
          boundaryOverlapsPreserved,
          timezone: instrument.timezone || 'UTC',
          byTimeframeAndSource: byBucket,
          sampleCandidates,
          samplePreservedBoundaryCandles,
        };
      }

      process.stdout.write(
        `${instrument.symbol}: scanned=${scanned} fullyClosed=${candidates} boundaryPreserved=${boundaryOverlapsPreserved}\n`,
      );
    }

    if (apply) {
      if (summary.cleanupCandidates !== expected) {
        throw new Error(`APPLY refused: expected ${expected} candidates, but found ${summary.cleanupCandidates}. No records changed.`);
      }
      // Only fully out-of-session bars in the narrow audited date window.
      for (let index = 0; index < allCandidateIds.length; index += BATCH_SIZE) {
        summary.deletedCandles += await deleteIds(allCandidateIds.slice(index, index + BATCH_SIZE));
      }
    }
    console.log(JSON.stringify(summary, null, 2));
    if (!apply) {
      console.log('Dry run only. Re-run with --apply after reviewing the candidate counts.');
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { candleCloseTimeMs, candleOverlapsOpenSession: candleOverlapsInstrumentSession, legacyCommoditySynthetic };
