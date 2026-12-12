'use strict';

const { z } = require('zod');
const { parsePartnerRoutes, buildTenantWebhookRoutes } = require('../modules/integration/tenant-webhook-routes');
require('dotenv').config();

const REQUIRED_TIMEFRAMES = Object.freeze(['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w']);
const SUPPORTED_TIMEFRAMES = new Set(REQUIRED_TIMEFRAMES);
const LEGACY_SUBMINUTE_TIMEFRAMES = new Set(['1s', '5s', '15s', '30s']);
const DURABLE_PERSIST_TIMEFRAMES = new Set(REQUIRED_TIMEFRAMES);
const booleanFromEnv = z.preprocess(value => {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return value;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}, z.boolean());
const positiveInt = defaultValue => z.coerce.number().int().positive().default(defaultValue);
const csv = value => String(value || '').split(',').map(item => item.trim()).filter(Boolean);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: booleanFromEnv.default(false),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  SHUTDOWN_TIMEOUT_MS: positiveInt(10000),
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  RAILWAY_MONGODB_URI: z.string().min(1).optional(),
  ACG_MONGO_RAILWAY_CUTOVER: booleanFromEnv.default(false),
  ACG_DB_MIGRATION_MAINTENANCE: booleanFromEnv.default(false),
  MONGODB_SERVER_SELECTION_TIMEOUT_MS: positiveInt(5000),
  INSTRUMENT_CATALOG_AUTO_SEED: booleanFromEnv.default(true),
  TRADING_API_ENABLED: booleanFromEnv.default(false),
  INSTANT_STAGED_PROVISIONING_ENABLED: booleanFromEnv.default(false),
  INSTANT_LOCAL_ACTIVATION_ENABLED: booleanFromEnv.default(false),
  INSTANT_STAGING_ACTIVATION_ENABLED: booleanFromEnv.default(false),
  INSTANT_LIVE_ENABLED: booleanFromEnv.default(false),
  INSTANT_CALENDAR_VALIDATED: booleanFromEnv.default(false),
  INSTANT_COMBINED_CALENDAR_ENABLED: booleanFromEnv.default(false),
  INSTANT_OFFICIAL_CALENDAR_PATH: z.string().trim().min(1).optional(),
  ACG_DEPLOYMENT_ENV: z.enum(['production', 'staging']).optional(),
  TRADING_PERMISSION_SHADOW_ENABLED: booleanFromEnv.default(true),
  NEWS_TRADING_ENFORCEMENT: booleanFromEnv.default(false),
  WEEKEND_HOLDING_ENFORCEMENT: booleanFromEnv.default(false),
  WEEKEND_WORKER_ENABLED: booleanFromEnv.default(true),
  NEWS_TRADING_ROLLOUT_PERCENT: z.coerce.number().int().min(0).max(100).default(0),
  WEEKEND_HOLDING_ROLLOUT_PERCENT: z.coerce.number().int().min(0).max(100).default(0),
  WEEKEND_PROCESSING_LEAD_MINUTES: z.coerce.number().int().min(5).max(120).default(10),
  FINANCE_CALENDAR_BASE_URL: z.string().url().default('https://www.financecalendar.com/wp-json/fc/v1'),
  FINANCE_CALENDAR_API_KEY: z.string().trim().optional(),
  NEWS_CALENDAR_PROVIDER: z.enum(['financecalendar', 'showmytrades']).default('financecalendar'),
  NEWS_FREE_CALENDAR_VALIDATED: booleanFromEnv.default(false),
  SHOWMYTRADES_CALENDAR_URL: z.string().url().default('https://showmytrades.com/api/public/calendar/v1'),
  BLS_RELEASE_CALENDAR_URL: z.string().url().default('https://www.bls.gov/schedule/news_release/bls.ics'),
  NEWS_CALENDAR_HTTP_TIMEOUT_MS: positiveInt(8000),
  NEWS_CALENDAR_CACHE_TTL_MS: positiveInt(60000),
  NEWS_CALENDAR_STALE_MAX_MS: positiveInt(900000),
  WEEKEND_HOLDING_SCAN_INTERVAL_MS: positiveInt(60000),
  RECONCILIATION_ENABLED: booleanFromEnv.default(true),
  RECONCILIATION_INTERVAL_MS: positiveInt(300000),
  SUPABASE_IDENTITY_BOOTSTRAP_ENABLED: booleanFromEnv.default(false),
  SUPABASE_TRADING_SESSIONS_ENABLED: booleanFromEnv.default(false),
  ACG_PERSONAL_DEMO_ENABLED: booleanFromEnv.default(false),
  SUPABASE_PUBLIC_API_KEY: z.string().trim().optional(),
  SUPABASE_PROJECT_REF: z.preprocess(value => value === '' ? undefined : value, z.string().regex(/^[a-z0-9]{20}$/).optional()),
  AUTH_SESSION_TTL_SECONDS: positiveInt(3600),
  AUTH_ACCESS_TOKEN_TTL_SECONDS: positiveInt(900),
  AUTH_ACCESS_TOKEN_GRACE_SECONDS: positiveInt(45),
  AUTH_REFRESH_SESSION_TTL_SECONDS: positiveInt(2592000),
  AUTH_IDLE_TIMEOUT_SECONDS: positiveInt(86400),
  AUTH_FEDERATION_TICKET_TTL_SECONDS: positiveInt(60),
  AUTH_MAX_FAILED_LOGINS: positiveInt(5),
  AUTH_LOCKOUT_SECONDS: positiveInt(900),
  PLATFORM_EVENTS_ENABLED: booleanFromEnv.default(false),
  ACG_FUNDED_WEBHOOK_URL: z.string().url().optional(),
  ACG_FUNDED_WEBHOOK_SECRET: z.string().min(16).optional(),
  ACG_FUNDED_WEBHOOK_TENANT_ID: z.string().regex(/^[0-9a-f]{24}$/).optional(),
  PARTNER_WEBHOOK_ROUTES_JSON: z.string().optional(),
  PLATFORM_EVENT_POLL_INTERVAL_MS: positiveInt(1000),
  PLATFORM_EVENT_TIMEOUT_MS: positiveInt(5000),
  PLATFORM_EVENT_BATCH_SIZE: positiveInt(100),
  PLATFORM_EVENT_MAX_ATTEMPTS: positiveInt(12),
  PLATFORM_SNAPSHOT_COALESCE_MS: positiveInt(5000),
  MARKET_GATEWAY_ENABLED: booleanFromEnv.default(true),
  INDIA_MARKET_ENABLED: booleanFromEnv.default(false),
  MARKET_PROVIDER: z.enum(['twelve-data', 'multi', 'mt5']).default('twelve-data'),
  MARKET_UNIVERSE_MODE: z.enum(['catalog', 'explicit']).default('catalog'),
  MARKET_SYMBOLS: z.string().default('EURUSD,XAUUSD'),
  MARKET_MT5_SYMBOL_MAP: z.string().default(''),
  MARKET_MT5_BRIDGE_URL: z.string().url().optional(),
  MARKET_MT5_HISTORY_URL: z.string().url().optional(),
  MARKET_MT5_BRIDGE_TOKEN: z.string().regex(/^[!-~]{32,}$/).optional(),
  MARKET_MT5_POLL_MS: z.coerce.number().int().min(50).max(5000).default(100),
  MARKET_MT5_CURSOR_FILE: z.string().min(1).optional(),
  MARKET_CANDLE_TIMEFRAMES: z.string().default('1m,5m,15m,30m,1h,4h,1d,1w'),
  MARKET_PERSIST_TIMEFRAMES: z.string().default('1m,5m,15m,30m,1h,4h,1d,1w'),
  MARKET_DEFAULT_MAX_QUOTE_AGE_MS: positiveInt(5000),
  MARKET_STALE_CHECK_MS: positiveInt(1000),
  MARKET_CANDLE_FLUSH_INTERVAL_MS: positiveInt(250),
  MARKET_CLOSED_CANDLE_RECONCILIATION_ENABLED: booleanFromEnv.default(true),
  MARKET_CLOSED_CANDLE_REQUEST_INTERVAL_MS: z.coerce.number().int().min(1000).default(1000),
  MARKET_MAX_SYNTHETIC_GAP_BARS: z.coerce.number().int().min(0).max(1000).default(12),
  MARKET_CANDLE_LEGACY_CLEANUP_ENABLED: booleanFromEnv.default(false),
  MARKET_CANDLE_LEGACY_CLEANUP_BATCH_SIZE: positiveInt(500),
  MARKET_CANDLE_LEGACY_CLEANUP_DELAY_MS: positiveInt(100),
  MARKET_WS_PATH: z.string().min(1).default('/v1/ws'),
  MARKET_WS_PING_INTERVAL_MS: positiveInt(30000),
  MARKET_WS_MAX_BUFFER_BYTES: positiveInt(1048576),
  MARKET_WS_QUOTE_COALESCE_MS: positiveInt(250),
  MARKET_WS_VALUATION_COALESCE_MS: positiveInt(250),
  TWELVE_DATA_API_KEY: z.string().optional(),
  TWELVE_DATA_WS_URL: z.string().url().default('wss://ws.twelvedata.com/v1/quotes/price'),
  TWELVE_DATA_API_BASE: z.string().url().default('https://api.twelvedata.com'),
  TWELVE_DATA_HEARTBEAT_MS: positiveInt(10000),
  TWELVE_DATA_RECONNECT_MIN_MS: positiveInt(1000),
  TWELVE_DATA_RECONNECT_MAX_MS: positiveInt(30000),
  TWELVE_DATA_HTTP_TIMEOUT_MS: positiveInt(10000),
  TWELVE_DATA_SUBSCRIBE_BATCH_SIZE: positiveInt(100),
  ACCELPIX_API_KEY: z.string().optional(),
  ACCELPIX_HOST: z.string().min(1).default('apidata.accelpix.in'),
  ACCELPIX_HTTP_TIMEOUT_MS: positiveInt(10000),
  ACCELPIX_RECONNECT_MIN_MS: positiveInt(1000),
  ACCELPIX_RECONNECT_MAX_MS: positiveInt(30000),
  ACCELPIX_MAX_SYMBOLS: positiveInt(100),
});

const platformEventsExplicitlyConfigured = Object.prototype.hasOwnProperty.call(process.env, 'PLATFORM_EVENTS_ENABLED');

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const details = parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ');
  throw new Error(`Invalid environment configuration: ${details}`);
}
const raw = parsed.data;
const selectedMongoUri = raw.ACG_MONGO_RAILWAY_CUTOVER ? raw.RAILWAY_MONGODB_URI : raw.MONGODB_URI;

function isLoopbackMongo(uri) {
  try {
    const parsedUri = new URL(uri);
    return parsedUri.protocol === 'mongodb:' && ['127.0.0.1', '[::1]'].includes(parsedUri.hostname);
  } catch {
    return false;
  }
}
// Unvalidated free calendar remains non-authoritative. Permission-policy evaluation
// treats PENDING_VALIDATION as unavailable and blocks new exposure for opted-in
// accounts; do not crash production merely to activate information-only news.
if (raw.SUPABASE_TRADING_SESSIONS_ENABLED && !raw.SUPABASE_IDENTITY_BOOTSTRAP_ENABLED) {
  throw new Error('Supabase trading sessions require identity bootstrap');
}
if (raw.SUPABASE_IDENTITY_BOOTSTRAP_ENABLED && !raw.SUPABASE_PROJECT_REF) {
  throw new Error('SUPABASE_PROJECT_REF is required when identity bootstrap is enabled');
}
if (raw.ACG_PERSONAL_DEMO_ENABLED && (!raw.SUPABASE_TRADING_SESSIONS_ENABLED ||
    !raw.SUPABASE_PUBLIC_API_KEY?.startsWith('sb_publishable_'))) {
  throw new Error('ACG_PERSONAL_DEMO_ENABLED requires Supabase session flags and public publishable key');
}
const symbols = [...new Set(csv(raw.MARKET_SYMBOLS).map(value => value.replace('/', '').toUpperCase()))];
const useCatalogUniverse = raw.MARKET_UNIVERSE_MODE === 'catalog';
const mt5Symbols = new Map();
const mt5ProviderSymbols = new Set();
for (const mapping of csv(raw.MARKET_MT5_SYMBOL_MAP)) {
  const match = /^([A-Z0-9._-]+)=([A-Za-z0-9._#+-]{1,64})$/.exec(mapping);
  if (!match || mt5Symbols.has(match[1]) || mt5ProviderSymbols.has(match[2])) {
    throw new Error('MARKET_MT5_SYMBOL_MAP requires unique CANONICAL=brokerSymbol pairs');
  }
  mt5Symbols.set(match[1], match[2]);
  mt5ProviderSymbols.add(match[2]);
}
function safeMt5Url(value) {
  if (!value) return null;
  const url = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash) return null;
  return url.protocol === 'https:' || (url.protocol === 'http:' && loopback) ? url.href : null;
}
const mt5LiveUrl = safeMt5Url(raw.MARKET_MT5_BRIDGE_URL);
const mt5HistoryUrl = safeMt5Url(raw.MARKET_MT5_HISTORY_URL);
if (mt5Symbols.size > 512) throw new Error('MARKET_MT5_SYMBOL_MAP supports up to 512 symbols');
if (mt5Symbols.size && (!mt5LiveUrl || !mt5HistoryUrl || mt5LiveUrl === mt5HistoryUrl || !raw.MARKET_MT5_BRIDGE_TOKEN)) {
  throw new Error('MT5 requires separate live and history bridge URLs and a bridge token');
}
if (raw.MARKET_GATEWAY_ENABLED && raw.MARKET_PROVIDER === 'mt5' &&
    (!mt5Symbols.size || (!useCatalogUniverse && symbols.some(symbol => !mt5Symbols.has(symbol))))) {
  throw new Error('MT5-only mode requires all explicitly selected market symbols to be mapped');
}
const configuredCandleTimeframes = [...new Set(csv(raw.MARKET_CANDLE_TIMEFRAMES).map(value => value.toLowerCase()))]
  .filter(timeframe => !LEGACY_SUBMINUTE_TIMEFRAMES.has(timeframe));
const configuredPersistTimeframes = [...new Set(csv(raw.MARKET_PERSIST_TIMEFRAMES).map(value => value.toLowerCase()))]
  .filter(timeframe => !LEGACY_SUBMINUTE_TIMEFRAMES.has(timeframe));
for (const timeframe of [...configuredCandleTimeframes, ...configuredPersistTimeframes]) {
  if (!SUPPORTED_TIMEFRAMES.has(timeframe)) throw new Error(`Invalid market timeframe: ${timeframe}`);
}
// ACG Trader now exposes one canonical timeframe set. Unioning the required
// values also upgrades Railway deployments that still carry the legacy
// sub-minute environment strings, without requiring a coordinated env edit.
const candleTimeframes = [...new Set([...configuredCandleTimeframes, ...REQUIRED_TIMEFRAMES])];
// Recent intraday persistence is required for the chart's tick-volume fallback.
const VOLUME_FALLBACK_PERSIST_TIMEFRAMES = ['1m', '5m', '15m', '30m'];
const persistTimeframes = [...new Set([
  ...configuredPersistTimeframes.filter(timeframe => DURABLE_PERSIST_TIMEFRAMES.has(timeframe)),
  ...VOLUME_FALLBACK_PERSIST_TIMEFRAMES,
])];
if (raw.MARKET_GATEWAY_ENABLED && !useCatalogUniverse && !symbols.length) throw new Error('MARKET_SYMBOLS must include at least one symbol when MARKET_UNIVERSE_MODE=explicit');
if (
  raw.MARKET_GATEWAY_ENABLED
  && raw.MARKET_PROVIDER !== 'mt5'
  && (useCatalogUniverse || symbols.some(symbol => !mt5Symbols.has(symbol)))
  && (!raw.TWELVE_DATA_API_KEY || /^(your_|<)/i.test(raw.TWELVE_DATA_API_KEY))
) throw new Error('TWELVE_DATA_API_KEY is required when MARKET_GATEWAY_ENABLED=true');
if (
  raw.MARKET_GATEWAY_ENABLED
  && raw.MARKET_PROVIDER === 'multi'
  && raw.INDIA_MARKET_ENABLED
  && (!raw.ACCELPIX_API_KEY || /^(your_|<)/i.test(raw.ACCELPIX_API_KEY))
) throw new Error('ACCELPIX_API_KEY is required when MARKET_PROVIDER=multi');
if (!raw.MARKET_WS_PATH.startsWith('/')) throw new Error('MARKET_WS_PATH must start with /');
if (raw.INDIA_MARKET_ENABLED && raw.MARKET_PROVIDER !== 'multi') throw new Error('INDIA_MARKET_ENABLED requires MARKET_PROVIDER=multi');
if (raw.TWELVE_DATA_RECONNECT_MAX_MS < raw.TWELVE_DATA_RECONNECT_MIN_MS) throw new Error('TWELVE_DATA_RECONNECT_MAX_MS must be >= TWELVE_DATA_RECONNECT_MIN_MS');
if (raw.ACCELPIX_RECONNECT_MAX_MS < raw.ACCELPIX_RECONNECT_MIN_MS) throw new Error('ACCELPIX_RECONNECT_MAX_MS must be >= ACCELPIX_RECONNECT_MIN_MS');
const partnerRoutes = parsePartnerRoutes(raw.PARTNER_WEBHOOK_ROUTES_JSON);
const resolvedPlatformEventsEnabled = platformEventsExplicitlyConfigured
  ? raw.PLATFORM_EVENTS_ENABLED
  : Boolean(raw.ACG_FUNDED_WEBHOOK_URL && raw.ACG_FUNDED_WEBHOOK_SECRET) || partnerRoutes.length > 0;
if (resolvedPlatformEventsEnabled) {
  buildTenantWebhookRoutes({ enabled: true, legacyTenantId: raw.ACG_FUNDED_WEBHOOK_TENANT_ID,
    webhookUrl: raw.ACG_FUNDED_WEBHOOK_URL, webhookSecret: raw.ACG_FUNDED_WEBHOOK_SECRET, partnerRoutes });
}
if (/</.test(raw.MONGODB_URI)) throw new Error('MONGODB_URI still contains an example placeholder');
if (raw.ACG_MONGO_RAILWAY_CUTOVER && (!raw.RAILWAY_MONGODB_URI || /</.test(raw.RAILWAY_MONGODB_URI))) {
  throw new Error('RAILWAY_MONGODB_URI is required to enable ACG_MONGO_RAILWAY_CUTOVER');
}

if (raw.NODE_ENV === 'production') {
  if (raw.TRADING_API_ENABLED !== true) throw new Error('TRADING_API_ENABLED must be true in production');
  if (raw.MARKET_GATEWAY_ENABLED !== true) throw new Error('MARKET_GATEWAY_ENABLED must be true in production');
  if (resolvedPlatformEventsEnabled !== true) throw new Error('PLATFORM_EVENTS_ENABLED must resolve true in production');
}

const env = Object.freeze({
  nodeEnv: raw.NODE_ENV,
  isProduction: raw.NODE_ENV === 'production',
  port: raw.PORT,
  logLevel: raw.LOG_LEVEL,
  trustProxy: raw.TRUST_PROXY,
  corsOrigins: csv(raw.CORS_ORIGINS),
  shutdownTimeoutMs: raw.SHUTDOWN_TIMEOUT_MS,
  mongoUri: selectedMongoUri,
  mongoTarget: raw.ACG_MONGO_RAILWAY_CUTOVER ? 'railway' : 'atlas',
  dbMigrationMaintenance: raw.ACG_DB_MIGRATION_MAINTENANCE,
  mongoServerSelectionTimeoutMs: raw.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
  instrumentCatalogAutoSeed: raw.INSTRUMENT_CATALOG_AUTO_SEED,
  tradingApiEnabled: raw.TRADING_API_ENABLED,
  instantStagedProvisioningEnabled: raw.INSTANT_STAGED_PROVISIONING_ENABLED,
  instantLocalActivationEnabled: raw.INSTANT_LOCAL_ACTIVATION_ENABLED && raw.NODE_ENV !== 'production',
  instantCalendarValidated: raw.INSTANT_CALENDAR_VALIDATED,
  instantCombinedCalendarEnabled: raw.INSTANT_COMBINED_CALENDAR_ENABLED,
  instantOfficialCalendarPath: raw.INSTANT_OFFICIAL_CALENDAR_PATH || null,
  instantStagingActivationEnabled: raw.INSTANT_STAGING_ACTIVATION_ENABLED && raw.ACG_DEPLOYMENT_ENV === 'staging',
  instantLiveEnabled: raw.INSTANT_LIVE_ENABLED && raw.ACG_DEPLOYMENT_ENV === 'production'
    && isLoopbackMongo(selectedMongoUri),
  tradingPermissions: Object.freeze({
    shadowEnabled: raw.TRADING_PERMISSION_SHADOW_ENABLED,
    newsEnforcementEnabled: raw.NEWS_TRADING_ENFORCEMENT,
    weekendEnforcementEnabled: raw.WEEKEND_HOLDING_ENFORCEMENT,
    weekendWorkerEnabled: raw.WEEKEND_WORKER_ENABLED,
    newsRolloutPercent: raw.NEWS_TRADING_ROLLOUT_PERCENT,
    weekendRolloutPercent: raw.WEEKEND_HOLDING_ROLLOUT_PERCENT,
    weekendProcessingLeadMinutes: raw.WEEKEND_PROCESSING_LEAD_MINUTES,
    financeCalendarBaseUrl: raw.FINANCE_CALENDAR_BASE_URL.replace(/\/+$/, ''),
    financeCalendarApiKey: raw.FINANCE_CALENDAR_API_KEY || null,
    calendarProvider: raw.NEWS_CALENDAR_PROVIDER,
    freeCalendarValidated: raw.NEWS_FREE_CALENDAR_VALIDATED,
    showMyTradesCalendarUrl: raw.SHOWMYTRADES_CALENDAR_URL,
    blsReleaseCalendarUrl: raw.BLS_RELEASE_CALENDAR_URL,
    newsCalendarHttpTimeoutMs: raw.NEWS_CALENDAR_HTTP_TIMEOUT_MS,
    newsCalendarCacheTtlMs: raw.NEWS_CALENDAR_CACHE_TTL_MS,
    newsCalendarStaleMaxMs: raw.NEWS_CALENDAR_STALE_MAX_MS,
    weekendScanIntervalMs: raw.WEEKEND_HOLDING_SCAN_INTERVAL_MS,
  }),
  reconciliation: Object.freeze({ enabled: raw.RECONCILIATION_ENABLED, intervalMs: raw.RECONCILIATION_INTERVAL_MS }),
  identity: Object.freeze({
    bootstrapEnabled: raw.SUPABASE_IDENTITY_BOOTSTRAP_ENABLED,
    tradingSessionsEnabled: raw.SUPABASE_TRADING_SESSIONS_ENABLED,
    supabaseProjectRef: raw.SUPABASE_PROJECT_REF || null,
    personalDemoEnabled: raw.ACG_PERSONAL_DEMO_ENABLED,
    supabasePublicApiKey: raw.SUPABASE_PUBLIC_API_KEY || null,
  }),
  auth: Object.freeze({
    sessionTtlSeconds: raw.AUTH_SESSION_TTL_SECONDS,
    accessTokenTtlSeconds: raw.AUTH_ACCESS_TOKEN_TTL_SECONDS,
    accessTokenGraceSeconds: raw.AUTH_ACCESS_TOKEN_GRACE_SECONDS,
    refreshSessionTtlSeconds: raw.AUTH_REFRESH_SESSION_TTL_SECONDS,
    idleTimeoutSeconds: raw.AUTH_IDLE_TIMEOUT_SECONDS,
    federationTicketTtlSeconds: raw.AUTH_FEDERATION_TICKET_TTL_SECONDS,
    maxFailedLogins: raw.AUTH_MAX_FAILED_LOGINS,
    lockoutSeconds: raw.AUTH_LOCKOUT_SECONDS,
  }),
  platformEvents: Object.freeze({
    enabled: resolvedPlatformEventsEnabled,
    webhookUrl: raw.ACG_FUNDED_WEBHOOK_URL || null,
    webhookSecret: raw.ACG_FUNDED_WEBHOOK_SECRET || null,
    legacyTenantId: raw.ACG_FUNDED_WEBHOOK_TENANT_ID || null,
    partnerRoutes,
    pollIntervalMs: raw.PLATFORM_EVENT_POLL_INTERVAL_MS,
    timeoutMs: raw.PLATFORM_EVENT_TIMEOUT_MS,
    batchSize: raw.PLATFORM_EVENT_BATCH_SIZE,
    maxAttempts: raw.PLATFORM_EVENT_MAX_ATTEMPTS,
    snapshotCoalesceMs: raw.PLATFORM_SNAPSHOT_COALESCE_MS,
  }),
  market: Object.freeze({
    enabled: raw.MARKET_GATEWAY_ENABLED,
    indiaEnabled: raw.INDIA_MARKET_ENABLED,
    provider: raw.MARKET_PROVIDER,
    closedCandleReconciliationEnabled: raw.MARKET_CLOSED_CANDLE_RECONCILIATION_ENABLED,
    closedCandleRequestIntervalMs: raw.MARKET_CLOSED_CANDLE_REQUEST_INTERVAL_MS,
    universeMode: raw.MARKET_UNIVERSE_MODE,
    useCatalogUniverse,
    symbols,
    candleTimeframes,
    persistTimeframes,
    defaultMaxQuoteAgeMs: raw.MARKET_DEFAULT_MAX_QUOTE_AGE_MS,
    staleCheckMs: raw.MARKET_STALE_CHECK_MS,
    candleFlushIntervalMs: raw.MARKET_CANDLE_FLUSH_INTERVAL_MS,
    maxSyntheticGapBars: raw.MARKET_MAX_SYNTHETIC_GAP_BARS,
    legacyCleanup: Object.freeze({
      enabled: raw.MARKET_CANDLE_LEGACY_CLEANUP_ENABLED,
      batchSize: raw.MARKET_CANDLE_LEGACY_CLEANUP_BATCH_SIZE,
      delayMs: raw.MARKET_CANDLE_LEGACY_CLEANUP_DELAY_MS,
    }),
    wsPath: raw.MARKET_WS_PATH,
    wsPingIntervalMs: raw.MARKET_WS_PING_INTERVAL_MS,
    wsMaxBufferBytes: raw.MARKET_WS_MAX_BUFFER_BYTES,
    wsQuoteCoalesceMs: raw.MARKET_WS_QUOTE_COALESCE_MS,
    wsValuationCoalesceMs: raw.MARKET_WS_VALUATION_COALESCE_MS,
  }),
  twelveData: Object.freeze({
    apiKey: raw.TWELVE_DATA_API_KEY || null,
    wsUrl: raw.TWELVE_DATA_WS_URL,
    apiBase: raw.TWELVE_DATA_API_BASE,
    heartbeatMs: raw.TWELVE_DATA_HEARTBEAT_MS,
    reconnectMinMs: raw.TWELVE_DATA_RECONNECT_MIN_MS,
    reconnectMaxMs: raw.TWELVE_DATA_RECONNECT_MAX_MS,
    httpTimeoutMs: raw.TWELVE_DATA_HTTP_TIMEOUT_MS,
    subscribeBatchSize: raw.TWELVE_DATA_SUBSCRIBE_BATCH_SIZE,
  }),
  mt5: Object.freeze({
    symbolMap: mt5Symbols,
    url: mt5LiveUrl,
    historyUrl: mt5HistoryUrl,
    token: raw.MARKET_MT5_BRIDGE_TOKEN || null,
    pollMs: raw.MARKET_MT5_POLL_MS,
    cursorFile: raw.MARKET_MT5_CURSOR_FILE || null,
  }),
  accelpix: Object.freeze({
    apiKey: raw.ACCELPIX_API_KEY || null,
    host: raw.ACCELPIX_HOST,
    httpTimeoutMs: raw.ACCELPIX_HTTP_TIMEOUT_MS,
    reconnectMinMs: raw.ACCELPIX_RECONNECT_MIN_MS,
    reconnectMaxMs: raw.ACCELPIX_RECONNECT_MAX_MS,
    maxSymbols: raw.ACCELPIX_MAX_SYMBOLS,
  }),
});

module.exports = { env, SUPPORTED_TIMEFRAMES, REQUIRED_TIMEFRAMES };
