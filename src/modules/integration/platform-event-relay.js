'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const { TradingAccount } = require('../accounts/trading-account.model');
const { PlatformEventOutbox } = require('./platform-event-outbox.model');
const { buildTenantWebhookRoutes } = require('./tenant-webhook-routes');
const { safePartnerFetch } = require('./safe-partner-fetch');

class PlatformEventRelay {
  constructor({
    eventBus,
    webhookUrl,
    webhookSecret,
    legacyTenantId = null,
    partnerRoutes = [],
    enabled = false,
    fetchImpl = null,
    accountModel = TradingAccount,
    outboxModel = PlatformEventOutbox,
    logger = null,
    pollIntervalMs = 1000,
    timeoutMs = 5000,
    batchSize = 100,
    maxAttempts = 12,
    snapshotCoalesceMs = 5000,
    retentionMs = 7 * 24 * 60 * 60 * 1000,
    now = () => new Date(),
  } = {}) {
    Object.assign(this, { eventBus, webhookUrl, webhookSecret, enabled, fetchImpl, accountModel, outboxModel, logger, pollIntervalMs, timeoutMs, batchSize, maxAttempts, snapshotCoalesceMs, retentionMs, now });
    this.routes = buildTenantWebhookRoutes({ legacyTenantId, webhookUrl, webhookSecret, partnerRoutes, enabled });
    this.timer = null;
    this.started = false;
    this.running = false;
    this.tenantFlushes = new Map();
    this.listeners = [];
    this.snapshotPending = new Map();
    this.snapshotTimers = new Map();
    this.latestSnapshotSequence = new Map();
    this.snapshotRetryPending = new Set();
    this.lastSuccessfulDeliveryAt = null;
    this.lastDeliveryFailureAt = null;
    this.deliveryFailures = 0;
    this.deadEvents = 0;
    this.deadEventsByType = {};
  }

  async start() {
    if (this.started) return;
    this.started = true;
    if (!this.enabled) return;
    if (!this.routes.size) throw new Error('Platform event relay requires explicit tenant routes');
    if (this.fetchImpl != null && typeof this.fetchImpl !== 'function') throw new Error('Invalid webhook transport');
    // Realtime account snapshots are reconstructable and intentionally
    // coalesced. Immutable DEAL_CREATED and ACCOUNT_CONTROLLED facts are
    // enqueued transactionally by the trading/account services themselves.
    this.#listen('valuation.account.updated', payload => this.#queueSnapshot(payload));
    if (typeof this.outboxModel.countDocuments === 'function') {
      this.deadEvents = await this.outboxModel.countDocuments({ status: 'DEAD' });
    }
    if (typeof this.outboxModel.aggregate === 'function') {
      const groups = await this.outboxModel.aggregate([
        { $match: { status: 'DEAD' } },
        { $group: { _id: '$eventType', count: { $sum: 1 } } },
      ]);
      this.deadEventsByType = Object.fromEntries(
        (groups || []).map(item => [String(item?._id || 'UNKNOWN'), Number(item?.count || 0)]),
      );
    }
    if (
      Number(this.deadEventsByType.DEAL_CREATED || 0) > 0
      || Number(this.deadEventsByType.ACCOUNT_CONTROLLED || 0) > 0
    ) {
      const immutableDead = await this.outboxModel.find({
        status: 'DEAD',
        eventType: mongoose.trusted({ $in: ['DEAL_CREATED', 'ACCOUNT_CONTROLLED'] }),
      })
        .select('eventId aggregateId accountId eventType occurredAt attempts lastError payload.dealId payload.platformAccountId')
        .sort({ occurredAt: 1, _id: 1 })
        .lean();
      this.logger?.warn?.({
        deadImmutableEvents: (immutableDead || []).map(item => ({
          eventId: item.eventId || null,
          aggregateId: item.aggregateId || null,
          accountId: item.accountId ? String(item.accountId) : null,
          eventType: item.eventType || null,
          occurredAt: item.occurredAt || null,
          attempts: Number(item.attempts || 0),
          dealId: item.payload?.dealId || null,
          platformAccountId: item.payload?.platformAccountId || null,
          lastError: item.lastError || null,
        })),
      }, 'Dead immutable platform events require review before replay');
    }
    this.timer = setInterval(() => this.flush().catch(error => this.logger?.error({ err: error }, 'Platform event relay flush failed')), this.pollIntervalMs);
    this.timer.unref?.();
    await this.flush();
  }

  async stop() {
    for (const [event, listener] of this.listeners) this.eventBus?.off(event, listener);
    this.listeners = [];
    if (this.timer) clearInterval(this.timer);
    this.timer = null;

    const pendingSnapshots = [...this.snapshotPending.values()];
    for (const timer of this.snapshotTimers.values()) clearTimeout(timer);
    this.snapshotTimers.clear();
    this.snapshotPending.clear();
    await Promise.allSettled(pendingSnapshots.map(payload => this.#captureSnapshot(payload, 'VALUATION')));

    await Promise.allSettled([...this.tenantFlushes.values()]);
    await this.flush();
    this.started = false;
  }

  health() {
    return {
      enabled: this.enabled,
      started: this.started,
      running: this.running,
      webhookConfigured: this.routes.size > 0,
      pendingSnapshots: this.snapshotPending.size,
      snapshotRetryPending: this.snapshotRetryPending.size,
      snapshotCoalesceMs: this.snapshotCoalesceMs,
      lastSuccessfulDeliveryAt: this.lastSuccessfulDeliveryAt,
      lastDeliveryFailureAt: this.lastDeliveryFailureAt,
      deliveryFailures: this.deliveryFailures,
      deadEvents: this.deadEvents,
      deadEventsByType: { ...this.deadEventsByType },
    };
  }

  async enqueueDeal({ account, deal, session = null } = {}) {
    if (!this.enabled || !account || !deal) return null;
    const fundedAccountId = this.#aggregateId(account, 'DEAL_CREATED');
    if (!fundedAccountId) return null;

    return this.#enqueue(account, fundedAccountId, 'DEAL_CREATED', {
      provider: 'acg-trader',
      platformAccountId: String(account._id || account.id || ''),
      dealId: deal.dealId || deal.id || null,
      positionId: deal.positionId ? String(deal.positionId) : null,
      symbol: deal.symbol || null,
      side: deal.side || null,
      type: deal.type || null,
      volume: decimal(deal.volume),
      price: decimal(deal.price),
      realizedPnl: decimal(deal.realizedPnl),
      commission: decimal(deal.commission),
      referencePrice: decimal(deal.referencePrice),
      executionBid: decimal(deal.executionBid),
      executionAsk: decimal(deal.executionAsk),
      spreadPoints: decimal(deal.spreadPoints),
      providerSpreadPoints: decimal(deal.providerSpreadPoints),
      liquidityAdjustmentPoints: decimal(deal.liquidityAdjustmentPoints),
      volumeBand: deal.volumeBand || null,
      pricingModel: deal.pricingModel || null,
      executedAt: deal.executedAt instanceof Date ? deal.executedAt.toISOString() : (deal.executedAt || this.now().toISOString()),
    }, {
      phase: metadataValue(account.metadata, 'phase') || metadataValue(account.metadata, 'challengePhase'),
    }, session);
  }

  async enqueueControl({ account, sourceEvent, session = null, evidence = null } = {}) {
    if (!this.enabled || !account) return null;
    const fundedAccountId = this.#aggregateId(account, 'ACCOUNT_CONTROLLED');
    if (!fundedAccountId) return null;

    return this.#enqueue(account, fundedAccountId, 'ACCOUNT_CONTROLLED', {
      provider: 'acg-trader',
      platformAccountId: String(account._id || account.id || ''),
      status: account.status || null,
      tradingEnabled: Boolean(account.tradingEnabled),
      reason: metadataValue(account.metadata, 'lastControlReason'),
      breachedAt: account.breachedAt ? new Date(account.breachedAt).toISOString() : null,
      ...(account.closedAt && { closedAt: new Date(account.closedAt).toISOString() }),
      balance: decimal(evidence?.balance ?? account?.state?.balance),
      equity: decimal(evidence?.equity ?? account?.state?.equity),
      floatingProfit: decimal(evidence?.floatingPnl ?? account?.state?.floatingPnl),
      margin: decimal(evidence?.usedMargin ?? account?.state?.usedMargin),
      marginFree: decimal(evidence?.freeMargin ?? account?.state?.freeMargin),
      dailyStartEquity: decimal(evidence?.dailyStartEquity ?? account?.state?.dailyStartEquity),
      riskDayKey: evidence?.riskDayKey || account?.riskDayKey || null,
      breachEvidence: evidence ? {
        reason: evidence.reason || null,
        rule: evidence.rule || null,
        triggeredRules: Array.isArray(evidence.triggeredRules) ? evidence.triggeredRules.map(String) : [],
        balance: decimal(evidence.balance),
        equity: decimal(evidence.equity),
        floatingPnl: decimal(evidence.floatingPnl),
        usedMargin: decimal(evidence.usedMargin),
        freeMargin: decimal(evidence.freeMargin),
        dailyStartEquity: decimal(evidence.dailyStartEquity),
        initialBalance: decimal(evidence.initialBalance),
        limitAmount: decimal(evidence.limitAmount),
        thresholdEquity: decimal(evidence.thresholdEquity),
        actualLoss: decimal(evidence.actualLoss),
        breachAmount: decimal(evidence.breachAmount),
        riskDayKey: evidence.riskDayKey || null,
        valuationSequence: numberOrNull(evidence.valuationSequence),
        valuedAtMs: numberOrNull(evidence.valuedAtMs),
      } : null,
      sourceEvent: sourceEvent || null,
    }, {
      phase: metadataValue(account.metadata, 'phase') || metadataValue(account.metadata, 'challengePhase'),
    }, session);
  }

  async flush() {
    if (!this.enabled) return;
    // Only one in-flight batch per tenant, never one global batch lock.
    // A healthy tenant can start its next cycle while a different tenant
    // is still waiting on a network timeout.
    const work = [];
    for (const tenantId of this.routes.keys()) {
      if (this.tenantFlushes.has(tenantId)) continue;
      const task = Promise.resolve().then(async () => {
        const now = this.now();
        const due = await this.outboxModel.find({ tenantId, status: 'PENDING', nextAttemptAt: mongoose.trusted({ $lte: now }),
          ...(this.outboxModel.collection ? { $or: [{ deliveryLeaseUntil: null }, { deliveryLeaseUntil: mongoose.trusted({ $lte: now }) }] } : {}) })
          .sort({ createdAt: 1, _id: 1 })
          .limit(this.batchSize);
        for (const record of due) {
          if (String(record.tenantId) !== tenantId) continue;
          // Every record for this tenant shares one destination. On failure,
          // yield to the next cycle rather than serially timing out the batch.
          if (!await this.#deliver(record)) break;
        }
      }).finally(() => {
        this.tenantFlushes.delete(tenantId);
        this.running = this.tenantFlushes.size > 0;
      });
      this.tenantFlushes.set(tenantId, task);
      this.running = true;
      work.push(task);
    }
    const results = await Promise.allSettled(work);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  #aggregateId(account, eventType) {
    const route = this.routes.get(String(account?.tenantId || ''));
    if (!route || !route.eventTypes.includes(eventType)) return null;
    return route.legacy ? metadataValue(account.metadata, 'fundedAccountId') : account.externalRef || null;
  }

  #listen(event, handler) {
    const listener = payload => Promise.resolve(handler(payload)).catch(error => this.logger?.error({ err: error, event }, 'Failed to capture platform event'));
    this.eventBus?.on(event, listener);
    this.listeners.push([event, listener]);
  }

  #queueSnapshot(payload) {
    const accountId = accountIdOf(payload);
    if (!accountId) return;

    const sequence = Number(payload?.sequence);
    const latest = this.latestSnapshotSequence.get(accountId);
    if (Number.isFinite(sequence) && Number.isFinite(latest) && sequence <= latest) return;
    if (Number.isFinite(sequence)) this.latestSnapshotSequence.set(accountId, sequence);

    this.snapshotPending.set(accountId, payload);
    if (this.snapshotTimers.has(accountId)) return;

    const timer = setTimeout(() => {
      this.snapshotTimers.delete(accountId);
      const latestPayload = this.snapshotPending.get(accountId);
      this.snapshotPending.delete(accountId);
      if (!latestPayload) return;
      void this.#captureSnapshot(latestPayload, 'VALUATION').catch(error => {
        this.logger?.error({ err: error, accountId }, 'Failed to capture coalesced account snapshot');
      });
    }, this.snapshotCoalesceMs);
    timer.unref?.();
    this.snapshotTimers.set(accountId, timer);
  }

  async #captureSnapshot(payload, source) {
    const accountId = accountIdOf(payload);
    if (!accountId) return;
    const account = await this.accountModel.findById(accountId).lean();
    if (!account) return;

    const sequence = Number(payload?.sequence);
    const latest = this.latestSnapshotSequence.get(accountId);
    if (Number.isFinite(sequence) && Number.isFinite(latest) && sequence < latest) return;

    const fundedAccountId = this.#aggregateId(account, 'ACCOUNT_SNAPSHOT');
    if (!fundedAccountId) return;
    const state = payload?.state || account.state || {};
    const snapshotPayload = {
      provider: 'acg-trader',
      platformAccountId: accountId,
      accountCode: account.accountCode || payload?.accountCode || null,
      balance: decimal(payload?.balance ?? state.balance),
      equity: decimal(payload?.equity ?? state.equity),
      margin: decimal(payload?.usedMargin ?? state.usedMargin),
      marginFree: decimal(payload?.freeMargin ?? state.freeMargin),
      marginLevel: decimal(payload?.marginLevel),
      floatingProfit: decimal(payload?.floatingPnl ?? state.floatingPnl),
      dailyStartEquity: decimal(account?.state?.dailyStartEquity),
      riskDayKey: account?.riskDayKey || null,
      openPositions: numberOrNull(payload?.positionCount),
      valuationStatus: payload?.valuationStatus || null,
      complete: payload?.complete == null ? null : Boolean(payload.complete),
      valuationSequence: numberOrNull(payload?.sequence),
      valuedAtMs: numberOrNull(payload?.valuedAtMs),
      source,
    };
    const occurredAt = source === 'VALUATION' && Number.isFinite(Number(payload?.valuedAtMs))
      ? new Date(Number(payload.valuedAtMs))
      : this.now();
    const eventMetadata = {
      phase: metadataValue(account.metadata, 'phase') || metadataValue(account.metadata, 'challengePhase'),
      tenantId: String(account.tenantId),
      externalRef: account.externalRef || null,
    };
    const eventId = crypto.randomUUID();
    const envelope = {
      eventId: `acg-trader:${eventId}`,
      eventType: 'ACG_TRADER_ACCOUNT_SNAPSHOT',
      aggregateId: String(fundedAccountId),
      timestamp: occurredAt.toISOString(),
      payload: snapshotPayload,
      metadata: eventMetadata,
    };

    try {
      await this.#postEnvelope(String(account.tenantId), envelope);
      this.lastSuccessfulDeliveryAt = this.now().toISOString();
    } catch (error) {
      this.deliveryFailures += 1;
      this.lastDeliveryFailureAt = this.now().toISOString();
      this.logger?.warn({ err: error, accountId }, 'Realtime account snapshot delivery failed; keeping one durable retry per account');
      await this.#ensureSnapshotRetry(account, fundedAccountId, snapshotPayload, eventMetadata, occurredAt, eventId);
    }
  }

  async #ensureSnapshotRetry(account, fundedAccountId, snapshotPayload, eventMetadata, occurredAt, eventId) {
    const accountId = String(account?._id || account?.id || "");
    if (!accountId || this.snapshotRetryPending.has(accountId)) return;

    this.snapshotRetryPending.add(accountId);
    try {
      let pending = null;
      if (typeof this.outboxModel.findOne === 'function') {
        pending = await this.outboxModel
          .findOne({
            tenantId: account.tenantId,
            accountId: account._id,
            eventType: 'ACCOUNT_SNAPSHOT',
            status: 'PENDING',
          })
          .select('_id')
          .lean();
      }

      if (!pending) {
        await this.#enqueue(
          account,
          fundedAccountId,
          'ACCOUNT_SNAPSHOT',
          snapshotPayload,
          { ...eventMetadata, occurredAt },
          null,
          eventId,
        );
      }
    } catch (error) {
      this.snapshotRetryPending.delete(accountId);
      throw error;
    }
  }

  async #captureDeal(payload) {
    const accountId = accountIdOf(payload);
    if (!accountId) return;
    const account = await this.accountModel.findById(accountId).lean();
    if (!account) return;
    const fundedAccountId = this.#aggregateId(account, 'DEAL_CREATED');
    if (!fundedAccountId) return;
    await this.#enqueue(account, fundedAccountId, 'DEAL_CREATED', {
      provider: 'acg-trader',
      platformAccountId: accountId,
      dealId: payload?.dealId || payload?.id || null,
      positionId: payload?.positionId || null,
      symbol: payload?.symbol || null,
      side: payload?.side || null,
      type: payload?.type || null,
      volume: decimal(payload?.volume),
      price: decimal(payload?.price),
      realizedPnl: decimal(payload?.realizedPnl),
      commission: decimal(payload?.commission),
      referencePrice: decimal(payload?.referencePrice),
      executionBid: decimal(payload?.executionBid),
      executionAsk: decimal(payload?.executionAsk),
      spreadPoints: decimal(payload?.spreadPoints),
      providerSpreadPoints: decimal(payload?.providerSpreadPoints),
      liquidityAdjustmentPoints: decimal(payload?.liquidityAdjustmentPoints),
      volumeBand: payload?.volumeBand || null,
      pricingModel: payload?.pricingModel || null,
      executedAt: payload?.executedAt || this.now().toISOString(),
    }, { phase: metadataValue(account.metadata, 'phase') });
  }

  async #captureControl(payload, sourceEvent) {
    const accountId = accountIdOf(payload);
    if (!accountId) return;
    const account = await this.accountModel.findById(accountId).lean();
    if (!account) return;
    const fundedAccountId = this.#aggregateId(account, 'ACCOUNT_CONTROLLED');
    if (!fundedAccountId) return;
    await this.#enqueue(account, fundedAccountId, 'ACCOUNT_CONTROLLED', {
      provider: 'acg-trader',
      platformAccountId: accountId,
      status: payload?.status || account.status,
      tradingEnabled: payload?.tradingEnabled ?? account.tradingEnabled,
      reason: metadataValue(account.metadata, 'lastControlReason'),
      breachedAt: account.breachedAt ? new Date(account.breachedAt).toISOString() : null,
      balance: decimal(account?.state?.balance),
      equity: decimal(account?.state?.equity),
      floatingProfit: decimal(account?.state?.floatingPnl),
      margin: decimal(account?.state?.usedMargin),
      marginFree: decimal(account?.state?.freeMargin),
      dailyStartEquity: decimal(account?.state?.dailyStartEquity),
      riskDayKey: account?.riskDayKey || null,
      sourceEvent,
    }, { phase: metadataValue(account.metadata, 'phase') });
  }

  async #enqueue(account, aggregateId, eventType, payload, metadata = {}, session = null, eventId = null) {
    const { occurredAt = null, ...eventMetadata } = metadata || {};
    const document = {
      ...(eventId ? { eventId } : {}),
      tenantId: account.tenantId,
      accountId: account._id,
      aggregateId: String(aggregateId),
      eventType,
      occurredAt: occurredAt || this.now(),
      payload,
      metadata: { ...eventMetadata, tenantId: String(account.tenantId), externalRef: account.externalRef || null },
    };

    if (session) {
      const created = await this.outboxModel.create([document], { session });
      return created[0] || null;
    }
    return this.outboxModel.create(document);
  }

  async #deliver(record) {
    // Production always uses the native collection for compare-and-set claims.
    // Injected in-memory test doubles keep their existing save() contract.
    const collection = this.outboxModel.collection;
    const token = collection ? crypto.randomUUID() : null;
    if (collection) {
      const now = this.now();
      const claim = await collection.updateOne({
        _id: record._id, tenantId: record.tenantId, status: 'PENDING',
        nextAttemptAt: { $lte: now }, attempts: record.attempts,
        $or: [{ deliveryLeaseUntil: null }, { deliveryLeaseUntil: { $lte: now } }],
      }, { $set: {
        deliveryLeaseToken: token,
        deliveryLeaseUntil: new Date(now.getTime() + Math.max(30000, this.timeoutMs * 3)),
      } });
      if (claim.modifiedCount !== 1) return true;
    }
    const persist = async () => {
      if (!collection) { await record.save(); return true; }
      const result = await collection.updateOne({
        _id: record._id, tenantId: record.tenantId, status: 'PENDING', deliveryLeaseToken: token,
      }, { $set: {
        status: record.status, attempts: record.attempts, lastAttemptAt: record.lastAttemptAt,
        deliveredAt: record.deliveredAt ?? null, lastError: record.lastError ?? null,
        nextAttemptAt: record.nextAttemptAt, expiresAt: record.expiresAt ?? null,
        updatedAt: this.now(),
      }, $unset: { deliveryLeaseToken: '', deliveryLeaseUntil: '' } });
      return result.modifiedCount === 1;
    };
    const envelope = {
      eventId: `acg-trader:${record.eventId}`,
      eventType: `ACG_TRADER_${record.eventType}`,
      aggregateId: record.aggregateId,
      timestamp: new Date(record.occurredAt).toISOString(),
      payload: record.payload,
      metadata: record.metadata || {},
    };
    let deliveryError = null;
    try {
      await this.#postEnvelope(String(record.tenantId), envelope);
    } catch (error) {
      deliveryError = error;
    }
    // A database acknowledgement failure is not a transport failure. Leave
    // the pending claim to expire and retry the same immutable event ID.
    record.attempts += 1;
    record.lastAttemptAt = this.now();
    if (!deliveryError) {
      record.status = 'DELIVERED';
      record.deliveredAt = this.now();
      record.lastError = null;
      record.expiresAt = new Date(this.now().getTime() + this.retentionMs);
      if (!await persist()) return false;
      if (record.eventType === 'ACCOUNT_SNAPSHOT') {
        this.snapshotRetryPending.delete(String(record.accountId || ''));
      }
      this.lastSuccessfulDeliveryAt = this.now().toISOString();
      return true;
    }
    record.lastError = String(deliveryError?.message || deliveryError).slice(0, 2000);
    if (record.attempts >= this.maxAttempts) {
      record.status = 'DEAD';
      record.expiresAt = record.eventType === 'ACCOUNT_SNAPSHOT' ? new Date(this.now().getTime() + this.retentionMs) : null;
    } else {
      record.nextAttemptAt = new Date(this.now().getTime() + retryDelayMs(record.attempts));
    }
    if (!await persist()) return false;
    if (record.status === 'DEAD') {
      if (record.eventType === 'ACCOUNT_SNAPSHOT') {
        this.snapshotRetryPending.delete(String(record.accountId || ''));
      }
      this.deadEvents += 1;
      this.deadEventsByType[record.eventType] = Number(this.deadEventsByType[record.eventType] || 0) + 1;
    }
    this.deliveryFailures += 1;
    this.lastDeliveryFailureAt = this.now().toISOString();
    this.logger?.warn({ err: deliveryError, eventId: record.eventId, attempts: record.attempts }, 'Platform event delivery failed');
    return false;
  }

  async #postEnvelope(tenantId, envelope) {
    const route = this.routes.get(tenantId);
    if (!route || (envelope.metadata?.tenantId != null && String(envelope.metadata.tenantId) !== tenantId)) {
      throw new Error('Platform event tenant routing mismatch');
    }
    const timestamp = String(Date.now());
    const signature = signEnvelope(route.secret, timestamp, envelope);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const transport = this.fetchImpl || (route.legacy ? globalThis.fetch : safePartnerFetch);
      const response = await transport(route.url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-acg-event-timestamp': timestamp,
          'x-acg-event-signature': signature,
          'x-acg-event-id': envelope.eventId,
          ...(route.keyId ? { 'x-acg-key-id': route.keyId } : {}),
        },
        body: JSON.stringify(envelope),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Partner webhook returned HTTP ${response.status}`);
      return response;
    } finally {
      clearTimeout(timer);
    }
  }
}

function signEnvelope(secret, timestamp, envelope) {
  return `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${canonicalJson(envelope)}`).digest('hex')}`;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function retryDelayMs(attempt) { return Math.min(60000, 500 * (2 ** Math.max(0, attempt - 1))); }
function accountIdOf(payload) { return String(payload?.accountId || payload?.id || payload?.account?.id || '').trim(); }
function metadataValue(metadata, key) { if (!metadata) return null; if (metadata instanceof Map) return metadata.get(key) ?? null; return metadata[key] ?? null; }
function decimal(value) { if (value === null || value === undefined) return null; return value?.toString ? value.toString() : String(value); }
function numberOrNull(value) { const number = Number(value); return Number.isFinite(number) ? number : null; }

module.exports = { PlatformEventRelay, signEnvelope, canonicalJson, retryDelayMs };
