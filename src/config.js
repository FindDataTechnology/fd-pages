// fd-pages configuration. Every required value is read from the environment;
// production fails fast when authentication or persistence is not configured.
function intEnv(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// Same as intEnv, but explicitly allows 0 (used to disable periodic GC or
// drop retention grace periods to zero).
function nonNegativeIntEnv(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function loadConfig(env = process.env) {
  const missing = ['DATABASE_URL', 'PAGES_API_TOKEN'].filter(
    (key) => !env[key] || !String(env[key]).trim(),
  );
  if (missing.length > 0) {
    throw new Error(`missing required environment: ${missing.join(', ')}`);
  }
  return {
    port: intEnv(env.PORT, 8080),
    dataDir: env.PAGES_DATA_DIR || '/data',
    databaseUrl: env.DATABASE_URL,
    apiToken: String(env.PAGES_API_TOKEN).trim(),
    publicBaseUrl: (env.PAGES_PUBLIC_BASE_URL || 'https://pages.finddatatech.cloud').replace(/\/+$/, ''),
    maxSiteBytes: intEnv(env.PAGES_MAX_SITE_BYTES, 100 * 1024 * 1024),
    maxFiles: intEnv(env.PAGES_MAX_FILES, 2000),
    maxFileBytes: intEnv(env.PAGES_MAX_FILE_BYTES, 25 * 1024 * 1024),
    defaultTtlHours: intEnv(env.PAGES_DEFAULT_TTL_HOURS, 72),
    maxTtlHours: intEnv(env.PAGES_MAX_TTL_HOURS, 720),
    reportLimitPerWindow: intEnv(env.PAGES_REPORT_LIMIT, 20),
    reportWindowMs: intEnv(env.PAGES_REPORT_WINDOW_MS, 10 * 60 * 1000),
    // Quota and upload throttling. Defaults fit inside the 5 GiB PVC while
    // leaving headroom for the 5 GiB volume itself and tmp uploads.
    maxSites: intEnv(env.PAGES_MAX_SITES, 500),
    maxTotalBytes: intEnv(env.PAGES_MAX_TOTAL_BYTES, 4 * 1024 * 1024 * 1024),
    uploadLimitPerWindow: intEnv(env.PAGES_UPLOAD_LIMIT, 30),
    uploadWindowMs: intEnv(env.PAGES_UPLOAD_WINDOW_MS, 10 * 60 * 1000),
    // Background garbage collection: expired/revoked share rows are removed
    // after the retention grace, then sites that have no shares left are
    // removed after the orphan retention grace.
    gcIntervalMs: nonNegativeIntEnv(env.PAGES_GC_INTERVAL_MS, 60 * 60 * 1000),
    gcShareRetentionHours: nonNegativeIntEnv(env.PAGES_SHARE_RETENTION_HOURS, 24),
    gcOrphanSiteRetentionHours: nonNegativeIntEnv(env.PAGES_ORPHAN_SITE_RETENTION_HOURS, 24),
    gcExpiredSiteRetentionHours: nonNegativeIntEnv(env.PAGES_EXPIRED_SITE_RETENTION_HOURS, 24),
    gcTmpRetentionHours: nonNegativeIntEnv(env.PAGES_TMP_RETENTION_HOURS, 24),
    // Detailed traffic analytics (paths, referrers, visitor hashes) are
    // aggregated per share/day and pruned by GC after this many days.
    analyticsRetentionDays: nonNegativeIntEnv(env.PAGES_ANALYTICS_RETENTION_DAYS, 90),
    // Site releases: keep at most this many versions per site, pruning the
    // oldest non-current version dirs/rows after a successful update.
    maxSiteVersions: intEnv(env.PAGES_MAX_SITE_VERSIONS, 10),
    // Protected shares: brute-force throttle for the unlock form.
    unlockLimitPerWindow: intEnv(env.PAGES_UNLOCK_LIMIT, 30),
    unlockWindowMs: intEnv(env.PAGES_UNLOCK_WINDOW_MS, 10 * 60 * 1000),
    // Optional webhook (e.g. Mattermost incoming webhook). When set, report
    // creation and takedown send a structured JSON payload with a text field.
    alertWebhookUrl: String(env.PAGES_ALERT_WEBHOOK_URL || '').trim(),
    // Scoped administrative API tokens (in addition to the root PAGES_API_TOKEN).
    maxApiTokens: intEnv(env.PAGES_MAX_API_TOKENS, 50),
    // Scoped API tokens may be created with an optional TTL up to this cap.
    apiTokenMaxTtlHours: intEnv(env.PAGES_API_TOKEN_MAX_TTL_HOURS, 8760),
    // Event webhooks: admin-configured HTTP subscriptions for site/share/report
    // lifecycle events, delivered asynchronously with HMAC signing and retries.
    maxWebhooks: intEnv(env.PAGES_MAX_WEBHOOKS, 20),
    webhookTimeoutMs: intEnv(env.PAGES_WEBHOOK_TIMEOUT_MS, 5000),
    webhookMaxAttempts: intEnv(env.PAGES_WEBHOOK_MAX_ATTEMPTS, 5),
    webhookRetryBaseMs: intEnv(env.PAGES_WEBHOOK_RETRY_BASE_MS, 2000),
    webhookIntervalMs: nonNegativeIntEnv(env.PAGES_WEBHOOK_INTERVAL_MS, 15000),
    webhookDeliveryRetentionDays: nonNegativeIntEnv(env.PAGES_WEBHOOK_DELIVERY_RETENTION_DAYS, 30),
    // Scheduled site version activation worker (0 disables the periodic worker).
    scheduleIntervalMs: nonNegativeIntEnv(env.PAGES_SCHEDULE_INTERVAL_MS, 5000),
    trustProxy: env.PAGES_TRUST_PROXY !== '0',
    maxAllowedCidrs: intEnv(env.PAGES_MAX_ALLOWED_CIDRS, 20),
    // v0.16: custom domains, SEO, content safety scan, large/encoded uploads, git deploys.
    maxDomainsPerSite: intEnv(env.PAGES_MAX_DOMAINS_PER_SITE, 10),
    customDomainCnameTarget: String(env.PAGES_CUSTOM_DOMAIN_CNAME_TARGET || 'pages.finddatatech.cloud').trim(),
    customDomainEdgeIps: String(env.PAGES_CUSTOM_DOMAIN_EDGE_IPS || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    // v0.18: shared service token for the custom-domain edge authorization
    // endpoint (`GET /v1/edge/ask`). Empty means the endpoint fails closed.
    edgeAskToken: String(env.PAGES_EDGE_ASK_TOKEN || '').trim(),
    domainCheckTimeoutMs: intEnv(env.PAGES_DOMAIN_CHECK_TIMEOUT_MS, 5000),
    reservedDomainSuffixes: String(env.PAGES_RESERVED_DOMAIN_SUFFIXES || 'finddatatech.cloud')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
    scanMode: ['off', 'warn', 'block'].includes(String(env.PAGES_SCAN_MODE || 'block').toLowerCase())
      ? String(env.PAGES_SCAN_MODE || 'block').toLowerCase()
      : 'block',
    scanMaxFiles: intEnv(env.PAGES_SCAN_MAX_FILES, 500),
    scanMaxFileBytes: intEnv(env.PAGES_SCAN_MAX_FILE_BYTES, 1024 * 1024),
    base64UploadMaxBytes: intEnv(env.PAGES_BASE64_UPLOAD_MAX_BYTES, 25 * 1024 * 1024),
    // v0.17: full-site backup/restore package size limit (all retained versions).
    maxBackupBytes: intEnv(env.PAGES_MAX_BACKUP_BYTES, 512 * 1024 * 1024),
    gitFetchTimeoutMs: intEnv(env.PAGES_GIT_FETCH_TIMEOUT_MS, 30000),
    version: '0.18.0',
  };
}
