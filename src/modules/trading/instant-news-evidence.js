'use strict';

const NEWS_WINDOW_MS = 5 * 60_000;

/**
 * Classifies one immutable realised close deal or matched partial close.
 * The caller supplies its actual opening fill and the instrument-scoped
 * projections of persisted calendar snapshots. Each projection declares
 * complete coverage on [coverageFrom, coverageTo) for the supplied symbol.
 * dataStatus is the source status at capture and is persisted with the result.
 */
function classifyInstantNewsEvidence({ deal, calendarSegments, evaluatedAt } = {}) {
  const openedAt = timeOf(deal?.openedAt);
  const closedAt = timeOf(deal?.closedAt);
  const evaluated = timeOf(evaluatedAt);
  const result = {
    dealId: identifier(deal?.dealId),
    positionId: identifier(deal?.positionId),
    symbol: symbolOf(deal?.symbol),
    openedAt: asIso(openedAt),
    closedAt: asIso(closedAt),
    evaluatedAt: asIso(evaluated),
    status: 'REVIEW',
    snapshots: [],
    matchedEvents: [],
    reviewReasons: [],
  };
  if (!result.dealId || !result.positionId || !result.symbol
    || !result.openedAt || !result.closedAt || !result.evaluatedAt
    || openedAt > closedAt || closedAt > evaluated) {
    result.reviewReasons.push('DEAL_EVIDENCE_INCOMPLETE');
    return result;
  }

  // Releases near either fill qualify. A release anywhere between fills may
  // also qualify, so evidence must cover the entire interval.
  const firstPossibleRelease = openedAt - NEWS_WINDOW_MS;
  const lastPossibleRelease = closedAt + NEWS_WINDOW_MS;
  const reasons = new Set();
  const conflictingEvents = new Set();
  const references = new Map();
  const trusted = [];
  for (const segment of Array.isArray(calendarSegments) ? calendarSegments : []) {
    if (symbolOf(segment?.symbol) !== result.symbol) continue;
    const from = timeOf(segment.coverageFrom);
    const to = timeOf(segment.coverageTo);
    const snapshotVersion = identifier(segment.snapshotVersion);
    if (!snapshotVersion || !Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
      reasons.add('CALENDAR_EVIDENCE_INCOMPLETE');
      continue;
    }
    if (to <= firstPossibleRelease || from > lastPossibleRelease) continue;
    const reference = {
      snapshotVersion,
      dataStatus: identifier(segment.dataStatus),
      coverageFrom: asIso(from),
      coverageTo: asIso(to),
    };
    references.set(JSON.stringify(reference), reference);
    if (segment.dataStatus !== 'FRESH') {
      reasons.add('CALENDAR_NOT_FRESH');
      continue;
    }
    if (!Array.isArray(segment.events)) {
      reasons.add('CALENDAR_EVIDENCE_INCOMPLETE');
      continue;
    }

    const events = new Map();
    for (const event of segment.events) {
      if (event?.impact === 'LOW' || event?.impact === 'MEDIUM') continue;
      const release = timeOf(event?.timestamp);
      if (Number.isFinite(release)
        && (release < Math.max(from, firstPossibleRelease) || release >= to || release > lastPossibleRelease)) continue;
      const eventId = identifier(event?.id);
      if (!eventId || event.impact !== 'HIGH' || event.allDay || !Number.isFinite(release)) {
        reasons.add('CALENDAR_EVENT_INCOMPLETE');
        continue;
      }
      if (events.has(eventId) && events.get(eventId) !== release) conflictingEvents.add(eventId);
      events.set(eventId, release);
    }
    trusted.push({ from, to, events });
  }

  result.snapshots = [...references.entries()].sort(([a], [b]) => compareText(a, b)).map(([, evidence]) => evidence);
  if (!coversReleaseInterval(trusted, firstPossibleRelease, lastPossibleRelease)) {
    reasons.add('CALENDAR_COVERAGE_INCOMPLETE');
  }

  const releases = new Map();
  for (const segment of trusted) {
    for (const [eventId, release] of segment.events) {
      if (releases.has(eventId) && releases.get(eventId) !== release) conflictingEvents.add(eventId);
      releases.set(eventId, release);
    }
  }
  for (const [eventId, release] of [...releases.entries()].sort(compareReleases)) {
    if (conflictingEvents.has(eventId)
      || trusted.some(segment => segment.from <= release && release < segment.to && segment.events.get(eventId) !== release)) {
      reasons.add('CALENDAR_EVENT_CONFLICT');
      continue;
    }
    const openedInWindow = Math.abs(openedAt - release) <= NEWS_WINDOW_MS;
    const closedInWindow = Math.abs(closedAt - release) <= NEWS_WINDOW_MS;
    const heldAcrossRelease = openedAt < release && release < closedAt;
    const windowEnd = release + NEWS_WINDOW_MS;
    if (evaluated <= windowEnd) reasons.add('NEWS_WINDOW_OPEN');
    result.matchedEvents.push({
      eventId,
      releaseAt: asIso(release),
      windowStart: asIso(release - NEWS_WINDOW_MS),
      windowEnd: asIso(windowEnd),
      openedInWindow,
      closedInWindow,
      heldAcrossRelease,
    });
  }

  result.reviewReasons = [...reasons].sort();
  if (!reasons.size) result.status = result.matchedEvents.length ? 'QUALIFYING' : 'NON_QUALIFYING';
  return result;
}

function coversReleaseInterval(segments, from, through) {
  let coveredTo = from;
  for (const segment of segments.sort((a, b) => a.from - b.from)) {
    if (segment.from > coveredTo) return false;
    coveredTo = Math.max(coveredTo, segment.to);
    if (coveredTo > through) return true;
  }
  return false;
}

function compareReleases([firstId, firstTime], [secondId, secondTime]) {
  return firstTime - secondTime || compareText(firstId, secondId);
}

function compareText(first, second) {
  if (first === second) return 0;
  return first < second ? -1 : 1;
}

function identifier(value) { return typeof value === 'string' ? value.trim() || null : null; }
function symbolOf(value) { return identifier(value)?.toUpperCase() ?? null; }
function asIso(value) { return Number.isFinite(value) ? new Date(value).toISOString() : null; }
function timeOf(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) return NaN;
  const parsed = Date.parse(value);
  const canonical = value.length === 20 ? value.replace(/Z$/, '.000Z') : value;
  return asIso(parsed) === canonical ? parsed : NaN;
}

module.exports = { classifyInstantNewsEvidence, NEWS_WINDOW_MS };
