'use strict';

const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { z } = require('zod');
const { AppError } = require('../../shared/errors/app-error');
const { InstantSettlementService } = require('./instant-settlement.service');

const id = z.string().trim().min(1).max(128);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const cents = z.string().regex(/^[1-9][0-9]{0,29}$/);
const usd = z.string().regex(/^(?:0|[1-9][0-9]{0,29})\.[0-9]{2}$/);
const authorizationSchema = z.object({
  tenantId: id, accountId: id, fundedAccountId: id, customerId: id, claimId: id, checkpointId: id,
  policyVersion: z.literal('ACG_INSTANT_V5'), rewardPolicyVersion: id,
  expiresAt: z.string().datetime(), checkpointCheckedAt: z.string().datetime(), commitCheckpointDigest: digest,
  financialRevision: z.number().int().nonnegative(), reservationFinancialRevision: z.number().int().nonnegative(),
  reservationCheckpointDigest: digest, cycleNumber: z.number().int().positive(),
  rewardShareBps: z.union([z.literal(8000), z.literal(9000)]), grossCents: cents, walletCreditCents: cents,
  grossAmount: usd, availableEligibleGross: usd, remainingCycleCapacity: usd,
  newsAdjustment: usd, newsBatchId: id.nullable(),
}).strict();

const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  digest: { type: String, required: true, immutable: true },
  authorization: { type: mongoose.Schema.Types.Mixed, required: true, immutable: true },
}, { versionKey: false });
const InstantStagingSettlementAuthorization = mongoose.models.InstantStagingSettlementAuthorization
  || mongoose.model('InstantStagingSettlementAuthorization', schema);

function authorizationKey({ tenantId, accountId, claimId, checkpointId }) {
  return createHash('sha256').update(JSON.stringify([tenantId, accountId, claimId, checkpointId])).digest('hex');
}

function conflict() {
  return new AppError('The Funded settlement authorization disagrees with the stored claim.', {
    statusCode: 409, code: 'INSTANT_SETTLEMENT_AUTHORIZATION_CONFLICT',
  });
}

function createInstantSettlementTransport({
  checkpointService, authorizationModel = InstantStagingSettlementAuthorization, settlementOptions = {},
}) {
  const settlement = new InstantSettlementService({
    ...settlementOptions,
    readCheckpoint: (identity, session) => checkpointService.readCheckpoint(identity, session),
    async readAuthorization(identity, session) {
      const row = await authorizationModel.findById(authorizationKey(identity)).session(session).lean();
      if (!row) return null;
      return { ...row.authorization, expiresAt: new Date(row.authorization.expiresAt) };
    },
  });
  return Object.freeze({
    async start() {
      await authorizationModel.createCollection();
      await settlement.prepareStorage();
    },
    checkpoint: identity => checkpointService.createCheckpoint(identity),
    progress: identity => checkpointService.readProgress(identity),
    receipt: identity => settlement.getReceipt(identity),
    async commit(scope, submittedAuthorization) {
      const parsed = authorizationSchema.safeParse(submittedAuthorization);
      if (!parsed.success) {
        throw new AppError('A complete Funded settlement authorization is required.', {
          statusCode: 400, code: 'INSTANT_SETTLEMENT_AUTHORIZATION_INVALID',
        });
      }
      const authorization = parsed.data;
      if (authorization.tenantId !== scope.tenantId || authorization.accountId !== scope.accountId
        || authorization.claimId !== scope.claimId) throw conflict();
      const scopeWithCheckpoint = { ...scope, checkpointId: authorization.checkpointId };
      const key = authorizationKey(scopeWithCheckpoint);
      const signature = createHash('sha256').update(JSON.stringify(authorization)).digest('hex');

      // Store the exact Funded command before entering the debit transaction.
      // A retry can only reuse the original authorization for this checkpoint.
      try {
        await authorizationModel.create({ _id: key, digest: signature, authorization });
      } catch (error) {
        if (error?.code !== 11000) throw error;
        const prior = await authorizationModel.findById(key).lean();
        if (prior?.digest !== signature) throw conflict();
      }
      return settlement.settle(scopeWithCheckpoint);
    },
  });
}

module.exports = { createInstantSettlementTransport };
