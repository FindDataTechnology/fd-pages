import pg from 'pg';

const { Pool } = pg;

const DDL = `
CREATE TABLE IF NOT EXISTS pages_sites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  spa BOOLEAN NOT NULL DEFAULT false,
  current_version INTEGER NOT NULL DEFAULT 0,
  max_versions INTEGER,
  scheduled_version INTEGER,
  scheduled_activate_at TIMESTAMPTZ,
  owner TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ,
  redirects JSONB NOT NULL DEFAULT '[]'::jsonb,
  headers JSONB NOT NULL DEFAULT '[]'::jsonb,
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  suspended_at TIMESTAMPTZ,
  suspend_reason TEXT NOT NULL DEFAULT '',
  allow_index BOOLEAN NOT NULL DEFAULT false,
  scan_status TEXT NOT NULL DEFAULT 'clean',
  scan_findings JSONB NOT NULL DEFAULT '[]'::jsonb,
  scan_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS owner TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS project_id TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS task_id TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS current_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS max_versions INTEGER;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS scheduled_version INTEGER;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS scheduled_activate_at TIMESTAMPTZ;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS redirects JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS headers JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS suspend_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS allow_index BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS scan_status TEXT NOT NULL DEFAULT 'clean';
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS scan_findings JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS scan_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS pages_sites_tags_idx ON pages_sites USING GIN (tags);
CREATE INDEX IF NOT EXISTS pages_sites_created_idx ON pages_sites (created_at DESC);
CREATE INDEX IF NOT EXISTS pages_sites_owner_idx ON pages_sites (owner);
CREATE INDEX IF NOT EXISTS pages_sites_project_idx ON pages_sites (project_id);
CREATE INDEX IF NOT EXISTS pages_sites_task_idx ON pages_sites (task_id);
CREATE INDEX IF NOT EXISTS pages_sites_expires_idx ON pages_sites (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS pages_sites_suspended_idx ON pages_sites (suspended_at) WHERE suspended_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS pages_site_versions (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES pages_sites(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes BIGINT NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  spa BOOLEAN,
  scan_status TEXT NOT NULL DEFAULT 'clean',
  scan_findings JSONB NOT NULL DEFAULT '[]'::jsonb,
  scan_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (site_id, version)
);
ALTER TABLE pages_site_versions ADD COLUMN IF NOT EXISTS spa BOOLEAN;
ALTER TABLE pages_site_versions ADD COLUMN IF NOT EXISTS scan_status TEXT NOT NULL DEFAULT 'clean';
ALTER TABLE pages_site_versions ADD COLUMN IF NOT EXISTS scan_findings JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE pages_site_versions ADD COLUMN IF NOT EXISTS scan_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS pages_site_versions_site_idx ON pages_site_versions (site_id, version DESC);

CREATE TABLE IF NOT EXISTS pages_shares (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES pages_sites(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  slug TEXT,
  label TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  access_code_hash TEXT NOT NULL DEFAULT '',
  max_views INTEGER,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  view_count BIGINT NOT NULL DEFAULT 0,
  last_viewed_at TIMESTAMPTZ,
  allowed_cidrs TEXT[] NOT NULL DEFAULT '{}'::text[],
  pinned_version INTEGER,
  starts_at TIMESTAMPTZ,
  banner_text TEXT NOT NULL DEFAULT '',
  allow_download BOOLEAN NOT NULL DEFAULT false,
  download_count BIGINT NOT NULL DEFAULT 0,
  max_downloads INTEGER
);
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS access_code_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS max_views INTEGER;
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS title TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS allowed_cidrs TEXT[] NOT NULL DEFAULT '{}'::text[];
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS pinned_version INTEGER;
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ;
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS banner_text TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS allow_download BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS download_count BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS max_downloads INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS pages_shares_slug_key ON pages_shares (slug) WHERE slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS pages_shares_site_idx ON pages_shares (site_id);
CREATE INDEX IF NOT EXISTS pages_shares_expires_idx ON pages_shares (expires_at);
CREATE INDEX IF NOT EXISTS pages_shares_starts_idx ON pages_shares (starts_at) WHERE starts_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS pages_shares_revoked_idx ON pages_shares (revoked_at);

CREATE TABLE IF NOT EXISTS pages_deploy_tokens (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES pages_sites(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pages_deploy_tokens_site_idx ON pages_deploy_tokens (site_id);

CREATE TABLE IF NOT EXISTS pages_site_domains (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES pages_sites(id) ON DELETE CASCADE,
  hostname TEXT NOT NULL UNIQUE,
  verification_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  verified_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  tls_status TEXT NOT NULL DEFAULT '',
  tls_checked_at TIMESTAMPTZ,
  tls_summary JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE pages_site_domains ADD COLUMN IF NOT EXISTS tls_status TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_site_domains ADD COLUMN IF NOT EXISTS tls_checked_at TIMESTAMPTZ;
ALTER TABLE pages_site_domains ADD COLUMN IF NOT EXISTS tls_summary JSONB;
ALTER TABLE pages_site_domains ADD COLUMN IF NOT EXISTS activation_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE pages_site_domains ADD COLUMN IF NOT EXISTS activation_blockers JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE pages_site_domains ADD COLUMN IF NOT EXISTS activation_updated_at TIMESTAMPTZ;
-- v0.18 in-place migration: derive activation state for rows written by v0.17
-- without touching hostname/verification/TLS data.
UPDATE pages_site_domains
SET activation_status = 'active',
    activation_blockers = '[]'::jsonb,
    activation_updated_at = COALESCE(tls_checked_at, now())
WHERE tls_status = 'active' AND activation_updated_at IS NULL;
UPDATE pages_site_domains
SET activation_status = 'blocked',
    activation_blockers = COALESCE(tls_summary->'blockers', '[]'::jsonb),
    activation_updated_at = COALESCE(tls_checked_at, now())
WHERE tls_status = 'edge_activation_required'
  AND activation_updated_at IS NULL
  AND tls_summary IS NOT NULL
  AND jsonb_array_length(COALESCE(tls_summary->'blockers', '[]'::jsonb)) > 0;
CREATE INDEX IF NOT EXISTS pages_site_domains_site_idx ON pages_site_domains (site_id);

CREATE TABLE IF NOT EXISTS pages_share_daily_views (
  share_id TEXT NOT NULL REFERENCES pages_shares(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  views BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, day)
);
CREATE INDEX IF NOT EXISTS pages_share_daily_views_day_idx ON pages_share_daily_views (day);

CREATE TABLE IF NOT EXISTS pages_share_daily_downloads (
  share_id TEXT NOT NULL REFERENCES pages_shares(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  downloads BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, day)
);
CREATE INDEX IF NOT EXISTS pages_share_daily_downloads_day_idx ON pages_share_daily_downloads (day);

CREATE TABLE IF NOT EXISTS pages_share_path_daily_views (
  share_id TEXT NOT NULL REFERENCES pages_shares(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  path TEXT NOT NULL,
  views BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, day, path)
);
CREATE INDEX IF NOT EXISTS pages_share_path_daily_views_day_idx ON pages_share_path_daily_views (day);

CREATE TABLE IF NOT EXISTS pages_share_referrer_daily_views (
  share_id TEXT NOT NULL REFERENCES pages_shares(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  referrer TEXT NOT NULL,
  views BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, day, referrer)
);
CREATE INDEX IF NOT EXISTS pages_share_referrer_daily_views_day_idx ON pages_share_referrer_daily_views (day);

CREATE TABLE IF NOT EXISTS pages_share_daily_visitors (
  share_id TEXT NOT NULL REFERENCES pages_shares(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  visitor_hash TEXT NOT NULL,
  PRIMARY KEY (share_id, day, visitor_hash)
);
CREATE INDEX IF NOT EXISTS pages_share_daily_visitors_day_idx ON pages_share_daily_visitors (day);
CREATE INDEX IF NOT EXISTS pages_share_daily_visitors_hash_idx ON pages_share_daily_visitors (visitor_hash);

CREATE TABLE IF NOT EXISTS pages_reports (
  id TEXT PRIMARY KEY,
  token TEXT,
  site_id TEXT,
  reason TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pages_reports_created_idx ON pages_reports (created_at DESC);

CREATE TABLE IF NOT EXISTS pages_audit_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  action TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS pages_audit_log_action_idx ON pages_audit_log (action, id DESC);

CREATE TABLE IF NOT EXISTS pages_webhooks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  events JSONB NOT NULL DEFAULT '["*"]'::jsonb,
  secret TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  site_ids TEXT[] NOT NULL DEFAULT '{}'::text[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE pages_webhooks ADD COLUMN IF NOT EXISTS site_ids TEXT[] NOT NULL DEFAULT '{}'::text[];

CREATE TABLE IF NOT EXISTS pages_webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES pages_webhooks(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_status_code INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  next_attempt_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pages_webhook_deliveries_webhook_idx ON pages_webhook_deliveries (webhook_id, created_at DESC);
CREATE INDEX IF NOT EXISTS pages_webhook_deliveries_due_idx ON pages_webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS pages_webhook_deliveries_created_idx ON pages_webhook_deliveries (created_at);

CREATE TABLE IF NOT EXISTS pages_api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL DEFAULT '',
  scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  owner TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
ALTER TABLE pages_api_tokens ADD COLUMN IF NOT EXISTS owner TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS pages_api_tokens_hash_idx ON pages_api_tokens (token_hash);
CREATE INDEX IF NOT EXISTS pages_api_tokens_created_idx ON pages_api_tokens (created_at DESC);

CREATE TABLE IF NOT EXISTS pages_owner_quotas (
  owner TEXT PRIMARY KEY,
  max_sites INTEGER,
  max_total_bytes BIGINT,
  max_shares INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

const SITE_COLS = `id, name, sha256, file_count AS "fileCount", total_bytes AS "totalBytes", status, spa,
  current_version AS "currentVersion", max_versions AS "maxVersions", scheduled_version AS "scheduledVersion", scheduled_activate_at AS "scheduledActivateAt", owner, project_id AS "projectId", task_id AS "taskId", source,
  expires_at AS "expiresAt", redirects, headers, tags, suspended_at AS "suspendedAt", suspend_reason AS "suspendReason", allow_index AS "allowIndex", scan_status AS "scanStatus", scan_findings AS "scanFindings", scan_at AS "scannedAt", created_at AS "createdAt"`;
const VERSION_COLS = `id, site_id AS "siteId", version, sha256, file_count AS "fileCount", total_bytes AS "totalBytes", note, spa, scan_status AS "scanStatus", scan_findings AS "scanFindings", scan_at AS "scannedAt", created_at AS "createdAt"`;
const SHARE_COLS = `id, site_id AS "siteId", token, slug, label, title, description, access_code_hash AS "accessCodeHash", max_views AS "maxViews", expires_at AS "expiresAt", revoked_at AS "revokedAt", created_at AS "createdAt", view_count AS "viewCount", last_viewed_at AS "lastViewedAt", allowed_cidrs AS "allowedCidrs", pinned_version AS "pinnedVersion", starts_at AS "startsAt", banner_text AS "bannerText", allow_download AS "allowDownload", download_count AS "downloadCount", max_downloads AS "maxDownloads"`;
const REPORT_COLS = `id, token, site_id AS "siteId", reason, detail, contact, status, created_at AS "createdAt", updated_at AS "updatedAt"`;
const DEPLOY_TOKEN_COLS = `id, site_id AS "siteId", token_hint AS "tokenHint", label, created_at AS "createdAt", expires_at AS "expiresAt", last_used_at AS "lastUsedAt", revoked_at AS "revokedAt"`;
const AUDIT_COLS = `id, at, action, subject_type AS "subjectType", subject_id AS "subjectId", detail`;
const WEBHOOK_COLS = `id, url, description, events, secret, enabled, site_ids AS "siteIds", created_at AS "createdAt", updated_at AS "updatedAt"`;
const WEBHOOK_DELIVERY_COLS = `id, webhook_id AS "webhookId", event, payload, status, attempts, last_status_code AS "lastStatusCode", last_error AS "lastError", next_attempt_at AS "nextAttemptAt", created_at AS "createdAt", updated_at AS "updatedAt", delivered_at AS "deliveredAt"`;
const API_TOKEN_COLS = `id, name, owner, token_hint AS "tokenHint", scopes, created_at AS "createdAt", expires_at AS "expiresAt", last_used_at AS "lastUsedAt", revoked_at AS "revokedAt"`;
const DOMAIN_COLS = `id, site_id AS "siteId", hostname, verification_token AS "verificationToken", status, verified_at AS "verifiedAt", last_checked_at AS "lastCheckedAt", tls_status AS "tlsStatus", tls_checked_at AS "tlsCheckedAt", tls_summary AS "tlsSummary", activation_status AS "activationStatus", activation_blockers AS "activationBlockers", activation_updated_at AS "activationUpdatedAt", created_at AS "createdAt"`;
const OWNER_QUOTA_COLS = `owner, max_sites AS "maxSites", max_total_bytes AS "maxTotalBytes", max_shares AS "maxShares", updated_at AS "updatedAt"`;

const USAGE_BYTES_SQL = `(
  COALESCE((SELECT SUM(v.total_bytes) FROM pages_site_versions v
            JOIN pages_sites s ON s.id = v.site_id WHERE s.status = 'active'), 0)
  + COALESCE((SELECT SUM(s2.total_bytes) FROM pages_sites s2
              WHERE s2.status = 'active' AND s2.current_version = 0), 0)
)`;

function mapShareWriteError(err) {
  if (err && err.code === '23505' && /slug/i.test(`${err.constraint || ''} ${err.detail || ''}`)) {
    const out = new Error('slug is already used by another share');
    out.code = 'slug_taken';
    return out;
  }
  if (err && err.code === '23505' && /token/i.test(`${err.constraint || ''} ${err.detail || ''}`)) {
    const out = new Error('token is already used by another share');
    out.code = 'token_taken';
    return out;
  }
  return err;
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

export class PgStore {
  constructor(databaseUrl) {
    this.pool = new Pool({ connectionString: databaseUrl, max: 5 });
    this.pool.on('error', (err) => {
      console.error(JSON.stringify({ level: 'error', msg: 'pg pool error', error: err.message }));
    });
  }

  async init() {
    await this.pool.query(DDL);
  }

  async close() {
    await this.pool.end();
  }

  async health() {
    await this.pool.query('SELECT 1');
    return true;
  }

  // --- sites -------------------------------------------------------------
  async createSite(site) {
    const { rows } = await this.pool.query(
      `INSERT INTO pages_sites (id, name, sha256, file_count, total_bytes, status, spa, current_version, max_versions, owner, project_id, task_id, source, expires_at, redirects, headers, tags, allow_index, scan_status, scan_findings, scan_at)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20) RETURNING ${SITE_COLS}`,
      [
        site.id,
        site.name,
        site.sha256,
        site.fileCount,
        site.totalBytes,
        Boolean(site.spa),
        Number(site.currentVersion || 0),
        site.maxVersions === undefined || site.maxVersions === null ? null : Number(site.maxVersions),
        site.owner || '',
        site.projectId || '',
        site.taskId || '',
        site.source || '',
        site.expiresAt || null,
        JSON.stringify(Array.isArray(site.redirects) ? site.redirects : []),
        JSON.stringify(Array.isArray(site.headers) ? site.headers : []),
        JSON.stringify(Array.isArray(site.tags) ? site.tags : []),
        Boolean(site.allowIndex),
        site.scanStatus || 'clean',
        JSON.stringify(Array.isArray(site.scanFindings) ? site.scanFindings : []),
        site.scannedAt || null,
      ],
    );
    return rows[0];
  }

  async getSite(id) {
    const { rows } = await this.pool.query(
      `SELECT ${SITE_COLS} FROM pages_sites WHERE id = $1 AND status = 'active'`,
      [id],
    );
    return rows[0] || null;
  }

  async listSites(filters = {}) {
    const where = ["status = 'active'"];
    const params = [];
    for (const [key, col] of [
      ['owner', 'owner'],
      ['projectId', 'project_id'],
      ['taskId', 'task_id'],
      ['source', 'source'],
    ]) {
      if (filters[key]) {
        params.push(String(filters[key]));
        where.push(`${col} = $${params.length}`);
      }
    }
    if (filters.tag) {
        params.push(JSON.stringify([String(filters.tag)]));
        where.push(`tags @> $${params.length}::jsonb`);
      }
      if (filters.q && String(filters.q).trim()) {
        params.push(`%${escapeLike(String(filters.q).trim())}%`);
        const p = `$${params.length}`;
        where.push(
          `(name ILIKE ${p} ESCAPE '\\' OR id ILIKE ${p} ESCAPE '\\' OR owner ILIKE ${p} ESCAPE '\\'
            OR project_id ILIKE ${p} ESCAPE '\\' OR task_id ILIKE ${p} ESCAPE '\\' OR source ILIKE ${p} ESCAPE '\\'
            OR tags::text ILIKE ${p} ESCAPE '\\')`,
        );
      }
    if (filters.suspended === true) where.push('suspended_at IS NOT NULL');
    else if (filters.suspended === false) where.push('suspended_at IS NULL');
    const { rows } = await this.pool.query(
      `SELECT ${SITE_COLS} FROM pages_sites WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC, id DESC`,
      params,
    );
    return rows;
  }

  async updateSite(id, patch = {}) {
    const cols = {
      name: 'name',
      spa: 'spa',
      owner: 'owner',
      projectId: 'project_id',
      taskId: 'task_id',
      source: 'source',
      maxVersions: 'max_versions',
      scheduledVersion: 'scheduled_version',
      scheduledActivateAt: 'scheduled_activate_at',
      expiresAt: 'expires_at',
      redirects: 'redirects',
      headers: 'headers',
      tags: 'tags',
      suspendedAt: 'suspended_at',
      suspendReason: 'suspend_reason',
      allowIndex: 'allow_index',
      scanStatus: 'scan_status',
      scanFindings: 'scan_findings',
      scannedAt: 'scan_at',
    };
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries(cols)) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        const value = ['redirects', 'headers', 'tags', 'scanFindings'].includes(key)
          ? JSON.stringify(Array.isArray(patch[key]) ? patch[key] : [])
          : patch[key];
        params.push(value);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) return this.getSite(id);
    params.push(id);
    const { rows } = await this.pool.query(
      `UPDATE pages_sites SET ${sets.join(', ')}
       WHERE id = $${params.length} AND status = 'active' RETURNING ${SITE_COLS}`,
      params,
    );
    return rows[0] || null;
  }

  async setSiteCurrentVersion(id, { version, sha256, fileCount, totalBytes }) {
    const { rows } = await this.pool.query(
      `UPDATE pages_sites
       SET current_version = $2, sha256 = $3, file_count = $4, total_bytes = $5
       WHERE id = $1 AND status = 'active' RETURNING ${SITE_COLS}`,
      [id, Number(version), sha256, fileCount, totalBytes],
    );
    return rows[0] || null;
  }

  async scheduleVersionActivation(siteId, { version, activateAt }) {
    const { rows } = await this.pool.query(
      `UPDATE pages_sites
       SET scheduled_version = $2, scheduled_activate_at = $3
       WHERE id = $1 AND status = 'active' RETURNING ${SITE_COLS}`,
      [siteId, Number(version), activateAt || null],
    );
    return rows[0] || null;
  }

  async cancelScheduledActivation(siteId) {
    const { rows } = await this.pool.query(
      `UPDATE pages_sites
       SET scheduled_version = NULL, scheduled_activate_at = NULL
       WHERE id = $1 AND status = 'active' RETURNING ${SITE_COLS}`,
      [siteId],
    );
    return rows[0] || null;
  }

  async listDueScheduledActivations(now = new Date(), limit = 50) {
    const { rows } = await this.pool.query(
      `SELECT id, scheduled_version AS "scheduledVersion", scheduled_activate_at AS "scheduledActivateAt"
       FROM pages_sites
       WHERE status = 'active' AND scheduled_version IS NOT NULL
         AND scheduled_activate_at IS NOT NULL AND scheduled_activate_at <= $1
       ORDER BY scheduled_activate_at ASC, id ASC
       LIMIT $2`,
      [now, limit],
    );
    return rows;
  }

  async applyScheduledActivation(siteId, { version, activateAt, sha256, fileCount, totalBytes, spa }) {
    const { rows } = await this.pool.query(
      `UPDATE pages_sites
       SET current_version = $2, sha256 = $3, file_count = $4, total_bytes = $5,
           spa = COALESCE($6::boolean, spa),
           scheduled_version = NULL, scheduled_activate_at = NULL
       WHERE id = $1 AND status = 'active' AND scheduled_version = $2
         AND scheduled_activate_at = $7::timestamptz
       RETURNING ${SITE_COLS}`,
      [siteId, Number(version), sha256, fileCount, totalBytes, spa === null || spa === undefined ? null : Boolean(spa), activateAt],
    );
    return rows[0] || null;
  }

  async getUsage() {
    const { rows } = await this.pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM pages_sites WHERE status = 'active') AS sites,
         (${USAGE_BYTES_SQL})::text AS bytes`,
    );
    return { sites: Number(rows[0].sites || 0), bytes: Number(rows[0].bytes || 0) };
  }

  async getStats() {
    const { rows } = await this.pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM pages_sites WHERE status = 'active') AS sites,
         (${USAGE_BYTES_SQL})::text AS bytes,
         (SELECT COUNT(*)::int FROM pages_site_versions) AS versions,
         (SELECT COUNT(*)::int FROM pages_shares) AS shares,
         (SELECT COUNT(*)::int FROM pages_shares
           WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS "activeShares",
         (SELECT COUNT(*)::int FROM pages_reports) AS reports,
         (SELECT COUNT(*)::int FROM pages_reports WHERE status = 'open') AS "openReports",
         (SELECT COALESCE(SUM(views), 0)::int FROM pages_share_daily_views WHERE day = CURRENT_DATE) AS "viewsToday",
         (SELECT COALESCE(SUM(download_count), 0)::int FROM pages_shares) AS downloads,
         (SELECT COUNT(*)::int FROM pages_site_domains WHERE status = 'active' AND tls_status = 'active') AS "activeDomains",
         (SELECT COUNT(*)::int FROM pages_sites WHERE status = 'active' AND scheduled_version IS NOT NULL) AS "scheduledPending",
         (SELECT COUNT(*)::int FROM pages_sites WHERE status = 'active' AND scheduled_version IS NOT NULL
           AND scheduled_activate_at IS NOT NULL AND scheduled_activate_at <= now()) AS "scheduledOverdue",
         (SELECT COALESCE(EXTRACT(EPOCH FROM (now() - MIN(scheduled_activate_at)))::bigint, 0) FROM pages_sites
           WHERE status = 'active' AND scheduled_version IS NOT NULL
             AND scheduled_activate_at IS NOT NULL AND scheduled_activate_at <= now()) AS "scheduledOldestOverdueSeconds",
         (SELECT COUNT(*)::int FROM pages_webhook_deliveries WHERE status = 'pending') AS "webhookPending",
         (SELECT COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at)))::bigint, 0) FROM pages_webhook_deliveries
           WHERE status = 'pending') AS "webhookOldestPendingSeconds",
         (SELECT COUNT(*)::int FROM pages_webhook_deliveries
           WHERE status = 'failed' AND created_at >= now() - interval '24 hours') AS "webhookFailedRecent"`,
    );
    const r = rows[0];
    return {
      sites: Number(r.sites || 0),
      bytes: Number(r.bytes || 0),
      versions: Number(r.versions || 0),
      shares: Number(r.shares || 0),
      activeShares: Number(r.activeShares || 0),
      reports: Number(r.reports || 0),
      openReports: Number(r.openReports || 0),
      viewsToday: Number(r.viewsToday || 0),
      downloads: Number(r.downloads || 0),
      activeDomains: Number(r.activeDomains || 0),
      scheduledPending: Number(r.scheduledPending || 0),
      scheduledOverdue: Number(r.scheduledOverdue || 0),
      scheduledOldestOverdueSeconds: Number(r.scheduledOldestOverdueSeconds || 0),
      webhookPending: Number(r.webhookPending || 0),
      webhookOldestPendingSeconds: Number(r.webhookOldestPendingSeconds || 0),
      webhookFailedRecent: Number(r.webhookFailedRecent || 0),
    };
  }

  async deleteSite(id) {
    const { rows } = await this.pool.query(
      `DELETE FROM pages_sites WHERE id = $1 RETURNING id`,
      [id],
    );
    return rows[0] || null;
  }

  async listExpiredSites(expiredBefore) {
    const { rows } = await this.pool.query(
      `SELECT ${SITE_COLS} FROM pages_sites
       WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at < $1
       ORDER BY expires_at ASC LIMIT 200`,
      [expiredBefore],
    );
    return rows;
  }

  async listOrphanSites(createdBefore) {
    const { rows } = await this.pool.query(
      `SELECT ${SITE_COLS} FROM pages_sites s
       WHERE s.status = 'active' AND s.created_at < $1
         AND NOT EXISTS (SELECT 1 FROM pages_shares sh WHERE sh.site_id = s.id)
       ORDER BY s.created_at ASC LIMIT 200`,
      [createdBefore],
    );
    return rows;
  }

  // --- site versions -----------------------------------------------------
  async createSiteVersion(v) {
    const spa = v.spa === undefined || v.spa === null ? null : Boolean(v.spa);
    const { rows } = await this.pool.query(
      `INSERT INTO pages_site_versions (id, site_id, version, sha256, file_count, total_bytes, note, spa, scan_status, scan_findings, scan_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11) RETURNING ${VERSION_COLS}`,
      [v.id, v.siteId, Number(v.version), v.sha256, v.fileCount, v.totalBytes, v.note || '', spa, v.scanStatus || 'clean', JSON.stringify(Array.isArray(v.scanFindings) ? v.scanFindings : []), v.scannedAt || null],
    );
    return rows[0];
  }

  async getSiteVersion(siteId, version) {
    const { rows } = await this.pool.query(
      `SELECT ${VERSION_COLS} FROM pages_site_versions WHERE site_id = $1 AND version = $2`,
      [siteId, Number(version)],
    );
    return rows[0] || null;
  }

  async listSiteVersions(siteId) {
    const { rows } = await this.pool.query(
      `SELECT ${VERSION_COLS} FROM pages_site_versions WHERE site_id = $1 ORDER BY version DESC`,
      [siteId],
    );
    return rows;
  }

  async deleteSiteVersion(siteId, version) {
    const { rows } = await this.pool.query(
      `DELETE FROM pages_site_versions WHERE site_id = $1 AND version = $2 RETURNING id, site_id AS "siteId", version`,
      [siteId, Number(version)],
    );
    return rows[0] || null;
  }

  // --- site custom domains ------------------------------------------------
  async createSiteDomain(row) {
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO pages_site_domains (id, site_id, hostname, verification_token, status)
         VALUES ($1, $2, $3, $4, 'pending') RETURNING ${DOMAIN_COLS}`,
        [row.id, row.siteId, row.hostname, row.verificationToken],
      );
      return rows[0];
    } catch (err) {
      if (err && err.code === '23505') {
        const out = new Error('hostname is already bound to another site');
        out.code = 'domain_taken';
        throw out;
      }
      throw err;
    }
  }

  async listSiteDomains(siteId) {
    const { rows } = await this.pool.query(
      `SELECT ${DOMAIN_COLS} FROM pages_site_domains WHERE site_id = $1 ORDER BY created_at ASC, id ASC`,
      [siteId],
    );
    return rows;
  }

  async listAllSiteDomains() {
    const { rows } = await this.pool.query(
      `SELECT ${DOMAIN_COLS} FROM pages_site_domains ORDER BY created_at DESC, id DESC`,
    );
    return rows;
  }

  async getSiteDomain(siteId, domainId) {
    const { rows } = await this.pool.query(
      `SELECT ${DOMAIN_COLS} FROM pages_site_domains WHERE site_id = $1 AND id = $2`,
      [siteId, domainId],
    );
    return rows[0] || null;
  }

  async getSiteDomainById(domainId) {
    const { rows } = await this.pool.query(
      `SELECT ${DOMAIN_COLS} FROM pages_site_domains WHERE id = $1`,
      [domainId],
    );
    return rows[0] || null;
  }

  async getSiteDomainByHostname(hostname) {
    const { rows } = await this.pool.query(
      `SELECT ${DOMAIN_COLS} FROM pages_site_domains WHERE hostname = $1`,
      [hostname],
    );
    return rows[0] || null;
  }

  async getActiveSiteDomainByHostname(hostname) {
    const { rows } = await this.pool.query(
      `SELECT ${DOMAIN_COLS} FROM pages_site_domains WHERE hostname = $1 AND status = 'active' AND verified_at IS NOT NULL`,
      [hostname],
    );
    return rows[0] || null;
  }

  async markSiteDomainVerified(siteId, domainId) {
    const { rows } = await this.pool.query(
      `UPDATE pages_site_domains
       SET status = 'active', verified_at = COALESCE(verified_at, now()), last_checked_at = now()
       WHERE site_id = $1 AND id = $2 RETURNING ${DOMAIN_COLS}`,
      [siteId, domainId],
    );
    return rows[0] || null;
  }

  async touchSiteDomainCheck(siteId, domainId) {
    const { rows } = await this.pool.query(
      `UPDATE pages_site_domains SET last_checked_at = now()
       WHERE site_id = $1 AND id = $2 RETURNING ${DOMAIN_COLS}`,
      [siteId, domainId],
    );
    return rows[0] || null;
  }

  async recordSiteDomainCheck(siteId, domainId, { tlsStatus, checkedAt, summary, activationStatus, blockers } = {}) {
    const when = checkedAt ? new Date(checkedAt) : new Date();
    const nextActivationStatus = activationStatus
      || (tlsStatus === 'active'
        ? 'active'
        : (Array.isArray(summary?.blockers) && summary.blockers.length > 0 ? 'blocked' : 'pending'));
    const nextBlockers = Array.isArray(blockers)
      ? blockers
      : (nextActivationStatus === 'active'
        ? []
        : (Array.isArray(summary?.blockers) ? summary.blockers : []));
    const { rows } = await this.pool.query(
      `WITH prev AS (
         SELECT id, tls_status AS "previousTlsStatus", activation_status AS "previousActivationStatus"
         FROM pages_site_domains
         WHERE site_id = $1 AND id = $2
         FOR UPDATE
       )
       UPDATE pages_site_domains d
       SET tls_status = $3,
           tls_checked_at = $4,
           tls_summary = $5::jsonb,
           last_checked_at = $4,
           activation_status = $6,
           activation_blockers = $7::jsonb,
           activation_updated_at = $4
       FROM prev
       WHERE d.id = prev.id
       RETURNING d.id, d.site_id AS "siteId", d.hostname, d.verification_token AS "verificationToken",
         d.status, d.verified_at AS "verifiedAt", d.last_checked_at AS "lastCheckedAt",
         d.tls_status AS "tlsStatus", d.tls_checked_at AS "tlsCheckedAt", d.tls_summary AS "tlsSummary",
         d.activation_status AS "activationStatus", d.activation_blockers AS "activationBlockers",
         d.activation_updated_at AS "activationUpdatedAt", d.created_at AS "createdAt",
         prev."previousTlsStatus" AS "previousTlsStatus",
         prev."previousActivationStatus" AS "previousActivationStatus"`,
      [
        siteId,
        domainId,
        tlsStatus,
        when,
        JSON.stringify(summary ?? null),
        nextActivationStatus,
        JSON.stringify(nextBlockers),
      ],
    );
    const row = rows[0];
    if (!row) return null;
    const previousTlsStatus = row.previousTlsStatus || '';
    const previousActivationStatus = row.previousActivationStatus || '';
    delete row.previousTlsStatus;
    delete row.previousActivationStatus;
    return { domain: row, previousTlsStatus, previousActivationStatus };
  }

  async recordSiteDomainActivation(siteId, domainId, { activationStatus, blockers, tlsStatus, checkedAt, summary } = {}) {
    return this.recordSiteDomainCheck(siteId, domainId, {
      tlsStatus,
      checkedAt,
      summary,
      activationStatus,
      blockers,
    });
  }

  async beginSiteDomainActivation(siteId, domainId, { updatedAt } = {}) {
    const when = updatedAt ? new Date(updatedAt) : new Date();
    const { rows } = await this.pool.query(
      `UPDATE pages_site_domains
       SET activation_status = 'provisioning',
           activation_blockers = '[]'::jsonb,
           activation_updated_at = $3
       WHERE site_id = $1 AND id = $2
       RETURNING ${DOMAIN_COLS}`,
      [siteId, domainId, when],
    );
    return rows[0] || null;
  }

  async deleteSiteDomain(siteId, domainId) {
    const { rows } = await this.pool.query(
      `DELETE FROM pages_site_domains WHERE site_id = $1 AND id = $2 RETURNING ${DOMAIN_COLS}`,
      [siteId, domainId],
    );
    return rows[0] || null;
  }

  // --- shares ------------------------------------------------------------
  async createShare(share) {
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO pages_shares (id, site_id, token, slug, label, title, description, access_code_hash, max_views, expires_at, allowed_cidrs, pinned_version, starts_at, banner_text, allow_download, max_downloads)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING ${SHARE_COLS}`,
        [
          share.id,
          share.siteId,
          share.token,
          share.slug || null,
          share.label || '',
          share.title || '',
          share.description || '',
          share.accessCodeHash || '',
          share.maxViews === undefined || share.maxViews === null ? null : Number(share.maxViews),
          share.expiresAt || null,
          Array.isArray(share.allowedCidrs) ? share.allowedCidrs : [],
          share.pinnedVersion === undefined || share.pinnedVersion === null ? null : Number(share.pinnedVersion),
          share.startsAt || null,
          share.bannerText || '',
          Boolean(share.allowDownload),
          share.maxDownloads === undefined || share.maxDownloads === null ? null : Number(share.maxDownloads),
        ],
      );
      return rows[0];
    } catch (err) {
      throw mapShareWriteError(err);
    }
  }

  async getShareByToken(token) {
    const { rows } = await this.pool.query(
      `SELECT ${SHARE_COLS} FROM pages_shares WHERE token = $1`,
      [token],
    );
    return rows[0] || null;
  }

  async getShareBySlug(slug) {
    const { rows } = await this.pool.query(
      `SELECT ${SHARE_COLS} FROM pages_shares WHERE slug = $1`,
      [slug],
    );
    return rows[0] || null;
  }

  async getShareById(shareId) {
    const { rows } = await this.pool.query(
      `SELECT ${SHARE_COLS} FROM pages_shares WHERE id = $1`,
      [shareId],
    );
    return rows[0] || null;
  }

  async getShare(siteId, shareId) {
    const { rows } = await this.pool.query(
      `SELECT ${SHARE_COLS} FROM pages_shares WHERE site_id = $1 AND id = $2`,
      [siteId, shareId],
    );
    return rows[0] || null;
  }

  async listShares(siteId) {
    const { rows } = await this.pool.query(
      `SELECT ${SHARE_COLS} FROM pages_shares WHERE site_id = $1 ORDER BY created_at DESC`,
      [siteId],
    );
    return rows;
  }

  async updateShare(siteId, shareId, patch = {}) {
    const cols = {
      label: 'label',
      title: 'title',
      description: 'description',
      slug: 'slug',
      token: 'token',
      expiresAt: 'expires_at',
      accessCodeHash: 'access_code_hash',
      maxViews: 'max_views',
      allowedCidrs: 'allowed_cidrs',
      pinnedVersion: 'pinned_version',
      startsAt: 'starts_at',
      bannerText: 'banner_text',
      allowDownload: 'allow_download',
      maxDownloads: 'max_downloads',
    };
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries(cols)) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        params.push(patch[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) return this.getShare(siteId, shareId);
    params.push(shareId, siteId);
    try {
      const { rows } = await this.pool.query(
        `UPDATE pages_shares SET ${sets.join(', ')}
         WHERE id = $${params.length - 1} AND site_id = $${params.length} AND revoked_at IS NULL
         RETURNING ${SHARE_COLS}`,
        params,
      );
      return rows[0] || null;
    } catch (err) {
      throw mapShareWriteError(err);
    }
  }

  async revokeShare(siteId, shareId) {
    const { rows } = await this.pool.query(
      `UPDATE pages_shares SET revoked_at = now()
       WHERE id = $2 AND site_id = $1 AND revoked_at IS NULL
       RETURNING ${SHARE_COLS}`,
      [siteId, shareId],
    );
    return rows[0] || null;
  }

  async deleteOldShares(deletedBefore) {
    const { rows } = await this.pool.query(
      `DELETE FROM pages_shares
       WHERE (expires_at IS NOT NULL AND expires_at < $1)
          OR (revoked_at IS NOT NULL AND revoked_at < $1)
       RETURNING id, site_id AS "siteId"`,
      [deletedBefore],
    );
    return rows;
  }

  async recordView(shareId) {
    const updated = await this.pool.query(
      `UPDATE pages_shares
       SET view_count = view_count + 1, last_viewed_at = now()
       WHERE id = $1 AND (max_views IS NULL OR view_count < max_views)`,
      [shareId],
    );
    if (!updated.rowCount) return false;
    await this.pool.query(
      `INSERT INTO pages_share_daily_views (share_id, day, views)
       VALUES ($1, CURRENT_DATE, 1)
       ON CONFLICT (share_id, day) DO UPDATE
       SET views = pages_share_daily_views.views + 1`,
      [shareId],
    );
    return true;
  }

  async recordDownload(shareId, day = new Date().toISOString().slice(0, 10)) {
    const { rows } = await this.pool.query(
      `WITH updated AS (
         UPDATE pages_shares SET download_count = download_count + 1
         WHERE id = $1 AND (max_downloads IS NULL OR download_count < max_downloads)
         RETURNING id, download_count
       ),
       logged AS (
         INSERT INTO pages_share_daily_downloads (share_id, day, downloads)
         SELECT id, $2::date, 1 FROM updated
         ON CONFLICT (share_id, day) DO UPDATE
         SET downloads = pages_share_daily_downloads.downloads + 1
         RETURNING share_id
       )
       SELECT download_count AS "downloadCount" FROM updated`,
      [shareId, day],
    );
    if (rows[0]) return Number(rows[0].downloadCount || 0);
    const exists = await this.pool.query('SELECT 1 FROM pages_shares WHERE id = $1', [shareId]);
    return exists.rowCount ? false : null;
  }

  async getDailyDownloads(sinceDay, siteId = null, shareId = null) {
    const { rows } = await this.pool.query(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, SUM(d.downloads)::text AS downloads
       FROM pages_share_daily_downloads d
       JOIN pages_shares sh ON sh.id = d.share_id
       WHERE d.day >= $1::date
         AND ($2::text IS NULL OR sh.site_id = $2)
         AND ($3::text IS NULL OR sh.id = $3)
       GROUP BY d.day ORDER BY d.day ASC`,
      [sinceDay, siteId || null, shareId || null],
    );
    return rows.map((r) => ({ day: r.day, downloads: Number(r.downloads || 0) }));
  }

  async getDailyViews(sinceDay, siteId = null, shareId = null) {
    const { rows } = await this.pool.query(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, SUM(d.views)::text AS views
       FROM pages_share_daily_views d
       JOIN pages_shares sh ON sh.id = d.share_id
       WHERE d.day >= $1::date
         AND ($2::text IS NULL OR sh.site_id = $2)
         AND ($3::text IS NULL OR sh.id = $3)
       GROUP BY d.day ORDER BY d.day ASC`,
      [sinceDay, siteId || null, shareId || null],
    );
    return rows.map((r) => ({ day: r.day, views: Number(r.views || 0) }));
  }

  async recordTraffic({ shareId, path: pagePath, referrer, visitorHash }) {
    const day = new Date().toISOString().slice(0, 10);
    const queries = [
      this.pool.query(
        `INSERT INTO pages_share_path_daily_views (share_id, day, path, views)
         VALUES ($1, $2::date, $3, 1)
         ON CONFLICT (share_id, day, path) DO UPDATE
         SET views = pages_share_path_daily_views.views + 1`,
        [shareId, day, pagePath || '/'],
      ),
      this.pool.query(
        `INSERT INTO pages_share_referrer_daily_views (share_id, day, referrer, views)
         VALUES ($1, $2::date, $3, 1)
         ON CONFLICT (share_id, day, referrer) DO UPDATE
         SET views = pages_share_referrer_daily_views.views + 1`,
        [shareId, day, referrer || 'direct'],
      ),
    ];
    if (visitorHash) {
      queries.push(this.pool.query(
        `INSERT INTO pages_share_daily_visitors (share_id, day, visitor_hash)
         VALUES ($1, $2::date, $3)
         ON CONFLICT DO NOTHING`,
        [shareId, day, visitorHash],
      ));
    }
    await Promise.all(queries);
  }

  async getUniqueVisitors(sinceDay, { siteId = null, shareId = null } = {}) {
    const { rows } = await this.pool.query(
      `SELECT COUNT(DISTINCT v.visitor_hash)::int AS visitors
       FROM pages_share_daily_visitors v
       JOIN pages_shares sh ON sh.id = v.share_id
       WHERE v.day >= $1::date
         AND ($2::text IS NULL OR sh.site_id = $2)
         AND ($3::text IS NULL OR sh.id = $3)`,
      [sinceDay, siteId || null, shareId || null],
    );
    return Number(rows[0]?.visitors || 0);
  }

  async getDailyVisitors(sinceDay, { siteId = null, shareId = null } = {}) {
    const { rows } = await this.pool.query(
      `SELECT to_char(v.day, 'YYYY-MM-DD') AS day,
              COUNT(DISTINCT v.visitor_hash)::int AS visitors
       FROM pages_share_daily_visitors v
       JOIN pages_shares sh ON sh.id = v.share_id
       WHERE v.day >= $1::date
         AND ($2::text IS NULL OR sh.site_id = $2)
         AND ($3::text IS NULL OR sh.id = $3)
       GROUP BY v.day ORDER BY v.day ASC`,
      [sinceDay, siteId || null, shareId || null],
    );
    return rows.map((r) => ({ day: r.day, visitors: Number(r.visitors || 0) }));
  }

  async getAnalyticsPaths(sinceDay, { siteId = null, shareId = null, limit = 20 } = {}) {
    const { rows } = await this.pool.query(
      `SELECT p.path, SUM(p.views)::text AS views
       FROM pages_share_path_daily_views p
       JOIN pages_shares sh ON sh.id = p.share_id
       WHERE p.day >= $1::date
         AND ($2::text IS NULL OR sh.site_id = $2)
         AND ($3::text IS NULL OR sh.id = $3)
       GROUP BY p.path
       ORDER BY SUM(p.views) DESC, p.path ASC
       LIMIT $4`,
      [sinceDay, siteId || null, shareId || null, limit],
    );
    return rows.map((r) => ({ path: r.path, views: Number(r.views || 0) }));
  }

  async getAnalyticsReferrers(sinceDay, { siteId = null, shareId = null, limit = 20 } = {}) {
    const { rows } = await this.pool.query(
      `SELECT r.referrer, SUM(r.views)::text AS views
       FROM pages_share_referrer_daily_views r
       JOIN pages_shares sh ON sh.id = r.share_id
       WHERE r.day >= $1::date
         AND ($2::text IS NULL OR sh.site_id = $2)
         AND ($3::text IS NULL OR sh.id = $3)
       GROUP BY r.referrer
       ORDER BY SUM(r.views) DESC, r.referrer ASC
       LIMIT $4`,
      [sinceDay, siteId || null, shareId || null, limit],
    );
    return rows.map((r) => ({ referrer: r.referrer, views: Number(r.views || 0) }));
  }

  async deleteAnalyticsBefore(day) {
    const paths = await this.pool.query('DELETE FROM pages_share_path_daily_views WHERE day < $1::date', [day]);
    const referrers = await this.pool.query('DELETE FROM pages_share_referrer_daily_views WHERE day < $1::date', [day]);
    const visitors = await this.pool.query('DELETE FROM pages_share_daily_visitors WHERE day < $1::date', [day]);
    const downloads = await this.pool.query('DELETE FROM pages_share_daily_downloads WHERE day < $1::date', [day]);
    return {
      paths: Number(paths.rowCount || 0),
      referrers: Number(referrers.rowCount || 0),
      visitors: Number(visitors.rowCount || 0),
      downloads: Number(downloads.rowCount || 0),
    };
  }

  async getSiteDailyViews(sinceDay, limit = 20) {
    const { rows } = await this.pool.query(
      `SELECT s.id AS "siteId", s.name, s.owner,
              s.project_id AS "projectId", s.task_id AS "taskId", s.source,
              SUM(d.views)::int AS views,
              COUNT(DISTINCT d.share_id)::int AS shares
       FROM pages_share_daily_views d
       JOIN pages_shares sh ON sh.id = d.share_id
       JOIN pages_sites s ON s.id = sh.site_id
       WHERE d.day >= $1::date
       GROUP BY s.id, s.name, s.owner, s.project_id, s.task_id, s.source
       ORDER BY views DESC, s.id ASC
       LIMIT $2`,
      [sinceDay, limit],
    );
    return rows.map((r) => ({ ...r, views: Number(r.views || 0), shares: Number(r.shares || 0) }));
  }

  async getShareDailyViews(sinceDay, { siteId = null, limit = 20 } = {}) {
    const { rows } = await this.pool.query(
      `SELECT sh.id AS "shareId", sh.site_id AS "siteId", sh.slug, sh.label,
              sh.view_count AS "viewCount", s.name AS "siteName",
              SUM(d.views)::int AS views
       FROM pages_share_daily_views d
       JOIN pages_shares sh ON sh.id = d.share_id
       JOIN pages_sites s ON s.id = sh.site_id
       WHERE d.day >= $1::date
         AND ($2::text IS NULL OR sh.site_id = $2)
       GROUP BY sh.id, sh.site_id, sh.slug, sh.label, sh.view_count, s.name
       ORDER BY views DESC, sh.id ASC
       LIMIT $3`,
      [sinceDay, siteId || null, limit],
    );
    return rows.map((r) => ({ ...r, viewCount: Number(r.viewCount || 0), views: Number(r.views || 0) }));
  }

  async listAllShares({
    status = null,
    siteId = null,
    owner = null,
    projectId = null,
    taskId = null,
    source = null,
    q = null,
    limit = 50,
    offset = 0,
  } = {}) {
    const where = [];
    const params = [];
    const add = (clause, value) => {
      params.push(value);
      where.push(clause.replace('?', `$${params.length}`));
    };
    if (status === 'active') where.push("sh.revoked_at IS NULL AND (sh.expires_at IS NULL OR sh.expires_at > now()) AND (sh.starts_at IS NULL OR sh.starts_at <= now())");
    if (status === 'scheduled') where.push('sh.revoked_at IS NULL AND (sh.expires_at IS NULL OR sh.expires_at > now()) AND sh.starts_at IS NOT NULL AND sh.starts_at > now()');
    if (status === 'expired') where.push('sh.revoked_at IS NULL AND sh.expires_at IS NOT NULL AND sh.expires_at <= now()');
    if (status === 'revoked') where.push('sh.revoked_at IS NOT NULL');
    if (siteId) add('sh.site_id = ?', siteId);
    if (owner) add('s.owner = ?', owner);
    if (projectId) add('s.project_id = ?', projectId);
    if (taskId) add('s.task_id = ?', taskId);
    if (source) add('s.source = ?', source);
    if (q && String(q).trim()) {
      params.push(`%${escapeLike(String(q).trim())}%`);
      const p = `$${params.length}`;
      where.push(`(sh.label ILIKE ${p} ESCAPE '\\' OR COALESCE(sh.slug, '') ILIKE ${p} ESCAPE '\\' OR sh.id ILIKE ${p} ESCAPE '\\' OR sh.token ILIKE ${p} ESCAPE '\\' OR s.name ILIKE ${p} ESCAPE '\\' OR s.owner ILIKE ${p} ESCAPE '\\' OR s.project_id ILIKE ${p} ESCAPE '\\' OR s.task_id ILIKE ${p} ESCAPE '\\' OR s.source ILIKE ${p} ESCAPE '\\')`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const countQ = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM pages_shares sh JOIN pages_sites s ON s.id = sh.site_id ${whereSql}`,
      params,
    );
    const limitPos = params.length + 1;
    const offsetPos = params.length + 2;
    const { rows } = await this.pool.query(
      `SELECT sh.id, sh.site_id AS "siteId", sh.token, sh.slug, sh.label, sh.title, sh.description,
              sh.access_code_hash AS "accessCodeHash", sh.max_views AS "maxViews",
              sh.expires_at AS "expiresAt", sh.revoked_at AS "revokedAt",
              sh.created_at AS "createdAt", sh.view_count AS "viewCount",
              sh.last_viewed_at AS "lastViewedAt",
              sh.allowed_cidrs AS "allowedCidrs", sh.pinned_version AS "pinnedVersion",
              sh.starts_at AS "startsAt", sh.banner_text AS "bannerText",
              sh.allow_download AS "allowDownload", sh.download_count AS "downloadCount", sh.max_downloads AS "maxDownloads",
              s.name AS "siteName", s.owner AS "siteOwner",
              s.project_id AS "siteProjectId", s.task_id AS "siteTaskId", s.source AS "siteSource"
       FROM pages_shares sh JOIN pages_sites s ON s.id = sh.site_id
       ${whereSql}
       ORDER BY sh.created_at DESC, sh.id DESC
       LIMIT $${limitPos} OFFSET $${offsetPos}`,
      [...params, limit, offset],
    );
    return { rows, total: Number(countQ.rows[0].total || 0) };
  }

  // --- deploy tokens -----------------------------------------------------
  async createDeployToken(token) {
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO pages_deploy_tokens (id, site_id, token_hash, token_hint, label, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${DEPLOY_TOKEN_COLS}`,
        [token.id, token.siteId, token.tokenHash, token.tokenHint || '', token.label || '', token.expiresAt || null],
      );
      return rows[0];
    } catch (err) {
      if (err && err.code === '23505') {
        const out = new Error('deploy token hash already exists');
        out.code = 'token_taken';
        throw out;
      }
      throw err;
    }
  }

  async listDeployTokens(siteId) {
    const { rows } = await this.pool.query(
      `SELECT ${DEPLOY_TOKEN_COLS} FROM pages_deploy_tokens WHERE site_id = $1 ORDER BY created_at DESC, id DESC`,
      [siteId],
    );
    return rows;
  }

  async getDeployTokenByHash(tokenHash) {
    const { rows } = await this.pool.query(
      `SELECT ${DEPLOY_TOKEN_COLS}, token_hash AS "tokenHash" FROM pages_deploy_tokens WHERE token_hash = $1`,
      [tokenHash],
    );
    return rows[0] || null;
  }

  async getDeployToken(siteId, tokenId) {
    const { rows } = await this.pool.query(
      `SELECT ${DEPLOY_TOKEN_COLS} FROM pages_deploy_tokens WHERE site_id = $1 AND id = $2`,
      [siteId, tokenId],
    );
    return rows[0] || null;
  }

  async revokeDeployToken(siteId, tokenId) {
    const { rows } = await this.pool.query(
      `UPDATE pages_deploy_tokens SET revoked_at = now()
       WHERE site_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING ${DEPLOY_TOKEN_COLS}`,
      [siteId, tokenId],
    );
    return rows[0] || null;
  }

  async touchDeployToken(tokenId) {
    const { rows } = await this.pool.query(
      `UPDATE pages_deploy_tokens SET last_used_at = now() WHERE id = $1 RETURNING ${DEPLOY_TOKEN_COLS}`,
      [tokenId],
    );
    return rows[0] || null;
  }

  async rotateDeployToken(siteId, tokenId, { tokenHash, tokenHint } = {}) {
    try {
      const { rows } = await this.pool.query(
        `UPDATE pages_deploy_tokens SET token_hash = $3, token_hint = $4
         WHERE site_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING ${DEPLOY_TOKEN_COLS}`,
        [siteId, tokenId, tokenHash, tokenHint || ''],
      );
      return rows[0] || null;
    } catch (err) {
      if (err && err.code === '23505') {
        const out = new Error('deploy token hash already exists');
        out.code = 'token_taken';
        throw out;
      }
      throw err;
    }
  }

  // --- reports -----------------------------------------------------------
  async createReport(report) {
    const { rows } = await this.pool.query(
      `INSERT INTO pages_reports (id, token, site_id, reason, detail, contact)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${REPORT_COLS}`,
      [report.id, report.token || null, report.siteId || null, report.reason, report.detail || '', report.contact || ''],
    );
    return rows[0];
  }

  async getReport(id) {
    const { rows } = await this.pool.query(
      `SELECT ${REPORT_COLS} FROM pages_reports WHERE id = $1`,
      [id],
    );
    return rows[0] || null;
  }

  async listReports(status = null) {
    const { rows } = await this.pool.query(
      `SELECT ${REPORT_COLS} FROM pages_reports
       WHERE ($1::text IS NULL OR status = $1)
       ORDER BY created_at DESC LIMIT 200`,
      [status],
    );
    return rows;
  }

  async updateReportStatus(id, status) {
    const { rows } = await this.pool.query(
      `UPDATE pages_reports SET status = $2, updated_at = now() WHERE id = $1 RETURNING ${REPORT_COLS}`,
      [id, status],
    );
    return rows[0] || null;
  }

  // --- audit -------------------------------------------------------------
  async audit(action, subjectType, subjectId, detail = {}) {
    await this.pool.query(
      `INSERT INTO pages_audit_log (action, subject_type, subject_id, detail) VALUES ($1, $2, $3, $4::jsonb)`,
      [action, subjectType, subjectId, JSON.stringify(detail)],
    );
  }

  async listAudit({ limit = 100, action = null, subjectId = null, from = null, to = null, offset = 0, maxLimit = 500 } = {}) {
    const cap = Math.max(1, Number(maxLimit) || 500);
    const max = Math.min(Math.max(Number(limit) || 100, 1), cap);
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const { rows } = await this.pool.query(
      `SELECT ${AUDIT_COLS} FROM pages_audit_log
       WHERE ($1::text IS NULL OR action = $1)
         AND ($2::text IS NULL OR subject_id = $2)
         AND ($4::timestamptz IS NULL OR at >= $4)
         AND ($5::timestamptz IS NULL OR at <= $5)
       ORDER BY id DESC LIMIT $3 OFFSET $6`,
      [action || null, subjectId || null, max, from || null, to || null, start],
    );
    return rows;
  }

  async countAudit({ action = null, subjectId = null, from = null, to = null } = {}) {
    const { rows } = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM pages_audit_log
       WHERE ($1::text IS NULL OR action = $1)
         AND ($2::text IS NULL OR subject_id = $2)
         AND ($3::timestamptz IS NULL OR at >= $3)
         AND ($4::timestamptz IS NULL OR at <= $4)`,
      [action || null, subjectId || null, from || null, to || null],
    );
    return Number(rows[0]?.total || 0);
  }

  // --- webhooks ----------------------------------------------------------
  async createWebhook(row) {
    const { rows } = await this.pool.query(
      `INSERT INTO pages_webhooks (id, url, description, events, secret, enabled, site_ids)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7) RETURNING ${WEBHOOK_COLS}`,
      [row.id, row.url, row.description || '', JSON.stringify(Array.isArray(row.events) ? row.events : ['*']), row.secret, row.enabled === undefined ? true : Boolean(row.enabled), Array.isArray(row.siteIds) ? row.siteIds : []],
    );
    return rows[0];
  }

  async getWebhook(id) {
    const { rows } = await this.pool.query(
      `SELECT ${WEBHOOK_COLS} FROM pages_webhooks WHERE id = $1`,
      [id],
    );
    return rows[0] || null;
  }

  async listWebhooks() {
    const { rows } = await this.pool.query(
      `SELECT ${WEBHOOK_COLS} FROM pages_webhooks ORDER BY created_at ASC, id ASC`,
    );
    return rows;
  }

  async updateWebhook(id, patch = {}) {
    const cols = {
      url: 'url',
      description: 'description',
      events: 'events',
      secret: 'secret',
      enabled: 'enabled',
      siteIds: 'site_ids',
    };
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries(cols)) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        if (key === 'events') params.push(JSON.stringify(Array.isArray(patch[key]) ? patch[key] : ['*']));
        else if (key === 'siteIds') params.push(Array.isArray(patch[key]) ? patch[key] : []);
        else params.push(patch[key]);
        sets.push(`${col} = $${params.length}${key === 'events' ? '::jsonb' : ''}`);
      }
    }
    if (sets.length === 0) return this.getWebhook(id);
    params.push(id);
    const { rows } = await this.pool.query(
      `UPDATE pages_webhooks SET ${sets.join(', ')}, updated_at = now()
       WHERE id = $${params.length} RETURNING ${WEBHOOK_COLS}`,
      params,
    );
    return rows[0] || null;
  }

  async deleteWebhook(id) {
    const { rows } = await this.pool.query(
      `DELETE FROM pages_webhooks WHERE id = $1 RETURNING ${WEBHOOK_COLS}`,
      [id],
    );
    return rows[0] || null;
  }

  async createWebhookDelivery(row) {
    const { rows } = await this.pool.query(
      `INSERT INTO pages_webhook_deliveries (id, webhook_id, event, payload, status, attempts, last_status_code, last_error, next_attempt_at, delivered_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10) RETURNING ${WEBHOOK_DELIVERY_COLS}`,
      [
        row.id,
        row.webhookId,
        row.event,
        JSON.stringify(row.payload ?? {}),
        row.status || 'pending',
        Number(row.attempts || 0),
        row.lastStatusCode ?? null,
        row.lastError || '',
        row.nextAttemptAt || null,
        row.deliveredAt || null,
      ],
    );
    return rows[0];
  }

  async getWebhookDelivery(id) {
    const { rows } = await this.pool.query(
      `SELECT ${WEBHOOK_DELIVERY_COLS} FROM pages_webhook_deliveries WHERE id = $1`,
      [id],
    );
    return rows[0] || null;
  }

  async updateWebhookDelivery(id, patch = {}) {
    const cols = {
      status: 'status',
      attempts: 'attempts',
      lastStatusCode: 'last_status_code',
      lastError: 'last_error',
      nextAttemptAt: 'next_attempt_at',
      deliveredAt: 'delivered_at',
    };
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries(cols)) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        params.push(patch[key] ?? null);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) return this.getWebhookDelivery(id);
    params.push(id);
    const { rows } = await this.pool.query(
      `UPDATE pages_webhook_deliveries SET ${sets.join(', ')}, updated_at = now()
       WHERE id = $${params.length} RETURNING ${WEBHOOK_DELIVERY_COLS}`,
      params,
    );
    return rows[0] || null;
  }

  async listWebhookDeliveries(webhookId, { limit = 50 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const { rows } = await this.pool.query(
      `SELECT ${WEBHOOK_DELIVERY_COLS} FROM pages_webhook_deliveries
       WHERE webhook_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [webhookId, cap],
    );
    return rows;
  }

  async listDueWebhookDeliveries(now = new Date(), limit = 20) {
    const cap = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const { rows } = await this.pool.query(
      `SELECT ${WEBHOOK_DELIVERY_COLS} FROM pages_webhook_deliveries
       WHERE status = 'pending' AND next_attempt_at IS NOT NULL AND next_attempt_at <= $1
       ORDER BY next_attempt_at ASC, created_at ASC, id ASC LIMIT $2`,
      [now instanceof Date ? now : new Date(now), cap],
    );
    return rows;
  }

  async deleteWebhookDeliveriesBefore(cutoff) {
    const { rowCount } = await this.pool.query(
      `DELETE FROM pages_webhook_deliveries WHERE status <> 'pending' AND created_at < $1`,
      [cutoff instanceof Date ? cutoff : new Date(cutoff)],
    );
    return Number(rowCount || 0);
  }

  // --- scoped API tokens -------------------------------------------------
  async createApiToken(row) {
    const { rows } = await this.pool.query(
      `INSERT INTO pages_api_tokens (id, name, owner, token_hash, token_hint, scopes, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING ${API_TOKEN_COLS}`,
      [
        row.id,
        row.name || '',
        row.owner || '',
        row.tokenHash,
        row.tokenHint || '',
        JSON.stringify(Array.isArray(row.scopes) ? row.scopes : []),
        row.expiresAt || null,
      ],
    );
    return rows[0];
  }

  async listApiTokens() {
    const { rows } = await this.pool.query(
      `SELECT ${API_TOKEN_COLS} FROM pages_api_tokens ORDER BY created_at DESC, id DESC`,
    );
    return rows;
  }

  async getApiToken(id) {
    const { rows } = await this.pool.query(
      `SELECT ${API_TOKEN_COLS} FROM pages_api_tokens WHERE id = $1`,
      [id],
    );
    return rows[0] || null;
  }

  async getApiTokenByHash(tokenHash) {
    const { rows } = await this.pool.query(
      `SELECT ${API_TOKEN_COLS} FROM pages_api_tokens WHERE token_hash = $1`,
      [tokenHash],
    );
    return rows[0] || null;
  }

  async revokeApiToken(id) {
    const { rows } = await this.pool.query(
      `UPDATE pages_api_tokens SET revoked_at = COALESCE(revoked_at, now())
       WHERE id = $1 RETURNING ${API_TOKEN_COLS}`,
      [id],
    );
    return rows[0] || null;
  }

  async rotateApiToken(id, { tokenHash, tokenHint } = {}) {
    const { rows } = await this.pool.query(
      `UPDATE pages_api_tokens SET token_hash = $2, token_hint = $3, last_used_at = NULL
       WHERE id = $1 RETURNING ${API_TOKEN_COLS}`,
      [id, tokenHash, tokenHint || ''],
    );
    return rows[0] || null;
  }

  async touchApiToken(id) {
    const { rows } = await this.pool.query(
      `UPDATE pages_api_tokens SET last_used_at = now()
       WHERE id = $1 RETURNING ${API_TOKEN_COLS}`,
      [id],
    );
    return rows[0] || null;
  }

  // --- per-owner quotas --------------------------------------------------
  async getOwnerUsage(owner) {
    const key = String(owner || '');
    const { rows } = await this.pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM pages_sites WHERE status = 'active' AND owner = $1) AS sites,
         (
           COALESCE((SELECT SUM(v.total_bytes) FROM pages_site_versions v
                     JOIN pages_sites s ON s.id = v.site_id
                     WHERE s.status = 'active' AND s.owner = $1), 0)
           + COALESCE((SELECT SUM(s2.total_bytes) FROM pages_sites s2
                       WHERE s2.status = 'active' AND s2.current_version = 0 AND s2.owner = $1), 0)
         )::text AS bytes,
         (SELECT COUNT(*)::int FROM pages_shares sh
          JOIN pages_sites s ON s.id = sh.site_id
          WHERE s.status = 'active' AND s.owner = $1) AS shares,
         (SELECT COUNT(*)::int FROM pages_shares sh
          JOIN pages_sites s ON s.id = sh.site_id
          WHERE s.status = 'active' AND s.owner = $1
            AND sh.revoked_at IS NULL AND (sh.expires_at IS NULL OR sh.expires_at > now())) AS "activeShares"`,
      [key],
    );
    const r = rows[0] || {};
    return {
      sites: Number(r.sites || 0),
      bytes: Number(r.bytes || 0),
      shares: Number(r.shares || 0),
      activeShares: Number(r.activeShares || 0),
    };
  }

  async listOwnerQuotas() {
    const { rows } = await this.pool.query(
      `SELECT ${OWNER_QUOTA_COLS} FROM pages_owner_quotas ORDER BY owner ASC`,
    );
    return rows;
  }

  async getOwnerQuota(owner) {
    const { rows } = await this.pool.query(
      `SELECT ${OWNER_QUOTA_COLS} FROM pages_owner_quotas WHERE owner = $1`,
      [String(owner || '')],
    );
    return rows[0] || null;
  }

  async setOwnerQuota(owner, quota = {}) {
    const { rows } = await this.pool.query(
      `INSERT INTO pages_owner_quotas (owner, max_sites, max_total_bytes, max_shares)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (owner) DO UPDATE SET
         max_sites = EXCLUDED.max_sites,
         max_total_bytes = EXCLUDED.max_total_bytes,
         max_shares = EXCLUDED.max_shares,
         updated_at = now()
       RETURNING ${OWNER_QUOTA_COLS}`,
      [
        String(owner || ''),
        quota.maxSites === null || quota.maxSites === undefined ? null : Number(quota.maxSites),
        quota.maxTotalBytes === null || quota.maxTotalBytes === undefined ? null : Number(quota.maxTotalBytes),
        quota.maxShares === null || quota.maxShares === undefined ? null : Number(quota.maxShares),
      ],
    );
    return rows[0];
  }

  async deleteOwnerQuota(owner) {
    const { rowCount } = await this.pool.query(
      `DELETE FROM pages_owner_quotas WHERE owner = $1`,
      [String(owner || '')],
    );
    return Number(rowCount || 0) > 0;
  }
}