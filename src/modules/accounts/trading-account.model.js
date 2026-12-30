'use strict';

const mongoose = require('mongoose');

const { Schema } = mongoose;
const Decimal128 = Schema.Types.Decimal128;

const limitRuleSchema = new Schema({
  limit: { type: Decimal128, required: true },
  reference: { type: String, required: true },
}, { _id: false });

const riskPolicySchema = new Schema({
  dailyLoss: { type: limitRuleSchema, required: true, default: () => ({ limit: '0', reference: 'DAILY_START_EQUITY' }) },
  maxLoss: { type: limitRuleSchema, required: true, default: () => ({ limit: '0', reference: 'INITIAL_BALANCE' }) },
  profitTarget: { type: Decimal128, required: true, default: '0' },
  breachAction: { type: String, enum: ['LOCK_ONLY', 'CANCEL_ORDERS_AND_LOCK', 'LIQUIDATE_AND_LOCK'], default: 'LIQUIDATE_AND_LOCK' },
  maxOpenPositions: { type: Number, default: 10, min: 1 },
  maxPositionsPerSymbol: { type: Number, default: 3, min: 1 },
  maxPendingOrders: { type: Number, default: 10, min: 1 },
  maxPendingOrdersPerSymbol: { type: Number, default: 3, min: 1 },
  maxPositionVolume: { type: Decimal128, default: null },
  maxSymbolVolume: { type: Decimal128, default: null },
  maxTotalVolume: { type: Decimal128, default: null },
  maxRiskPerTradePercent: { type: Decimal128, default: null },
  maxAggregateRiskPercent: { type: Decimal128, default: null },
  maxMarginUsagePercent: { type: Decimal128, default: null },
  maxSingleOrderMarginPercentOfFree: { type: Decimal128, default: null },
  maxSymbolMarginPercentOfPermitted: { type: Decimal128, default: null },
  allowedSymbols: [{ type: String, uppercase: true, trim: true }],
}, { _id: false });

const tradingPermissionsSchema = new Schema({
  newsTrading: { type: Boolean, default: true },
  weekendHolding: { type: Boolean, default: true },
  highImpactOnly: { type: Boolean, default: true },
  newsRestrictionBeforeMinutes: { type: Number, default: 5, min: 0, max: 120 },
  newsRestrictionAfterMinutes: { type: Number, default: 5, min: 0, max: 120 },
  closeReduceAlwaysAllowed: { type: Boolean, default: true },
  pendingEntriesBlocked: { type: Boolean, default: true },
  weekendCloseBufferMinutes: { type: Number, default: 5, min: 0, max: 120 },
  weekendBreach: { type: Boolean, default: false },
  carryToMaster: { type: Boolean, default: true },
}, { _id: false });

const accountStateSchema = new Schema({
  initialBalance: { type: Decimal128, required: true },
  balance: { type: Decimal128, required: true },
  equity: { type: Decimal128, required: true },
  floatingPnl: { type: Decimal128, required: true, default: '0' },
  realizedPnlToday: { type: Decimal128, required: true, default: '0' },
  usedMargin: { type: Decimal128, required: true, default: '0' },
  freeMargin: { type: Decimal128, required: true },
  marginLevel: { type: Decimal128, default: null },
  dailyStartEquity: { type: Decimal128, required: true },
}, { _id: false });

const instantRiskSchema = new Schema({
  originalAllocation: { type: Decimal128, required: true, immutable: true },
  highWaterBalance: { type: Decimal128, required: true },
  scaledAllocation: Decimal128,
  scaleFloor: Decimal128,
  scaleFloorLocked: Boolean,
  dailyPausedRiskDayKey: { type: String, default: null },
}, { _id: false });

const tradingAccountSchema = new Schema({
  tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true, immutable: true, index: true },
  accountCode: { type: String, required: true, uppercase: true, trim: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  ownerExternalRef: { type: String, default: null, index: true },
  externalRef: { type: String, required: true, trim: true },

  accountType: { type: String, enum: ['DEMO', 'CHALLENGE', 'FUNDED'], default: 'DEMO', index: true },
  positionMode: { type: String, enum: ['HEDGING'], default: 'HEDGING' },
  currency: { type: String, uppercase: true, trim: true, default: 'USD' },
  leverage: { type: Number, required: true, min: 1, default: 100 },
  status: { type: String, enum: ['ACTIVE', 'PAUSED', 'BREACHED', 'DISABLED', 'CLOSED'], default: 'ACTIVE', index: true },

  state: { type: accountStateSchema, required: true },
  instantRisk: { type: instantRiskSchema, default: undefined },
  instantActivationRevokedAt: { type: Date, default: undefined },
  riskPolicy: { type: riskPolicySchema, required: true, default: () => ({}) },
  tradingPermissions: { type: tradingPermissionsSchema, required: true, default: () => ({}) },
  tradingPermissionsVersion: { type: Number, default: 0, min: 0 },
  riskDayKey: { type: String, required: true, index: true },
  riskTimezone: { type: String, default: 'UTC' },
  tradingEnabled: { type: Boolean, default: true, index: true },
  federationEnabled: { type: Boolean, default: true, index: true },
  provisioningContractHash: { type: String, default: null, immutable: true },
  financialRevision: { type: Number, default: 0, min: 0 },
  exposureV3: { type: new mongoose.Schema({
    version: { type: String, enum: ['ACG_2STEP_V3'], required: true },
    receipt: { type: String, required: true },
    activatedAt: { type: Date, required: true },
  }, { _id: false }), default: undefined },
  policyExecutionRevision: { type: Number, default: 0, min: 0 },
  executionRestrictions: { type: [new Schema({
    deadlineId: { type: String, required: true }, symbol: { type: String, required: true },
    startsAt: { type: Date, required: true }, expiresAt: { type: Date, required: true },
    permissionVersion: { type: Number, required: true },
    scheduleVersion: { type: Number, required: true },
    scheduleHash: { type: String, required: true },
  }, { _id: false })], default: [] },
  riskSequence: { type: Number, default: 0, min: 0 },
  lastEvaluatedRiskSequence: { type: Number, default: 0, min: 0 },
  riskProcessingState: { type: String, enum: ['RESOLVED', 'RISK_UNRESOLVED'], default: 'RESOLVED', index: true },
  riskUnresolvedReason: { type: String, default: null },
  riskUnresolvedSince: { type: Date, default: null },
  marginStopOutState: { type: String, enum: ['NONE', 'ACTIVE'], default: 'NONE', index: true },
  marginStopOutEpisodeId: { type: String, default: null },
  marginStopOutStartedAt: { type: Date, default: null },
  marginStopOutRecoveredAt: { type: Date, default: null },
  breachedAt: { type: Date, default: null },
  closedAt: { type: Date, default: null },
  metadata: { type: Map, of: String, default: {} },
}, {
  timestamps: true,
  optimisticConcurrency: true,
});

tradingAccountSchema.pre('validate', function requireOwner() {
  if (!this.userId && !this.ownerExternalRef) this.invalidate('ownerExternalRef', 'Either userId or ownerExternalRef is required');
});

tradingAccountSchema.index({ tenantId: 1, accountCode: 1 }, { unique: true });
tradingAccountSchema.index({ tenantId: 1, externalRef: 1 }, { unique: true });
tradingAccountSchema.index({ tenantId: 1, ownerExternalRef: 1, status: 1 });
tradingAccountSchema.index({ tenantId: 1, status: 1, tradingEnabled: 1 });
tradingAccountSchema.index({ tenantId: 1, ownerExternalRef: 1, federationEnabled: 1, status: 1 });

const TradingAccount = mongoose.models.TradingAccount || mongoose.model('TradingAccount', tradingAccountSchema);

module.exports = { TradingAccount, tradingAccountSchema, tradingPermissionsSchema };
