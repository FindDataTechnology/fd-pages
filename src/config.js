// fd-pages configuration. Every required value is read from the environment;
// production fails fast when authentication or persistence is not configured.
function intEnv(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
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
    trustProxy: env.PAGES_TRUST_PROXY !== '0',
    version: '0.1.0',
  };
}
