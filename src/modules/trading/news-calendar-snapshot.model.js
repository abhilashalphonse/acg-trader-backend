'use strict';
const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { CALENDAR_SCOPE_VERSION } = require('./calendar-evidence-scope');
const { Schema } = mongoose;

const snapshotSchema = new Schema({
  _id: String,
  provider: { type: String, required: true },
  coverageFrom: { type: Date, required: true },
  coverageTo: { type: Date, required: true },
  fetchedAt: { type: Date, required: true },
  checksum: { type: String, required: true },
  events: { type: [Schema.Types.Mixed], required: true },
  verification: { type: Schema.Types.Mixed, default: null },
}, { versionKey: false });
// Snapshots are insert-only. Runtime health is derived from fetchedAt, never persisted into a snapshot.
snapshotSchema.pre('save', function () { if (!this.isNew) throw new Error('Calendar snapshots are immutable'); });
for (const operation of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace']) {
  snapshotSchema.pre(operation, function () { throw new Error('Calendar snapshots are immutable'); });
}
const stateSchema = new Schema({
  _id: String,
  activeVersion: { type: String, default: null },
  leaseOwner: String,
  leaseUntil: { type: Date, default: () => new Date(0) },
  generation: { type: Number, default: 0 },
  nextRefreshAt: { type: Date, default: () => new Date(0) },
  lastError: { type: String, default: null },
}, { versionKey: false });

const publicationSchema = new Schema({
  _id: String,
  feedKey: { type: String, required: true, immutable: true },
  generation: { type: Number, required: true, immutable: true },
  publishedAt: { type: Date, required: true, immutable: true },
  freshUntil: { type: Date, required: true, immutable: true },
  dataStatus: { type: String, enum: ['FRESH', 'PENDING_VALIDATION'], required: true, immutable: true },
}, { versionKey: false });
publicationSchema.index({ feedKey: 1, generation: 1 }, { unique: true });
publicationSchema.index({ feedKey: 1, publishedAt: 1, generation: 1 });
publicationSchema.pre('save', function () { if (!this.isNew) throw new Error('Calendar publication history is immutable'); });
for (const operation of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete']) {
  publicationSchema.pre(operation, function () { throw new Error('Calendar publication history is immutable'); });
}

function calendarSnapshotChecksum(events, verification) {
  const content = verification?.relevanceVersion === CALENDAR_SCOPE_VERSION ? [events, verification] : events;
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

function verifiedCalendarSnapshot(snapshot) {
  return Boolean(typeof snapshot?.provider === 'string' && snapshot.provider.trim() && Array.isArray(snapshot.events)
    && calendarSnapshotChecksum(snapshot.events, snapshot.verification) === snapshot.checksum);
}

module.exports = {
  verifiedCalendarSnapshot,
  calendarSnapshotChecksum,
  NewsCalendarSnapshot: mongoose.models.NewsCalendarSnapshot || mongoose.model('NewsCalendarSnapshot', snapshotSchema),
  NewsCalendarState: mongoose.models.NewsCalendarState || mongoose.model('NewsCalendarState', stateSchema),
  NewsCalendarPublication: mongoose.models.NewsCalendarPublication || mongoose.model('NewsCalendarPublication', publicationSchema),
};
