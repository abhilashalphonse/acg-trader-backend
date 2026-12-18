'use strict';

const {
  TIMEFRAME_MS,
  candleBucketOpenTimeMs,
  CANONICAL_UTC_HISTORY_SOURCE,
} = require('./market.constants');

function canonicalSourceBarsPerTarget(timeframe) {
  const sourceTimeframe = CANONICAL_UTC_HISTORY_SOURCE[timeframe];
  const sourceMs = TIMEFRAME_MS[sourceTimeframe];
  const targetMs = TIMEFRAME_MS[timeframe];
  if (!sourceTimeframe || !sourceMs || !targetMs || targetMs < sourceMs) return null;
  return Math.ceil(targetMs / sourceMs);
}

function aggregateCanonicalUtcBars(sourceBars, timeframe) {
  const stepMs = TIMEFRAME_MS[timeframe];
  if (!stepMs) return [];

  const byTime = new Map();
  for (const raw of Array.isArray(sourceBars) ? sourceBars : []) {
    const openTimeMs = Number(raw?.openTimeMs);
    const open = Number(raw?.open);
    const high = Number(raw?.high);
    const low = Number(raw?.low);
    const close = Number(raw?.close);
    if (![openTimeMs, open, high, low, close].every(Number.isFinite)) continue;
    byTime.set(openTimeMs, {
      openTimeMs,
      open,
      high,
      low,
      close,
      brokerTickVolume: raw?.brokerTickVolume,
      brokerTicksThroughMs: raw?.brokerTicksThroughMs,
      providerVolume: raw?.providerVolume == null ? null : Number(raw.providerVolume),
    });
  }

  const groups = new Map();
  for (const bar of [...byTime.values()].sort((a, b) => a.openTimeMs - b.openTimeMs)) {
    const bucket = candleBucketOpenTimeMs(bar.openTimeMs, timeframe);
    if (!Number.isFinite(bucket)) continue;

    let aggregate = groups.get(bucket);
    if (!aggregate) {
      aggregate = {
        openTimeMs: bucket,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        providerVolume: 0,
        providerVolumeComplete: true,
        brokerTickVolume: 0,
        sourceBarCount: 0,
        canonicalUtc: true,
      };
      groups.set(bucket, aggregate);
    } else {
      aggregate.high = Math.max(aggregate.high, bar.high);
      aggregate.low = Math.min(aggregate.low, bar.low);
      aggregate.close = bar.close;
    }

    aggregate.sourceBarCount += 1;
    aggregate.brokerTicksThroughMs = bar.brokerTicksThroughMs;
    // Ignore duplicate source timestamps via byTime. Never turn partial
    // broker coverage into a complete H4, D1 or W1 count.
    if (aggregate.brokerTickVolume != null && Number.isSafeInteger(bar.brokerTickVolume) && bar.brokerTickVolume > 0) {
      aggregate.brokerTickVolume += bar.brokerTickVolume;
    } else {
      aggregate.brokerTickVolume = null;
    }
    if (Number.isFinite(bar.providerVolume) && bar.providerVolume >= 0) {
      aggregate.providerVolume += bar.providerVolume;
    } else {
      aggregate.providerVolumeComplete = false;
    }
  }

  return [...groups.values()]
    .sort((a, b) => a.openTimeMs - b.openTimeMs)
    .map(bar => ({
      openTimeMs: bar.openTimeMs,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      ...(Number.isSafeInteger(bar.brokerTickVolume) ? { brokerTickVolume: bar.brokerTickVolume } : {}),
      providerVolume: bar.providerVolumeComplete ? bar.providerVolume : null,
      ...(Number.isSafeInteger(bar.brokerTicksThroughMs) ? { brokerTicksThroughMs: bar.brokerTicksThroughMs } : {}),
      sourceBarCount: bar.sourceBarCount,
      canonicalUtc: true,
      closeTimeMs: bar.openTimeMs + stepMs,
    }));
}

module.exports = {
  aggregateCanonicalUtcBars,
  canonicalSourceBarsPerTarget,
};
