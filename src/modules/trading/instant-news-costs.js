'use strict';

const { createHash } = require('node:crypto');
const { AppError } = require('../../shared/errors/app-error');
const { addDecimal, compareDecimal, divideDecimal, multiplyDecimal, ROUNDING, subtractDecimal } = require('../../shared/decimal/decimal');

const OPEN_TYPES = new Set(['OPEN', 'REVERSE_OPEN']);

function review(message) {
  return new AppError(message, { statusCode: 409, code: 'INSTANT_FINANCIAL_EVIDENCE_REVIEW' });
}

function positionId(deal) {
  return deal?.positionId ? String(deal.positionId) : '';
}

function addToGroup(groups, key, value) {
  const values = groups.get(key) ?? [];
  values.push(value);
  groups.set(key, values);
}

function asMillis(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string') return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function readPositionSlices(deals) {
  const openings = deals.filter(deal => OPEN_TYPES.has(deal.type));
  const opening = openings[0];
  const openedAt = asMillis(opening?.executedAt);
  if (openings.length !== 1 || !Number.isFinite(openedAt) || !positiveVolume(opening.volume)) {
    throw review('A shared trading cost has no verified opening fill and volume.');
  }

  const closes = deals.filter(deal => !OPEN_TYPES.has(deal.type))
    .map(deal => ({ id: deal.dealId, volume: deal.volume, at: asMillis(deal.executedAt) }))
    .sort((left, right) => left.at - right.at);
  let totalClosed = '0';
  let lastCloseAt;
  const slices = closes.map(close => {
    if (!Number.isFinite(close.at) || close.at < openedAt || close.at === lastCloseAt || !positiveVolume(close.volume)) {
      throw review('Trading cost attribution requires an unambiguous order and volume for each close.');
    }
    const before = totalClosed;
    totalClosed = addDecimal(before, close.volume);
    if (compareDecimal(totalClosed, opening.volume) > 0) throw review('Closed volume exceeds the opening fill.');
    lastCloseAt = close.at;
    return { ...close, before, through: totalClosed };
  });
  return { openedAt, initialVolume: opening.volume, slices };
}

function positiveVolume(value) {
  try { return value != null && compareDecimal(value, '0') > 0; }
  catch { return false; }
}

function accrualFacts(entry, timeline) {
  const metadata = entry.metadata instanceof Map ? Object.fromEntries(entry.metadata) : entry.metadata;
  const accruedAt = asMillis(metadata?.accruedAt);
  if (!Number.isFinite(accruedAt) || accruedAt <= timeline.openedAt || !positiveVolume(metadata?.exposedVolume)
    || timeline.slices.some(slice => slice.at === accruedAt)) {
    throw review('A swap is missing an unambiguous accrual time or exposed volume.');
  }
  const previouslyClosed = timeline.slices.findLast(slice => slice.at < accruedAt)?.through ?? '0';
  const exposedVolume = subtractDecimal(timeline.initialVolume, previouslyClosed);
  if (compareDecimal(exposedVolume, metadata.exposedVolume) !== 0) {
    throw review('Swap accrual exposure disagrees with the verified position fills.');
  }
  return { accruedAt, previouslyClosed, exposedVolume };
}

function proportionalAmount(amount, quantity, denominator) {
  if (compareDecimal(quantity, denominator) === 0) return amount;
  return divideDecimal(multiplyDecimal(amount, quantity), denominator, { scale: 18, rounding: ROUNDING.HALF_UP });
}

/** Allocate cost already booked in the trading balance. Never post another cost. */
function attributeInstantTradingCosts({ deals, costEntries, trackedCloseIds }) {
  const allocations = new Map();
  if (!trackedCloseIds.size) return allocations;

  const byId = new Map(deals.map(deal => [deal.dealId, deal]));
  const knownPositions = new Set(deals.map(positionId).filter(Boolean));
  const relevantPositions = new Set([...trackedCloseIds].map(id => positionId(byId.get(id))).filter(Boolean));
  const positionDeals = new Map();
  for (const deal of deals) {
    const id = positionId(deal);
    if (relevantPositions.has(id)) addToGroup(positionDeals, id, deal);
  }

  const timelines = new Map();
  const postedByDeal = new Map();
  const sourceIds = new Set();
  for (const entry of costEntries) {
    const deal = entry.referenceType === 'DEAL' ? byId.get(entry.referenceId) : null;
    const direct = deal && !OPEN_TYPES.has(deal.type);
    const id = entry.referenceType === 'POSITION' ? entry.referenceId : positionId(deal);
    if (!deal && !knownPositions.has(id)) {
      throw review('A trading cost lacks a verified deal or position reference.');
    }
    if (!trackedCloseIds.has(deal?.dealId) && !relevantPositions.has(id)) continue;
    if (!entry.entryId || sourceIds.has(entry.entryId)) throw review('A trading cost lacks a unique ledger identity.');
    sourceIds.add(entry.entryId);
    if (deal) addToGroup(postedByDeal, deal.dealId, entry);

    if (direct) {
      if (trackedCloseIds.has(deal.dealId)) addToGroup(allocations, deal.dealId, {
        entryId: entry.entryId, amount: String(entry.amount),
        kind: entry.type === 'COMMISSION' ? 'CLOSE_COMMISSION' : 'CLOSE_SWAP',
      });
      continue;
    }

    const openingCommission = entry.type === 'COMMISSION' && deal && OPEN_TYPES.has(deal.type);
    const positionSwap = entry.type === 'SWAP' && entry.referenceType === 'POSITION';
    if (!openingCommission && !positionSwap) throw review('A shared trading cost has an unsupported ledger reference.');
    if (!timelines.has(id)) timelines.set(id, readPositionSlices(positionDeals.get(id) ?? []));
    const timeline = timelines.get(id);
    const { accruedAt, previouslyClosed, exposedVolume } = positionSwap ? accrualFacts(entry, timeline)
      : { accruedAt: null, previouslyClosed: '0', exposedVolume: timeline.initialVolume };

    for (const slice of timeline.slices) {
      if ((accruedAt !== null && slice.at < accruedAt) || !trackedCloseIds.has(slice.id)) continue;
      const start = subtractDecimal(slice.before, previouslyClosed);
      const end = subtractDecimal(slice.through, previouslyClosed);
      // Cumulative difference preserves the ledger total across partial closes
      // and makes the last close absorb any sub-cent rounding remainder.
      const amount = subtractDecimal(proportionalAmount(entry.amount, end, exposedVolume),
        proportionalAmount(entry.amount, start, exposedVolume));
      addToGroup(allocations, slice.id, {
        entryId: entry.entryId, amount, kind: positionSwap ? 'POSITION_SWAP' : 'OPEN_COMMISSION',
      });
    }
  }

  for (const deal of deals) {
    if (!trackedCloseIds.has(deal.dealId) && !(OPEN_TYPES.has(deal.type) && relevantPositions.has(positionId(deal)))) continue;
    const entries = postedByDeal.get(deal.dealId) ?? [];
    const amountFor = type => entries.filter(entry => entry.type === type).reduce((total, entry) => addDecimal(total, entry.amount), '0');
    // Commission is unsigned on Trader deals and signed in the ledger.
    if ((deal.commission != null && compareDecimal(subtractDecimal('0', deal.commission), amountFor('COMMISSION')) !== 0)
      || (deal.swap != null && compareDecimal(deal.swap, '0') !== 0 && compareDecimal(deal.swap, amountFor('SWAP')) !== 0)) {
      throw review('An immutable deal disagrees with its booked trading costs.');
    }
  }
  return allocations;
}

function instantNewsCostDigest(dealIds, allocations) {
  const entries = [...dealIds].sort().map(id => [
    id, [...(allocations.get(id) ?? [])].sort((a, b) => a.entryId < b.entryId ? -1 : a.entryId === b.entryId ? 0 : 1),
  ]);
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

module.exports = { OPEN_TYPES, attributeInstantTradingCosts, instantNewsCostDigest };
