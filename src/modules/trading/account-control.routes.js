'use strict';
const { isInstantProduct, INSTANT_PRODUCT, INSTANT_RISK_POLICY_VERSION } = require('./instant-execution-policy');

const express = require('express');
const { z } = require('zod');
const { AppError } = require('../../shared/errors/app-error');
const { requireServicePrincipal, requireConfiguredLegacyTenant } = require('../auth/auth.middleware');
const { serializeAccount } = require('./trading.serializer');
const { applyPermissionUpdate } = require('./trading-permission-contract');
const { INSTANT_ACTIVATION_SCOPE } = require('./account-control.service');

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Expected a MongoDB ObjectId');
const decimalInput = z.union([z.string().min(1), z.number().finite()]).transform(value => String(value));
const nullableDecimal = z.union([z.string().min(1), z.number().finite(), z.null()]).optional().transform(value => value == null ? null : String(value));
const patchNullableDecimal = z.union([z.string().min(1), z.number().finite(), z.null()]).optional().transform(value => value === undefined ? undefined : value === null ? null : String(value));
const limitRule = z.object({ limit: decimalInput, reference: z.string().trim().min(1).max(64).optional() }).strict();
const riskPolicy = z.object({ dailyLoss: limitRule.optional(), maxLoss: limitRule.optional(), profitTarget: decimalInput.optional(), breachAction: z.enum(['LOCK_ONLY', 'CANCEL_ORDERS_AND_LOCK', 'LIQUIDATE_AND_LOCK']).optional(), maxOpenPositions: z.number().int().positive().nullable().optional(), maxPositionsPerSymbol: z.number().int().positive().nullable().optional(), maxPendingOrders: z.number().int().positive().nullable().optional(), maxPendingOrdersPerSymbol: z.number().int().positive().nullable().optional(), maxPositionVolume: nullableDecimal, maxSymbolVolume: nullableDecimal, maxTotalVolume: nullableDecimal, maxRiskPerTradePercent: nullableDecimal, maxAggregateRiskPercent: nullableDecimal, maxMarginUsagePercent: nullableDecimal, maxSingleOrderMarginPercentOfFree: nullableDecimal, maxSymbolMarginPercentOfPermitted: nullableDecimal, allowedSymbols: z.array(z.string().trim().min(1).max(32)).optional() }).strict().optional();
const riskPolicyPatch = z.object({ dailyLoss: limitRule.optional(), maxLoss: limitRule.optional(), profitTarget: decimalInput.optional(), breachAction: z.enum(['LOCK_ONLY', 'CANCEL_ORDERS_AND_LOCK', 'LIQUIDATE_AND_LOCK']).optional(), maxOpenPositions: z.number().int().positive().nullable().optional(), maxPositionsPerSymbol: z.number().int().positive().nullable().optional(), maxPendingOrders: z.number().int().positive().nullable().optional(), maxPendingOrdersPerSymbol: z.number().int().positive().nullable().optional(), maxPositionVolume: patchNullableDecimal, maxSymbolVolume: patchNullableDecimal, maxTotalVolume: patchNullableDecimal, maxRiskPerTradePercent: patchNullableDecimal, maxAggregateRiskPercent: patchNullableDecimal, maxMarginUsagePercent: patchNullableDecimal, maxSingleOrderMarginPercentOfFree: patchNullableDecimal, maxSymbolMarginPercentOfPermitted: patchNullableDecimal, allowedSymbols: z.array(z.string().trim().min(1).max(32)).optional() }).strict().optional();
const tradingPermissions = z.object({
  newsTrading: z.boolean(),
  weekendHolding: z.boolean(),
  highImpactOnly: z.literal(true).optional().default(true),
  newsRestrictionBeforeMinutes: z.literal(5).optional().default(5),
  newsRestrictionAfterMinutes: z.literal(5).optional().default(5),
  closeReduceAlwaysAllowed: z.literal(true).optional().default(true),
  pendingEntriesBlocked: z.literal(true).optional().default(true),
  weekendCloseBufferMinutes: z.literal(5).optional().default(5),
  weekendBreach: z.literal(false).optional().default(false),
  carryToMaster: z.literal(true).optional().default(true),
}).strict();
const metadataValue = z.union([z.string(), z.number(), z.boolean()]);
const stagedInstantSchema = z.object({
  externalRef: z.string().min(1).max(128),
  ownerExternalRef: z.string().min(1).max(128),
  initialBalance: z.string().min(1).max(8),
  metadata: z.object({
    commercialProduct: z.literal(INSTANT_PRODUCT),
    riskPolicyVersion: z.literal(INSTANT_RISK_POLICY_VERSION),
    fundedAccountId: z.string().min(1).max(128),
  }).strict(),
}).strict();
const activateInstantSchema = z.object({
  ownerExternalRef: z.string().min(1).max(128),
  fundedAccountId: z.string().min(1).max(128),
  provisioningContractHash: z.string().regex(/^[a-f0-9]{64}$/),
  paidOrderId: z.string().min(1).max(128),
  paymentId: objectId,
  activationId: z.string().min(1).max(160),
}).strict();
const provisionSchema = z.object({ externalRef: z.string().trim().min(1).max(256), ownerExternalRef: z.string().trim().min(1).max(256).nullable().optional(), userId: objectId.nullable().optional(), accountCode: z.string().trim().min(1).max(64).optional(), accountType: z.enum(['DEMO', 'CHALLENGE', 'FUNDED']).optional().default('CHALLENGE'), currency: z.string().trim().min(3).max(8).optional().default('USD'), leverage: z.number().int().positive().max(10000).optional().default(100), initialBalance: decimalInput, activate: z.boolean().optional().default(true), riskPolicy, tradingPermissions: tradingPermissions.optional(), tradingPermissionsVersion: z.number().int().positive().optional(), riskDayKey: z.string().trim().min(1).max(32).optional(), riskTimezone: z.string().trim().min(1).max(64).optional().default('UTC'), metadata: z.record(metadataValue).optional() }).strict().superRefine((value, ctx) => { if (!value.ownerExternalRef && !value.userId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['ownerExternalRef'], message: 'Either ownerExternalRef or userId is required' }); });
const restrictSchema = z.object({ reason: z.string().trim().min(1).max(256).optional(), cancelPending: z.boolean().optional() }).strict();
const disableSchema = restrictSchema.extend({ liquidate: z.boolean().optional() }).strict();
const breachSchema = z.object({ reason: z.string().trim().min(1).max(256).optional(), action: z.enum(['LOCK_ONLY', 'CANCEL_ORDERS_AND_LOCK', 'LIQUIDATE_AND_LOCK']).nullable().optional() }).strict();
const closeSchema = z.object({ reason: z.string().trim().min(1).max(256).optional(), liquidate: z.boolean().optional() }).strict();
const flattenSchema = z.object({ reason: z.string().trim().min(1).max(256).optional() }).strict();
const lifecycleQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(500).optional().default(100) }).strict();
const observabilityQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(200).optional().default(100) }).strict();
const policyTransitionSchema = z.object({
  migrationId: z.string().trim().min(1).max(256),
  fromVersion: z.literal('ACG_FUNDED_V1'),
  toVersion: z.literal('ACG_FUNDED_V2'),
  riskPolicy: z.object({
    maxRiskPerTradePercent: z.null(),
    maxAggregateRiskPercent: z.null(),
    maxMarginUsagePercent: z.null(),
    maxSingleOrderMarginPercentOfFree: z.null(),
    maxSymbolMarginPercentOfPermitted: z.null(),
  }).strict(),
}).strict();

const challengeSyncSchema = z.object({
  riskPolicy: riskPolicyPatch,
  tradingPermissions: tradingPermissions.optional(),
  tradingPermissionsVersion: z.number().int().positive().optional(),
  dailyStartEquity: decimalInput.optional(),
  riskDayKey: z.string().trim().min(1).max(32).optional(),
  riskTimezone: z.string().trim().min(1).max(64).optional(),
  phase: z.string().trim().min(1).max(64).nullable().optional(),
  challengeStatus: z.string().trim().min(1).max(64).nullable().optional(),
  challengeId: z.string().trim().min(1).max(256).nullable().optional(),
  payoutStatus: z.string().trim().min(1).max(64).nullable().optional(),
  riskPolicyVersion: z.string().trim().min(1).max(64).nullable().optional(),
}).strict().superRefine((value, ctx) => { if (!Object.keys(value).length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['riskPolicy'], message: 'At least one challenge field must be supplied' }); });

function createAccountControlRouter(runtime, authService) {
  const router = express.Router();
  router.use(requireEnabled(runtime));

  router.post('/provision', requireServicePrincipal(authService, ["accounts:provision","accounts:write"]), async (req, res) => { const result = await runtime.accountControlService.provision({ ...parse(provisionSchema, req.body), tenantId: req.servicePrincipal.tenantId }); res.status(result.idempotentReplay ? 200 : 201).json(result); });
  router.post('/provision-instant', requireServicePrincipal(authService, ['accounts:provision', 'accounts:write']), requireConfiguredLegacyTenant(runtime), async (req, res) => {
    const identity = parse(stagedInstantSchema, req.body);
    const result = await runtime.accountControlService.provisionInstantStaged({ ...identity, tenantId: req.servicePrincipal.tenantId });
    res.status(result.idempotentReplay ? 200 : 201).json(result);
  });
  router.post('/:accountId/activate-instant', requireServicePrincipal(authService, INSTANT_ACTIVATION_SCOPE), requireConfiguredLegacyTenant(runtime), async (req, res) => {
    const accountId = parseId(req.params.accountId);
    const claims = parse(activateInstantSchema, req.body);
    const result = await runtime.accountControlService.activateInstantLocal(accountId, claims, req.servicePrincipal);
    res.status(result.idempotentReplay ? 200 : 201).json(result);
  });
  router.post('/:accountId/activate-instant-staging', requireServicePrincipal(authService, INSTANT_ACTIVATION_SCOPE), requireConfiguredLegacyTenant(runtime), async (req, res) => {
    const accountId = parseId(req.params.accountId);
    const claims = parse(activateInstantSchema, req.body);
    const result = await runtime.accountControlService.activateInstantStaging(accountId, claims, req.servicePrincipal);
    res.status(result.idempotentReplay ? 200 : 201).json(result);
  });
  router.post('/:accountId/activate-instant-live', requireServicePrincipal(authService, INSTANT_ACTIVATION_SCOPE), requireConfiguredLegacyTenant(runtime), async (req, res) => {
    const accountId = parseId(req.params.accountId);
    const claims = parse(activateInstantSchema, req.body);
    const result = await runtime.accountControlService.activateInstantLive(accountId, claims, req.servicePrincipal);
    res.status(result.idempotentReplay ? 200 : 201).json(result);
  });
  router.post('/:accountId/scale-instant', requireServicePrincipal(authService, INSTANT_ACTIVATION_SCOPE), requireConfiguredLegacyTenant(runtime), async (req, res) => {
    const command = parse(z.object({
      stepId: z.string().regex(/^[a-f0-9]{24}$/), fundedAccountId: z.string().min(1).max(128),
      ownerExternalRef: z.string().min(1).max(128), receiptOnly: z.boolean().optional(),
      fromAllocationUsd: z.number().int().positive(), toAllocationUsd: z.number().int().max(25000),
    }).strict(), req.body);
    const receipt = await runtime.accountControlService.scaleInstant(parseId(req.params.accountId), command, req.servicePrincipal);
    res.set('Cache-Control', 'no-store').json(receipt);
  });
  const instantSettlementRoutes = express.Router({ mergeParams: true });
  instantSettlementRoutes.use(requireServicePrincipal(authService, 'accounts:instant-settle'), requireConfiguredLegacyTenant(runtime), async (req, _res, next) => {
    if (!runtime.instantSettlement) throw new AppError('Instant settlement staging is disabled', { statusCode: 404, code: 'INSTANT_SETTLEMENT_DISABLED' });
    const accountId = parseId(req.params.accountId);
    const tenantId = String(req.servicePrincipal.tenantId);
    await assertTenantAccount(runtime, tenantId, accountId);
    const claimId = parse(z.string().trim().min(1).max(128), req.params.claimId);
    req.instantSettlementScope = { tenantId, accountId, claimId };
    next();
  });
  instantSettlementRoutes.get('/checkpoint', async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await runtime.instantSettlement.checkpoint(req.instantSettlementScope));
  });
  instantSettlementRoutes.get('/progress', async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await runtime.instantSettlement.progress(req.instantSettlementScope));
  });
  instantSettlementRoutes.get('/receipt', async (req, res) => {
    res.set('Cache-Control', 'no-store').json({ receipt: await runtime.instantSettlement.receipt(req.instantSettlementScope) });
  });
  instantSettlementRoutes.post('/commit', async (req, res) => {
    res.json(await runtime.instantSettlement.commit(req.instantSettlementScope, req.body));
  });
  router.use('/:accountId/instant-settlement/:claimId', instantSettlementRoutes);
  router.get('/:accountId/instant-news-calendar', requireServicePrincipal(authService, ['accounts:read', 'accounts:write']), requireConfiguredLegacyTenant(runtime), async (req, res) => {
    if (!runtime.instantDashboardCalendar) {
      throw new AppError('Instant calendar is disabled', { statusCode: 404, code: 'INSTANT_CALENDAR_DISABLED' });
    }
    const accountId = parseId(req.params.accountId);
    await assertTenantAccount(runtime, req.servicePrincipal.tenantId, accountId);
    const account = await runtime.accountControlService.getById(accountId);
    if (account.capabilities?.commercialProduct !== INSTANT_PRODUCT) {
      throw new AppError('Instant account not found', { statusCode: 404, code: 'INSTANT_ACCOUNT_NOT_FOUND' });
    }
    const { from, to } = parse(z.object({ from: z.string().max(10), to: z.string().max(10) }).strict(), req.query);
    res.set('Cache-Control', 'no-store').json(await runtime.instantDashboardCalendar({ from, to }));
  });
  router.get('/:accountId/instant-news-evidence/:dealId', requireServicePrincipal(authService, 'accounts:instant-evidence'), requireConfiguredLegacyTenant(runtime), async (req, res) => {
    if (!runtime.instantNewsEvidence) throw new AppError('Instant staging evidence is disabled', { statusCode: 404, code: 'INSTANT_EVIDENCE_DISABLED' });
    const accountId = parseId(req.params.accountId);
    const tenantId = req.servicePrincipal.tenantId;
    await assertTenantAccount(runtime, tenantId, accountId);
    const account = await runtime.accountControlService.getById(accountId);
    if (account.capabilities?.commercialProduct !== INSTANT_PRODUCT) {
      throw new AppError('Instant account not found', { statusCode: 404, code: 'INSTANT_ACCOUNT_NOT_FOUND' });
    }
    const dealId = parse(z.string().trim().min(1).max(128), req.params.dealId);
    res.json(await runtime.instantNewsEvidence.evaluate({ tenantId, accountId, dealId, evaluatedAt: new Date() }));
  });
  router.get('/:accountId', requireServicePrincipal(authService, ["accounts:read","accounts:write"]), async (req, res) => { const accountId = parseId(req.params.accountId); await assertTenantAccount(runtime, req.servicePrincipal.tenantId, accountId); res.json({ account: await runtime.accountControlService.getById(accountId) }); });
  router.get('/:accountId/lifecycle', requireServicePrincipal(authService, ["accounts:read","accounts:write"]), async (req, res) => {
    const accountId = parseId(req.params.accountId); await assertTenantAccount(runtime, req.servicePrincipal.tenantId, accountId); const { limit } = parse(lifecycleQuerySchema, req.query || {});
    const events = await runtime.accountControlService.lifecycleModel.find({ tenantId: req.servicePrincipal.tenantId, accountId }).sort({ createdAt: -1, _id: -1 }).limit(limit).lean();
    res.json({ events: events.map(event => ({ id: String(event._id), eventId: event.eventId, type: event.type, fromStatus: event.fromStatus, toStatus: event.toStatus, tradingEnabledBefore: event.tradingEnabledBefore, tradingEnabledAfter: event.tradingEnabledAfter, reason: event.reason, actorType: event.actorType, actorRef: event.actorRef || null, metadata: event.metadata instanceof Map ? Object.fromEntries(event.metadata) : (event.metadata || {}), createdAt: event.createdAt ? new Date(event.createdAt).toISOString() : null })) });
  });

  router.get('/:accountId/admin-observability', requireServicePrincipal(authService, ["accounts:observe","accounts:write"]), async (req, res) => {
    const accountId = parseId(req.params.accountId);
    await assertTenantAccount(runtime, req.servicePrincipal.tenantId, accountId);
    const { limit } = parse(observabilityQuerySchema, req.query || {});

    const [account, openPositions, closedPositions, deals, orders, lifecycle, policyTransitions, tradingPolicyShadowEvents, weekendActions, tradingPermissionStatus] = await Promise.all([
      runtime.accountControlService.getById(accountId),
      runtime.tradingHistoryService.positions(accountId, { limit, status: 'OPEN', tenantId: req.servicePrincipal.tenantId }),
      runtime.tradingHistoryService.positions(accountId, { limit, status: 'CLOSED', tenantId: req.servicePrincipal.tenantId }),
      runtime.tradingHistoryService.deals(accountId, { limit, tenantId: req.servicePrincipal.tenantId }),
      runtime.tradingHistoryService.orders(accountId, { limit, tenantId: req.servicePrincipal.tenantId }),
      runtime.accountControlService.lifecycleModel
        .find({ tenantId: req.servicePrincipal.tenantId, accountId })
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit)
        .lean(),
      runtime.accountControlService.policyTransitionModel
        .find({ tenantId: req.servicePrincipal.tenantId, accountId })
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit)
        .lean(),
      runtime.tradingPermissionPolicyService.listShadowEvents(accountId, { limit }),
      runtime.weekendActionService?.listActions(accountId, { limit }) || [],
      runtime.tradingPermissionPolicyService.policyStatus?.(accountId, null) || null,
    ]);

    res.json({
      account,
      weekendActions,
      tradingPermissionStatus,
      openPositions,
      closedPositions,
      deals,
      orders,
      lifecycle: lifecycle.map(event => ({
        id: String(event._id),
        eventId: event.eventId,
        type: event.type,
        fromStatus: event.fromStatus,
        toStatus: event.toStatus,
        tradingEnabledBefore: event.tradingEnabledBefore,
        tradingEnabledAfter: event.tradingEnabledAfter,
        reason: event.reason,
        actorType: event.actorType,
        actorRef: event.actorRef || null,
        metadata: event.metadata instanceof Map ? Object.fromEntries(event.metadata) : (event.metadata || {}),
        createdAt: event.createdAt ? new Date(event.createdAt).toISOString() : null,
      })),
      tradingPolicyShadowEvents: tradingPolicyShadowEvents.map(event => ({
        id: String(event._id),
        type: event.type,
        symbol: event.symbol,
        action: event.action,
        referenceId: event.referenceId || null,
        eventId: event.eventId || null,
        eventTitle: event.eventTitle || null,
        eventCurrency: event.eventCurrency || null,
        eventAt: event.eventAt ? new Date(event.eventAt).toISOString() : null,
        windowFrom: event.windowFrom ? new Date(event.windowFrom).toISOString() : null,
        windowUntil: event.windowUntil ? new Date(event.windowUntil).toISOString() : null,
        weekendCloseAt: event.weekendCloseAt ? new Date(event.weekendCloseAt).toISOString() : null,
        weekendAutoCloseAt: event.weekendAutoCloseAt ? new Date(event.weekendAutoCloseAt).toISOString() : null,
        enforcementEnabled: event.enforcementEnabled === true,
        permissionVersion: event.permissionVersion,
        calendarSnapshotVersion: event.calendarSnapshotVersion,
        scheduleVersion: event.scheduleVersion,
        policyEngineVersion: event.policyEngineVersion,
        observedAt: event.observedAt ? new Date(event.observedAt).toISOString() : null,
      })),
      policyTransitions: policyTransitions.map(transition => ({
        id: String(transition._id),
        transitionId: transition.transitionId || null,
        migrationId: transition.migrationId,
        fromVersion: transition.fromVersion,
        toVersion: transition.toVersion,
        effectiveRiskSequence: Number(transition.effectiveRiskSequence),
        effectiveFinancialRevision: Number(transition.effectiveFinancialRevision),
        originalProvisioningContractHash: transition.originalProvisioningContractHash || null,
        preservedStateHashBefore: transition.preservedStateHashBefore,
        preservedStateHashAfter: transition.preservedStateHashAfter,
        status: transition.status,
        verifiedAt: transition.verifiedAt ? new Date(transition.verifiedAt).toISOString() : null,
        createdAt: transition.createdAt ? new Date(transition.createdAt).toISOString() : null,
      })),
    });
  });

  router.post('/:accountId/two-step-exposure', requireServicePrincipal(authService, ['funded:policy-migration','accounts:write']), requireConfiguredLegacyTenant(runtime), async (req, res) => {
    const accountId = parseId(req.params.accountId);
    await assertTenantAccount(runtime, req.servicePrincipal.tenantId, accountId);
    const command = parse(z.object({
      version: z.literal('ACG_2STEP_V3'), accountType: z.enum(['CHALLENGE','FUNDED']).default('CHALLENGE'),
      receipt: z.string().regex(/^[a-f0-9]{64}$/),
      fundedAccountId: z.string().min(1), ownerExternalRef: z.string().min(1), phase: z.union([z.literal(1), z.literal(2)]),
    }).strict(), req.body);
    res.json(await runtime.accountControlService.activateTwoStep(accountId, command, req.servicePrincipal.tenantId));
  });

  router.post('/:accountId/policy-transitions', requireServicePrincipal(authService, ["funded:policy-migration","accounts:write"]), requireConfiguredLegacyTenant(runtime), async (req, res) => {
    const accountId = parseId(req.params.accountId);
    await assertTenantAccount(runtime, req.servicePrincipal.tenantId, accountId);
    const command = parse(policyTransitionSchema, req.body || {});
    res.json(await runtime.accountControlService.transitionRiskPolicy(accountId, command));
  });

  router.patch('/:accountId/challenge', requireServicePrincipal(authService, ["risk:write","accounts:write"]), async (req, res) => {
    const accountId = parseId(req.params.accountId);
    const patch = parse(challengeSyncSchema, req.body || {});
    await assertTenantAccount(runtime, req.servicePrincipal.tenantId, accountId);
    const account = await runtime.commandQueue.run(accountId, async () => {
      const doc = await runtime.accountControlService.accountModel.findOne({ _id: accountId, tenantId: req.servicePrincipal.tenantId });
      if (!doc) throw new AppError('Trading account was not found for this tenant', { statusCode: 404, code: 'ACCOUNT_NOT_FOUND' });
      if (isInstantProduct(doc.metadata)) {
        throw new AppError('Challenge policy updates are unavailable for Instant accounts', {
          statusCode: 409, code: 'INSTANT_CHALLENGE_SYNC_FORBIDDEN',
        });
      }
      if (patch.riskPolicy?.dailyLoss) { doc.riskPolicy.dailyLoss.limit = patch.riskPolicy.dailyLoss.limit; if (patch.riskPolicy.dailyLoss.reference) doc.riskPolicy.dailyLoss.reference = patch.riskPolicy.dailyLoss.reference; }
      if (patch.riskPolicy?.maxLoss) { doc.riskPolicy.maxLoss.limit = patch.riskPolicy.maxLoss.limit; if (patch.riskPolicy.maxLoss.reference) doc.riskPolicy.maxLoss.reference = patch.riskPolicy.maxLoss.reference; }
      for (const key of ['profitTarget','breachAction','maxOpenPositions','maxPositionsPerSymbol','maxPendingOrders','maxPendingOrdersPerSymbol','maxPositionVolume','maxSymbolVolume','maxTotalVolume','maxRiskPerTradePercent','maxAggregateRiskPercent','maxMarginUsagePercent','maxSingleOrderMarginPercentOfFree','maxSymbolMarginPercentOfPermitted','allowedSymbols']) if (patch.riskPolicy && patch.riskPolicy[key] !== undefined) doc.riskPolicy[key] = patch.riskPolicy[key];
      if (patch.dailyStartEquity !== undefined) doc.state.dailyStartEquity = patch.dailyStartEquity;
      if (patch.riskDayKey !== undefined) doc.riskDayKey = patch.riskDayKey;
      if (patch.riskTimezone !== undefined) doc.riskTimezone = patch.riskTimezone;
      if (patch.tradingPermissions !== undefined) applyPermissionUpdate(doc, patch.tradingPermissions, patch.tradingPermissionsVersion);
      const metadata = doc.metadata || new Map();
      const metadataPatch = { challengePhase: patch.phase, challengeStatus: patch.challengeStatus, challengeId: patch.challengeId, payoutStatus: patch.payoutStatus, riskPolicyVersion: patch.riskPolicyVersion };
      for (const [key, value] of Object.entries(metadataPatch)) if (value !== undefined) { if (value === null) metadata.delete(key); else metadata.set(key, String(value)); }
      doc.metadata = metadata;
      await doc.save();
      runtime.valuationEngine?.scheduleAccountRevalue?.(accountId, 'challenge-sync');
      return doc;
    });
    const serialized = serializeAccount(account);
    try { runtime.eventBus?.emit?.('trading.account.updated', serialized); } catch (_) { /* realtime snapshot will reconcile */ }
    res.json({ operation: 'CHALLENGE_SYNC', account: serialized });
  });

  router.post('/:accountId/pause', requireServicePrincipal(authService, ["accounts:control","accounts:write"]), tenantCommand(runtime, 'pause', restrictSchema));
  router.post('/:accountId/stage', requireServicePrincipal(authService, ["accounts:control","accounts:write"]), tenantCommand(runtime, 'stage', restrictSchema));
  router.post('/:accountId/activate', requireServicePrincipal(authService, ["accounts:control","accounts:write"]), tenantCommand(runtime, 'activate', z.object({ reason: z.string().trim().min(1).max(256).optional() }).strict()));
  router.post('/:accountId/resume', requireServicePrincipal(authService, ["accounts:control","accounts:write"]), tenantCommand(runtime, 'resume', z.object({ reason: z.string().trim().min(1).max(256).optional() }).strict()));
  router.post('/:accountId/disable', requireServicePrincipal(authService, ["accounts:control","accounts:write"]), tenantCommand(runtime, 'disable', disableSchema));
  router.post('/:accountId/breach', requireServicePrincipal(authService, ["accounts:control","accounts:write"]), tenantCommand(runtime, 'breach', breachSchema));
  router.post('/:accountId/flatten', requireServicePrincipal(authService, ["accounts:control","accounts:write"]), tenantCommand(runtime, 'flatten', flattenSchema));
  router.post('/:accountId/close', requireServicePrincipal(authService, ["accounts:control","accounts:write"]), async (req, res) => { const accountId = parseId(req.params.accountId); await assertTenantAccount(runtime, req.servicePrincipal.tenantId, accountId); const options = parse(closeSchema, req.body || {}); res.json(await runtime.accountControlService.close(accountId, options)); });
  return router;
}

function tenantCommand(runtime, method, schema) { return async (req, res) => { const accountId = parseId(req.params.accountId); await assertTenantAccount(runtime, req.servicePrincipal.tenantId, accountId); res.json(await runtime.accountControlService[method](accountId, parse(schema, req.body || {}))); }; }
async function assertTenantAccount(runtime, tenantId, accountId) { const account = await runtime.accountControlService.accountModel.findOne({ _id: accountId, tenantId }).select('_id').lean(); if (!account) throw new AppError('Trading account was not found for this tenant', { statusCode: 404, code: 'ACCOUNT_NOT_FOUND' }); }
function requireEnabled(runtime) { return (_req, _res, next) => runtime.enabled ? next() : next(new AppError('Trading API is disabled', { statusCode: 503, code: 'TRADING_API_DISABLED' })); }
function parseId(value) { const result = objectId.safeParse(value); if (!result.success) throw validationError(result.error); return result.data; }
function parse(schema, value) { const result = schema.safeParse(value); if (!result.success) throw validationError(result.error); return result.data; }
function validationError(error) { return new AppError('Invalid account control command', { statusCode: 400, code: 'INVALID_ACCOUNT_CONTROL_COMMAND', details: error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) }); }

module.exports = { createAccountControlRouter, provisionSchema, stagedInstantSchema, activateInstantSchema, tradingPermissions, restrictSchema, disableSchema, breachSchema, closeSchema, flattenSchema, lifecycleQuerySchema, observabilityQuerySchema, challengeSyncSchema, policyTransitionSchema };
