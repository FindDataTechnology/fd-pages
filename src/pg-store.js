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
  owner TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS owner TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS project_id TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS task_id TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT '';
ALTER TABLE pages_sites ADD COLUMN IF NOT EXISTS current_version INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS pages_sites_created_idx ON pages_sites (created_at DESC);
CREATE INDEX IF NOT EXISTS pages_sites_owner_idx ON pages_sites (owner);
CREATE INDEX IF NOT EXISTS pages_sites_project_idx ON pages_sites (project_id);
CREATE INDEX IF NOT EXISTS pages_sites_task_idx ON pages_sites (task_id);

CREATE TABLE IF NOT EXISTS pages_site_versions (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES pages_sites(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes BIGINT NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (site_id, version)
);
CREATE INDEX IF NOT EXISTS pages_site_versions_site_idx ON pages_site_versions (site_id, version DESC);

CREATE TABLE IF NOT EXISTS pages_shares (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES pages_sites(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  access_code_hash TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  view_count BIGINT NOT NULL DEFAULT 0,
  last_viewed_at TIMESTAMPTZ
);
ALTER TABLE pages_shares ADD COLUMN IF NOT EXISTS access_code_hash TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS pages_shares_site_idx ON pages_shares (site_id);
CREATE INDEX IF NOT EXISTS pages_shares_expires_idx ON pages_shares (expires_at);
CREATE INDEX IF NOT EXISTS pages_shares_revoked_idx ON pages_shares (revoked_at);

CREATE TABLE IF NOT EXISTS pages_share_daily_views (
  share_id TEXT NOT NULL REFERENCES pages_shares(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  views BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (share_id, day)
);
CREATE INDEX IF NOT EXISTS pages_share_daily_views_day_idx ON pages_share_daily_views (day);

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
`;

const SITE_COLS = `id, name, sha256, file_count AS "fileCount", total_bytes AS "totalBytes", status, spa,
  current_version AS "currentVersion", owner, project_id AS "projectId", task_id AS "taskId", source,
  created_at AS "createdAt"`;
const VERSION_COLS = `id, site_id AS "siteId", version, sha256, file_count AS "fileCount", total_bytes AS "totalBytes", note, created_at AS "createdAt"`;
const SHARE_COLS = `id, site_id AS "siteId", token, label, access_code_hash AS "accessCodeHash", expires_at AS "expiresAt", revoked_at AS "revokedAt", created_at AS "createdAt", view_count AS "viewCount", last_viewed_at AS "lastViewedAt"`;
const REPORT_COLS = `id, token, site_id AS "siteId", reason, detail, contact, status, created_at AS "createdAt", updated_at AS "updatedAt"`;
const AUDIT_COLS = `id, at, action, subject_type AS "subjectType", subject_id AS "subjectId", detail`;

const USAGE_BYTES_SQL = `(
  COALESCE((SELECT SUM(v.total_bytes) FROM pages_site_versions v
            JOIN pages_sites s ON s.id = v.site_id WHERE s.status = 'active'), 0)
  + COALESCE((SELECT SUM(s2.total_bytes) FROM pages_sites s2
              WHERE s2.status = 'active' AND s2.current_version = 0), 0)
)`;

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
      `INSERT INTO pages_sites (id, name, sha256, file_count, total_bytes, status, spa, current_version, owner, project_id, task_id, source)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9, $10, $11) RETURNING ${SITE_COLS}`,
      [
        site.id,
        site.name,
        site.sha256,
        site.fileCount,
        site.totalBytes,
        Boolean(site.spa),
        Number(site.currentVersion || 0),
        site.owner || '',
        site.projectId || '',
        site.taskId || '',
        site.source || '',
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
    const { rows } = await this.pool.query(
      `SELECT ${SITE_COLS} FROM pages_sites WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC LIMIT 200`,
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
    };
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries(cols)) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        params.push(patch[key]);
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
         (SELECT COALESCE(SUM(views), 0)::int FROM pages_share_daily_views WHERE day = CURRENT_DATE) AS "viewsToday"`,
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
    };
  }

  async deleteSite(id) {
    const { rows } = await this.pool.query(
      `DELETE FROM pages_sites WHERE id = $1 RETURNING id`,
      [id],
    );
    return rows[0] || null;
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
    const { rows } = await this.pool.query(
      `INSERT INTO pages_site_versions (id, site_id, version, sha256, file_count, total_bytes, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${VERSION_COLS}`,
      [v.id, v.siteId, Number(v.version), v.sha256, v.fileCount, v.totalBytes, v.note || ''],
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

  // --- shares ------------------------------------------------------------
  async createShare(share) {
    const { rows } = await this.pool.query(
      `INSERT INTO pages_shares (id, site_id, token, label, access_code_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${SHARE_COLS}`,
      [share.id, share.siteId, share.token, share.label || '', share.accessCodeHash || '', share.expiresAt || null],
    );
    return rows[0];
  }

  async getShareByToken(token) {
    const { rows } = await this.pool.query(
      `SELECT ${SHARE_COLS} FROM pages_shares WHERE token = $1`,
      [token],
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
      expiresAt: 'expires_at',
      accessCodeHash: 'access_code_hash',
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
    const { rows } = await this.pool.query(
      `UPDATE pages_shares SET ${sets.join(', ')}
       WHERE id = $${params.length - 1} AND site_id = $${params.length} AND revoked_at IS NULL
       RETURNING ${SHARE_COLS}`,
      params,
    );
    return rows[0] || null;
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
    await this.pool.query(
      `UPDATE pages_shares SET view_count = view_count + 1, last_viewed_at = now() WHERE id = $1`,
      [shareId],
    );
    await this.pool.query(
      `INSERT INTO pages_share_daily_views (share_id, day, views)
       VALUES ($1, CURRENT_DATE, 1)
       ON CONFLICT (share_id, day) DO UPDATE
       SET views = pages_share_daily_views.views + 1`,
      [shareId],
    );
  }

  async getDailyViews(sinceDay) {
    const { rows } = await this.pool.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, SUM(views)::text AS views
       FROM pages_share_daily_views
       WHERE day >= $1::date
       GROUP BY day ORDER BY day ASC`,
      [sinceDay],
    );
    return rows.map((r) => ({ day: r.day, views: Number(r.views || 0) }));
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

  async listAudit({ limit = 100, action = null, subjectId = null } = {}) {
    const { rows } = await this.pool.query(
      `SELECT ${AUDIT_COLS} FROM pages_audit_log
       WHERE ($1::text IS NULL OR action = $1)
         AND ($2::text IS NULL OR subject_id = $2)
       ORDER BY id DESC LIMIT $3`,
      [action || null, subjectId || null, Math.min(Math.max(Number(limit) || 100, 1), 500)],
    );
    return rows;
  }
}