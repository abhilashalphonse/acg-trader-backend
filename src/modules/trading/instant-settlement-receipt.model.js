'use strict';

const mongoose = require('mongoose');
const { applyTenantScope } = require('./tenant-scope.plugin');

const { Schema } = mongoose;
const money = { type: Schema.Types.Decimal128, required: true, immutable: true };
const text = { type: String, required: true, immutable: true };
const revision = { type: Number, min: 0, required: true, immutable: true, validate: Number.isSafeInteger };

const schema = new Schema({
  accountId: { type: Schema.Types.ObjectId, ref: 'TradingAccount', required: true, immutable: true },
  claimId: text,
  checkpointId: text,
  policyVersion: text,
  fundedAccountId: text,
  customerId: text,
  rewardPolicyVersion: text,
  cycleNumber: { ...revision, min: 1 },
  rewardShareBps: { ...revision, enum: [8000, 9000] },
  grossCents: text,
  walletCreditCents: text,
  reservationFinancialRevision: revision,
  reservationCheckpointDigest: text,
  commitCheckpointDigest: text,
  evidenceHash: text,
  riskDayKey: text,
  riskSequence: revision,
  financialRevisionBefore: revision,
  financialRevisionAfter: revision,
  currency: text,
  grossAmount: money,
  newsAdjustment: money,
  newsBatchId: { type: String, default: null, immutable: true },
  newsEvidenceDealIds: { type: [String], default: undefined, immutable: true },
  newsCostEvidenceDigest: { type: String, match: /^[a-f0-9]{64}$/, immutable: true },
  newsCalendarEvidenceDigest: { type: String, match: /^[a-f0-9]{64}$/, immutable: true },
  newsCalendarSnapshotIds: { type: [String], default: undefined, immutable: true },
  balanceBefore: money,
  balanceAfter: money,
  dailyStartEquityBefore: money,
  dailyStartEquityAfter: money,
  highWaterBalance: money,
  permanentFloor: money,
  dailyPausedRiskDayKey: { type: String, default: null, immutable: true },
  grossLedgerEntryId: text,
  newsLedgerEntryId: { type: String, default: null, immutable: true },
  settledAt: { type: Date, required: true, immutable: true },
}, { versionKey: false });

applyTenantScope(schema);
schema.index({ tenantId: 1, claimId: 1 }, { name: 'unique_instant_settlement_claim', unique: true });

schema.pre('save', function preventReceiptMutation() {
  if (!this.isNew) throw new Error('Instant settlement receipts are immutable');
});
for (const operation of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace',
  'deleteOne', 'deleteMany', 'findOneAndDelete']) {
  schema.pre(operation, function preventReceiptMutationQuery() {
    throw new Error('Instant settlement receipts are immutable');
  });
}
schema.pre('deleteOne', { document: true, query: false }, function preventReceiptDeletion() {
  throw new Error('Instant settlement receipts are immutable');
});

const InstantSettlementReceipt = mongoose.models.InstantSettlementReceipt
  || mongoose.model('InstantSettlementReceipt', schema);

module.exports = { InstantSettlementReceipt };
