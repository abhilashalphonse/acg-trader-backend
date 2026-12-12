'use strict';

const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { Deal } = require('./deal.model');
const { Position } = require('./position.model');
const { NewsCalendarSnapshot } = require('./news-calendar-snapshot.model');
const { DEAL_TYPES } = require('./trading.constants');
const { classifyInstantNewsEvidence, NEWS_WINDOW_MS } = require('./instant-news-evidence');

const OPEN_TYPES = ['OPEN', 'REVERSE_OPEN'];
const CLOSE_TYPES = DEAL_TYPES.filter(type => !OPEN_TYPES.includes(type));
const LEGACY_SCOPE_INCOMPLETE = 'CALENDAR_CAPTURE_PROVENANCE_MISSING';

/**
 * Read-only assembly of reward evidence for one committed close deal.
 *
 * readCoverage and resolveEventRelevance are dependencies for trusted server
 * code. readCoverage returns a versioned relevance policy and references to
 * intervals whose capture provenance was retained, including the scope,
 * observedAt and dataStatus. Never populate references from snapshot rows
 * alone. A row is inserted before publication and does not journal active
 * status or historical provider validation. The default has no provider.
 */
class InstantNewsEvidenceReader {
  constructor({
    dealModel = Deal,
    positionModel = Position,
    snapshotModel = NewsCalendarSnapshot,
    readCoverage = null,
    resolveEventRelevance = null,
  } = {}) {
    Object.assign(this, { dealModel, positionModel, snapshotModel, readCoverage, resolveEventRelevance });
  }

  async evaluate({ tenantId, accountId, dealId, evaluatedAt }) {
    if (!mongoose.isObjectIdOrHexString(tenantId) || !mongoose.isObjectIdOrHexString(accountId) || !identifier(dealId)) {
      throw new TypeError('Tenant, account and committed deal identity are required');
    }

    const evaluated = dateMs(evaluatedAt);
    if (!Number.isFinite(evaluated)) throw new TypeError('Evaluation time must be a valid UTC Date');

    const scope = { tenantId, accountId };
    const close = await this.dealModel.findOne({ ...scope, dealId }).lean();
    const deal = {
      dealId,
      positionId: close?.positionId ? String(close.positionId) : null,
      symbol: close?.symbol,
      closedAt: close?.executedAt,
    };
    if (!close?.positionId || !CLOSE_TYPES.includes(close.type)) {
      return review(deal, evaluatedAt, 'COMMITTED_CLOSE_DEAL_UNAVAILABLE');
    }

    const [position, openings] = await Promise.all([
      this.positionModel.findOne({ ...scope, _id: close.positionId }).lean(),
      this.dealModel.find({
        ...scope,
        positionId: close.positionId,
        type: mongoose.trusted({ $in: OPEN_TYPES }),
      }).limit(2).lean(),
    ]);
    const opening = openings[0];
    if (!position || openings.length !== 1 || !identifier(opening.dealId)
      || !position.sourceOrderId || String(opening.orderId) !== String(position.sourceOrderId)
      || position.symbol !== close.symbol || opening.symbol !== close.symbol
      || dateMs(opening.executedAt) !== dateMs(position.openedAt)
      || !(dateMs(opening.executedAt) <= dateMs(close.executedAt)) || !(dateMs(close.executedAt) <= evaluated)) {
      return review(deal, evaluatedAt, 'OPENING_FILL_PROVENANCE_UNRESOLVED');
    }
    deal.openedAt = opening.executedAt;

    const base = { openingDealId: opening.dealId };
    const coverage = await this.readCoverage?.({ ...scope, deal, evaluatedAt });
    const relevanceVersion = coverage?.relevanceVersion;
    if (!identifier(relevanceVersion) || !this.resolveEventRelevance
      || !Array.isArray(coverage.references) || !coverage.references.length) {
      return { ...review(deal, evaluatedAt, LEGACY_SCOPE_INCOMPLETE), ...base };
    }

    const versions = [...new Set(coverage.references.map(ref => ref?.snapshotVersion).filter(identifier))];
    const rows = versions.length ? await this.snapshotModel.find({ _id: mongoose.trusted({ $in: versions }) }).lean() : [];
    const snapshots = new Map(rows.filter(verifiedSnapshot).map(row => [row._id, row]));
    const reasons = new Set();
    const calendarSegments = [];
    const captures = new Map();
    const firstPossibleRelease = dateMs(deal.openedAt) - NEWS_WINDOW_MS;
    const lastPossibleRelease = dateMs(deal.closedAt) + NEWS_WINDOW_MS;
    for (const reference of coverage.references) {
      const snapshot = snapshots.get(reference?.snapshotVersion);
      if (!validReference(reference, snapshot, deal.symbol, evaluated)) {
        reasons.add('CALENDAR_SNAPSHOT_REFERENCE_UNVERIFIED');
        continue;
      }

      const events = [];
      const { snapshotVersion, dataStatus, observedAt, coverageFrom, coverageTo } = reference;
      for (const event of snapshot.events) {
        const releaseAt = Date.parse(event?.timestamp);
        if (Number.isFinite(releaseAt) && (releaseAt < Math.max(firstPossibleRelease, coverageFrom.getTime())
          || releaseAt > lastPossibleRelease || releaseAt >= coverageTo.getTime())) continue;
        const relevant = this.resolveEventRelevance({ symbol: deal.symbol, event, relevanceVersion });
        if (relevant === true) events.push(event);
        else if (relevant !== false) reasons.add('CALENDAR_INSTRUMENT_RELEVANCE_UNRESOLVED');
      }

      calendarSegments.push({ snapshotVersion, symbol: deal.symbol, dataStatus, coverageFrom, coverageTo, events });
      const capture = {
        snapshotVersion,
        observedAt: observedAt.toISOString(),
        coverageFrom: coverageFrom.toISOString(),
        coverageTo: coverageTo.toISOString(),
        dataStatus,
        provider: snapshot.provider,
        checksum: snapshot.checksum,
      };
      captures.set(JSON.stringify(capture), capture);
    }

    const result = classifyInstantNewsEvidence({ deal, evaluatedAt, calendarSegments });
    for (const reason of result.reviewReasons) reasons.add(reason);
    return {
      ...result,
      ...base,
      status: reasons.size ? 'REVIEW' : result.status,
      reviewReasons: [...reasons].sort(),
      relevanceVersion,
      captureReferences: [...captures.keys()].sort().map(key => captures.get(key)),
    };
  }
}

function validReference(reference, snapshot, symbol, evaluated) {
  if (!snapshot || reference.symbol !== symbol || !identifier(reference.dataStatus)) return false;
  const observed = dateMs(reference.observedAt);
  const from = dateMs(reference.coverageFrom);
  const to = dateMs(reference.coverageTo);
  const sourceFrom = dateMs(snapshot.coverageFrom);
  const sourceTo = dateMs(snapshot.coverageTo);
  return dateMs(snapshot.fetchedAt) <= observed && observed <= evaluated
    && sourceFrom <= observed && observed < sourceTo
    && sourceFrom <= from && from < to && to <= sourceTo;
}

function verifiedSnapshot(snapshot) {
  return identifier(snapshot.provider) && Array.isArray(snapshot.events)
    && createHash('sha256').update(JSON.stringify(snapshot.events)).digest('hex') === snapshot.checksum;
}

function review(deal, evaluatedAt, reason) {
  const result = classifyInstantNewsEvidence({ deal, evaluatedAt });
  return { ...result, status: 'REVIEW', reviewReasons: [...new Set([...result.reviewReasons, reason])].sort() };
}

function identifier(value) { return typeof value === 'string' && value.trim().length > 0; }
function dateMs(value) { return value instanceof Date ? value.getTime() : NaN; }

module.exports = { InstantNewsEvidenceReader };
