'use strict';

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const pinoHttp = require('pino-http');

const { env } = require('./config/env');
const { logger } = require('./infrastructure/logger/logger');
const { createHealthRouter } = require('./modules/health/health.routes');
const { createMarketRouter } = require('./modules/market-data/market.routes');
const { createPublicMarketRouter } = require('./modules/market-data/public-market.routes');
const { createInstrumentRouter } = require('./modules/instruments/instrument.routes');
const { createInstrumentIdentityService } = require('./modules/instruments/instrument-identity.service');
const { createTradingRouter } = require('./modules/trading/trading.routes');
const { createAccountControlRouter } = require('./modules/trading/account-control.routes');
const { createAccountLedgerRouter } = require('./modules/accounts/account-ledger.routes');
const { createAuthRouter } = require('./modules/auth/auth.routes');
const { approvedBrowserOrigin, rejectUntrustedAuthOrigin } = require('./modules/auth/browser-origin-policy');
const { createIdentityRouter } = require('./modules/identity/identity.routes');
const { createAccountGrantRouter } = require('./modules/identity/account-grant.routes');
const { AccountGrantManagementService } = require('./modules/identity/account-grant-management.service');
const { IdentityService } = require('./modules/identity/identity.service');
const { PersonalDemoService } = require('./modules/identity/personal-demo.service');
const { verifyProviderEmail } = require('./modules/identity/personal-email-verifier');
const { SupabaseTokenVerifier } = require('./modules/identity/supabase-token-verifier');
const { createInternalAuthRouter } = require('./modules/auth/internal-auth.routes');
const { createOperationsRouter } = require('./modules/operations/operations.routes');
const { TraderProfileService } = require('./modules/profile/trader-profile.service');
const { createTraderProfileRouter } = require('./modules/profile/trader-profile.routes');
const { createAlertRouter } = require('./modules/alerts/alert.routes');
const { notFoundHandler, errorHandler } = require('./shared/http/error-middleware');

function createApp({ marketRuntime, tradingRuntime, authRuntime, restrictedPilotBootstrap = null }) {
  const app = express();
  const { authService } = authRuntime;
  const personalDemoService = env.identity.personalDemoEnabled
    ? new PersonalDemoService({ accountControlService: tradingRuntime.accountControlService })
    : null;
  if (personalDemoService) {
    authService.personalDemoEnabled = true;
    authService.personalNamespaceValidator = tenantId => personalDemoService.isPersonalNamespace(tenantId);
  }
  const supabaseIdentityService = env.identity.bootstrapEnabled
    ? new IdentityService({ verifier: new SupabaseTokenVerifier({ projectRef: env.identity.supabaseProjectRef }) })
    : null;
  const identityService = createInstrumentIdentityService({
    apiKey: env.twelveData.apiKey,
    apiBase: env.twelveData.apiBase,
    timeoutMs: env.twelveData.httpTimeoutMs,
    logger,
  });

  if (env.trustProxy) app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(pinoHttp({
    logger,
    genReqId(req, res) {
      const incoming = req.headers['x-request-id'];
      const id = typeof incoming === 'string' && incoming.length <= 128 ? incoming : crypto.randomUUID();
      res.setHeader('x-request-id', id);
      return id;
    },
  }));

  app.use(helmet());
  app.use(cors({
    origin(origin, callback) {
      if (!origin || approvedBrowserOrigin(origin, env.corsOrigins, env.isProduction)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
  }));
  // Explicit trusted startup composition is required in addition to the
  // environment switches. No environment flag alone can mount a live pilot.
  const fundedPilot = restrictedPilotBootstrap?.fundedStaff === true;
  const pilotEnabled = () => restrictedPilotBootstrap !== null &&
    (fundedPilot ? process.env.ACG_AI_FUNDED_LIVE_ENABLED === 'true' : process.env.ACG_AI_READ_GATEWAY_ENABLED === 'true') &&
    process.env.ACG_AI_LIVE_PROVIDER_ENABLED === 'true' &&
    process.env.ACG_AI_RESTRICTED_PILOT_ENABLED === 'true';
  // AI has a separate, smaller uncompressed JSON boundary before the shared parser.
  if (process.env.ACG_AI_READ_GATEWAY_ENABLED === 'true') {
    const { aiJsonBoundary } = require('./modules/ai/ai-http-security');
    app.use(['/v1/ai/read','/v1/internal/ai'], aiJsonBoundary());
  }
  if (pilotEnabled()) {
    const { aiJsonBoundary } = require('./modules/ai/ai-http-security');
    app.use('/v1/ai/pilot', aiJsonBoundary({maxStringLength:restrictedPilotBootstrap?.workspaceChat===true?4096:512}));
  }
  app.use(express.json({ limit: '512kb' }));

  app.use('/health', createHealthRouter({ marketRuntime, tradingRuntime }));
  // Realtime valuation uses WebSocket. Keep a generous REST safety ceiling so
  // normal authenticated trading is not exhausted by users sharing a NAT IP.
  app.use('/v1', rateLimit({ windowMs: 15 * 60 * 1000, limit: 5000, standardHeaders: true, legacyHeaders: false }));

  app.get('/v1', (_req, res) => {
    res.json({ service: 'acg-trader-backend', apiVersion: 'v1', status: 'multi_tenant_execution_platform', market: marketRuntime.health(), trading: tradingRuntime.health() });
  });

  app.use(['/v1/auth/login', '/v1/auth/federated/exchange', '/v1/auth/personal/demo'], rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false }));
  app.use('/v1/auth', (req, res, next) =>
    rejectUntrustedAuthOrigin(req, res, next, env.corsOrigins, env.isProduction));
  app.use('/v1/auth', createAuthRouter(authService, {
    identityService: supabaseIdentityService,
    personalDemoService,
    verifyPersonalEmail: token => verifyProviderEmail(token, {
      identityService: supabaseIdentityService,
      projectRef: env.identity.supabaseProjectRef,
      publishableKey: env.identity.supabasePublicApiKey,
    }),
  }));
  if (env.identity.bootstrapEnabled) {
    app.use('/v1/identity/bootstrap', rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false }));
    app.use('/v1/identity', (req, res, next) =>
      rejectUntrustedAuthOrigin(req, res, next, env.corsOrigins, env.isProduction));
    app.use('/v1/identity', createIdentityRouter(supabaseIdentityService));
  }
  app.use('/v1/profile', createTraderProfileRouter({ authService, profileService: new TraderProfileService() }));
  // Stage 1B–E: disabled by default. Only first-party personal demo sessions;
  // no model credentials, external MCP, background agents or trading writes.
  if (process.env.ACG_AI_READ_GATEWAY_ENABLED === 'true') {
    const { createAiReadGateway } = require('./modules/ai/ai-read-gateway');
    const { createAiReadStore } = require('./modules/ai/ai-read-store');
    const { createAiReadRouter } = require('./modules/ai/ai-read.routes');
    const { createAiGovernanceStore } = require('./modules/ai/ai-governance-store');
    const { createAiGovernance } = require('./modules/ai/ai-governance');
    const { createAiGovernanceRouter } = require('./modules/ai/ai-governance.routes');
    const { createAiQuota } = require('./modules/ai/ai-quota');
    const { createAiQuotaStore } = require('./modules/ai/ai-quota-store');
    const quota = createAiQuota({ store: createAiQuotaStore() });
    const governanceStore = createAiGovernanceStore();
    const governance = createAiGovernance({ store: governanceStore, logger });
    const gateway = createAiReadGateway({
      store: createAiReadStore(),
      enabled: () => process.env.ACG_AI_READ_GATEWAY_ENABLED === 'true',
    });
    app.use('/v1/ai/read', (req, res, next) =>
      rejectUntrustedAuthOrigin(req, res, next, env.corsOrigins, env.isProduction));
    app.use('/v1/ai/read', createAiReadRouter({ authService, gateway, governance, quota }));
    app.use('/v1/internal/ai', createAiGovernanceRouter({ authService, store: governanceStore }));
    if (pilotEnabled() && !fundedPilot) {
      const { createRestrictedPilotRuntime } = require('./modules/ai/providers/restricted-pilot-runtime');
      const { createRestrictedPilotRouter } = require('./modules/ai/providers/restricted-pilot.routes');
      const runtime = createRestrictedPilotRuntime({
        ...restrictedPilotBootstrap, env: process.env, authService, gateway, governanceStore, marketRuntime,
      });
      app.use('/v1/ai/pilot', (req, res, next) =>
        rejectUntrustedAuthOrigin(req, res, next, env.corsOrigins, env.isProduction));
      app.use('/v1/ai/pilot', createRestrictedPilotRouter({ runtime, authService, quota, enabled: pilotEnabled }));
    }
  }
  if (pilotEnabled() && fundedPilot) {
    const { createRestrictedPilotRuntime } = require('./modules/ai/providers/restricted-pilot-runtime');
    const { createRestrictedPilotRouter } = require('./modules/ai/providers/restricted-pilot.routes');
    const { createAiQuota } = require('./modules/ai/ai-quota');
    const { createAiQuotaStore } = require('./modules/ai/ai-quota-store');
    const runtime = createRestrictedPilotRuntime({
      ...restrictedPilotBootstrap, env: process.env, authService, marketRuntime,
      readAiCalendarSnapshot: tradingRuntime.readAiCalendarSnapshot,
    });
    app.use('/v1/ai/pilot', (req, res, next) =>
      rejectUntrustedAuthOrigin(req, res, next, env.corsOrigins, env.isProduction));
    app.use('/v1/ai/pilot', createRestrictedPilotRouter({runtime,authService,
      quota:createAiQuota({store:createAiQuotaStore()}),enabled:pilotEnabled}));
  }
  if (process.env.ACG_AI_STAFF_PREVIEW_ENABLED === 'true') {
    const { createStaffPreviewRouter } = require('./modules/ai/providers/staff-preview.routes');
    app.use('/v1/ai/staff-preview', (req, res, next) =>
      rejectUntrustedAuthOrigin(req, res, next, env.corsOrigins, env.isProduction));
    app.use('/v1/ai/staff-preview', createStaffPreviewRouter({ authService, runtimeAvailable: () => fundedPilot && pilotEnabled() && restrictedPilotBootstrap.verifyRelease() === true, runtimeMode: () => restrictedPilotBootstrap?.workspaceChat===true?'WORKSPACE_CHAT':restrictedPilotBootstrap?.educationOnly===true?'EDUCATION_ONLY':'HISTORICAL_REFERENCE_ONLY' }));
  }
  if (process.env.ACG_ALERTS_ENABLED === 'true') app.use('/v1/alerts', createAlertRouter({authService,marketRuntime}));
  app.use('/v1/internal/auth', createInternalAuthRouter(authService));
  if (env.identity.tradingSessionsEnabled) {
    app.use('/v1/internal/identity', createAccountGrantRouter({
      authService, managementService: new AccountGrantManagementService(),
    }));
  }
  app.use('/v1/instruments', createInstrumentRouter({ identityService }));
  app.use('/v1/market', createMarketRouter(marketRuntime, authService));
  // Public display access is independently approved and disabled by default.
  app.use('/v1/public/market', rateLimit({windowMs:60_000,limit:120,standardHeaders:true,legacyHeaders:false}), createPublicMarketRouter(marketRuntime));
  app.use('/v1/internal/operations', createOperationsRouter(tradingRuntime, authService));
  app.use('/v1/internal/trading/accounts/:accountId/ledger', createAccountLedgerRouter(tradingRuntime, authService));
  app.use('/v1/internal/trading/accounts', createAccountControlRouter(tradingRuntime, authService));
  app.use('/v1/trading', createTradingRouter(tradingRuntime, authService));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
