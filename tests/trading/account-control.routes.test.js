'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  challengeSyncSchema, policyTransitionSchema, provisionSchema, stagedInstantSchema, activateInstantSchema,
} = require('../../src/modules/trading/account-control.routes');
const { serializeAccount } = require('../../src/modules/trading/trading.serializer');
const { instantAccountFields } = require('./fixtures/instant-risk');

test('staged Instant route accepts identity fields without caller-controlled risk or activation', () => {
  const hash = 'a'.repeat(64);
  const identity = {
    externalRef: `acg-instant:${hash}:1`, ownerExternalRef: 'customer', initialBalance: '5000',
    metadata: { commercialProduct: 'ACG_INSTANT', riskPolicyVersion: 'ACG_INSTANT_V5', fundedAccountId: `ACGI-${hash}-1` },
  };
  assert.deepEqual(stagedInstantSchema.parse(identity), identity);
  assert.equal(stagedInstantSchema.safeParse({ ...identity, activate: true }).success, false);
  assert.equal(stagedInstantSchema.safeParse({ ...identity, riskPolicy: {} }).success, false);
  assert.equal(stagedInstantSchema.safeParse({ ...identity, metadata: { ...identity.metadata, currency: 'EUR' } }).success, false);
});

test('local Instant activation body cannot supply its own tenant, risk state or activation time', () => {
  const hash = 'a'.repeat(64);
  const proof = {
    activationId: `acg-instant:${hash}:1:activate`, ownerExternalRef: 'customer',
    fundedAccountId: `ACGI-${hash}-1`, provisioningContractHash: hash,
    paidOrderId: 'paid-order-1', paymentId: 'a'.repeat(24),
  };
  assert.deepEqual(activateInstantSchema.parse(proof), proof);
  for (const extra of [{ tenantId: 'b'.repeat(24) }, { status: 'PAID' }, { activatedAt: '2026-09-26T14:00:00.000Z' }]) {
    assert.equal(activateInstantSchema.safeParse({ ...proof, ...extra }).success, false);
  }
});

test('challenge sync accepts authoritative Funded risk policy version metadata', () => {
  const parsed = challengeSyncSchema.parse({
    riskPolicy: {
      maxRiskPerTradePercent: 1,
      maxAggregateRiskPercent: 2,
      maxMarginUsagePercent: 50,
      maxSingleOrderMarginPercentOfFree: 20,
      maxSymbolMarginPercentOfPermitted: 30,
      maxOpenPositions: 10,
      maxPositionsPerSymbol: 3,
      maxPendingOrders: 10,
      maxPendingOrdersPerSymbol: 3,
    },
    riskPolicyVersion: 'ACG_FUNDED_V1',
  });

  assert.equal(parsed.riskPolicyVersion, 'ACG_FUNDED_V1');
  assert.equal(parsed.riskPolicy.maxRiskPerTradePercent, '1');
  assert.equal(parsed.riskPolicy.maxAggregateRiskPercent, '2');
});

test('account serialization exposes risk policy version for audit verification', () => {
  const account = serializeAccount({
    _id: '507f1f77bcf86cd799439011',
    accountCode: 'ACG-TEST',
    accountType: 'CHALLENGE',
    currency: 'USD',
    leverage: 100,
    status: 'ACTIVE',
    tradingEnabled: true,
    riskDayKey: '2026-09-26',
    riskTimezone: 'UTC',
    state: {},
    riskPolicy: {},
    metadata: new Map([
      ['fundedAccountId', 'ACG-FUNDED-1'],
      ['riskPolicyVersion', 'ACG_FUNDED_V1'],
    ]),
  });

  assert.equal(account.challenge.fundedAccountId, 'ACG-FUNDED-1');
  assert.equal(account.challenge.riskPolicyVersion, 'ACG_FUNDED_V1');
});


test('policy transition schema only permits the five explicit V2 null restrictions', () => {
  const parsed = policyTransitionSchema.parse({
    migrationId: 'v2-rollout-2026-09:account-1',
    fromVersion: 'ACG_FUNDED_V1',
    toVersion: 'ACG_FUNDED_V2',
    riskPolicy: {
      maxRiskPerTradePercent: null,
      maxAggregateRiskPercent: null,
      maxMarginUsagePercent: null,
      maxSingleOrderMarginPercentOfFree: null,
      maxSymbolMarginPercentOfPermitted: null,
    },
  });

  assert.equal(parsed.toVersion, 'ACG_FUNDED_V2');
  assert.equal(parsed.riskPolicy.maxRiskPerTradePercent, null);
  assert.throws(() => policyTransitionSchema.parse({
    ...parsed,
    riskPolicy: { ...parsed.riskPolicy, maxOpenPositions: null },
  }));
});

test('account serialization exposes V2 capabilities only when version and five null limits agree', () => {
  const base = {
    _id: '507f1f77bcf86cd799439011',
    accountCode: 'ACG-CAP',
    accountType: 'CHALLENGE',
    currency: 'USD',
    leverage: 100,
    status: 'ACTIVE',
    tradingEnabled: true,
    riskDayKey: '2026-09-26',
    riskTimezone: 'UTC',
    state: {},
    riskPolicy: {
      maxRiskPerTradePercent: null,
      maxAggregateRiskPercent: null,
      maxMarginUsagePercent: null,
      maxSingleOrderMarginPercentOfFree: null,
      maxSymbolMarginPercentOfPermitted: null,
    },
  };

  const v2 = serializeAccount({
    ...base,
    metadata: new Map([['riskPolicyVersion', 'ACG_FUNDED_V2']]),
  });
  assert.equal(v2.capabilities.fundedV2Confirmed, true);
  assert.equal(v2.capabilities.optionalStopLoss, true);
  assert.equal(v2.capabilities.manualLotWithoutStopLoss, true);
  assert.equal(v2.capabilities.riskPercentSizingRequiresStopDistance, true);
  assert.equal(v2.capabilities.marginStopOutLevelPercent, '50');

  const mismatched = serializeAccount({
    ...base,
    riskPolicy: { ...base.riskPolicy, maxMarginUsagePercent: '50' },
    metadata: new Map([['riskPolicyVersion', 'ACG_FUNDED_V2']]),
  });
  assert.equal(mismatched.capabilities.fundedV2Confirmed, false);
  assert.equal(mismatched.capabilities.optionalStopLoss, false);
});


test('Instant leverage metadata is exposed only for the explicit commercial product', () => {
  const master = serializeAccount({ accountType: 'FUNDED', metadata: { riskPolicyVersion: 'ACG_FUNDED_V2' } });
  const instant = serializeAccount({
    accountType: 'FUNDED',
    metadata: new Map([['commercialProduct', 'ACG_INSTANT']]),
  });

  assert.equal(Object.hasOwn(master.capabilities, 'leverageCapsByAssetClass'), false);
  assert.equal(master.riskPolicy.maxMarginUsagePercent, null);
  assert.equal(instant.capabilities.commercialProduct, 'ACG_INSTANT');
  assert.equal(instant.riskPolicy.maxMarginUsagePercent, '50');
  assert.deepEqual(instant.capabilities.leverageCapsByAssetClass, {
    FOREX: 50, METAL: 15, COMMODITY: 15, ENERGY: 15, INDEX: 15, CRYPTO: 2,
  });
  assert.ok(instant.capabilities.commoditySymbols.includes('CORN'));
});

test('a verified Instant policy supports manual lots without a stop loss', () => {
  const staged = {
    ...instantAccountFields('2026-09-26'),
    metadata: { commercialProduct: 'ACG_INSTANT', riskPolicyVersion: 'ACG_INSTANT_V5' },
  };
  const instant = serializeAccount(staged);
  assert.equal(instant.capabilities.manualLotWithoutStopLoss, true);
  assert.equal(instant.capabilities.optionalStopLoss, true);
  assert.equal(instant.capabilities.riskPercentSizingRequiresStopDistance, true);
  assert.equal(instant.capabilities.fundedV2Confirmed, false);
  assert.equal(serializeAccount({ ...staged, instantRisk: undefined }).capabilities.optionalStopLoss, false);
});

test('provisioning contract accepts only the approved trading-permission invariants', () => {
  const parsed = provisionSchema.parse({
    externalRef: 'ACG-1:phase:1',
    ownerExternalRef: 'customer-1',
    initialBalance: '100000',
    tradingPermissions: {
      newsTrading: false,
      weekendHolding: true,
      highImpactOnly: true,
      newsRestrictionBeforeMinutes: 5,
      newsRestrictionAfterMinutes: 5,
      closeReduceAlwaysAllowed: true,
      pendingEntriesBlocked: true,
      weekendCloseBufferMinutes: 5,
      weekendBreach: false,
      carryToMaster: true,
    },
  });
  assert.equal(parsed.tradingPermissions.newsTrading, false);
  assert.equal(parsed.tradingPermissions.weekendHolding, true);
  assert.throws(() => provisionSchema.parse({
    externalRef: 'ACG-2:phase:1',
    ownerExternalRef: 'customer-2',
    initialBalance: '100000',
    tradingPermissions: { newsTrading: false, newsRestrictionBeforeMinutes: 30 },
  }));
});

test('account serialization treats missing historical trading permissions as permissive', () => {
  const serialized = serializeAccount({
    _id: '507f1f77bcf86cd799439011',
    accountCode: 'ACG-LEGACY',
    accountType: 'CHALLENGE',
    currency: 'USD',
    leverage: 100,
    status: 'ACTIVE',
    tradingEnabled: true,
    state: {},
    riskPolicy: {},
    metadata: new Map(),
  });
  assert.equal(serialized.tradingPermissions.newsTrading, true);
  assert.equal(serialized.tradingPermissions.weekendHolding, true);
  assert.equal(serialized.tradingPermissions.newsRestrictionBeforeMinutes, 5);
});
