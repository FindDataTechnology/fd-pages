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
CREATE INDEX IF NOT EXISTS pages_sites_created_idx ON pages_sites (created_at DESC);
CREATE INDEX IF NOT EXISTS pages_sites_owner_idx ON pages_sites (owner);
CREATE INDEX IF NOT EXISTS pages_sites_project_idx ON pages_sites (project_id);
CREATE INDEX IF NOT EXISTS pages_sites_task_idx ON pages_sites (task_id);

CREATE TABLE IF NOT EXISTS pages_shares (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES pages_sites(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  view_count BIGINT NOT NULL DEFAULT 0,
  last_viewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pages_shares_site_idx ON pages_shares (site_id);
CREATE INDEX IF NOT EXISTS pages_shares_expires_idx ON pages_shares (expires_at);
CREATE INDEX IF NOT EXISTS pages_shares_revoked_idx ON pages_shares (revoked_at);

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
`;

const SITE_COLS = `id, name, sha256, file_count AS "fileCount", total_bytes AS "totalBytes", status, spa,
  owner, project_id AS "projectId", task_id AS "taskId", source, created_at AS "createdAt"`;
const SHARE_COLS = `id, site_id AS "siteId", token, label, expires_at AS "expiresAt", revoked_at AS "revokedAt", created_at AS "createdAt", view_count AS "viewCount", last_viewed_at AS "lastViewedAt"`;
const REPORT_COLS = `id, token, site_id AS "siteId", reason, detail, contact, status, created_at AS "createdAt", updated_at AS "updatedAt"`;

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
      `INSERT INTO pages_sites (id, name, sha256, file_count, total_bytes, status, spa, owner, project_id, task_id, source)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9, $10) RETURNING ${SITE_COLS}`,
      [
        site.id,
        site.name,
        site.sha256,
        site.fileCount,
        site.totalBytes,
        Boolean(site.spa),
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

  async getUsage() {
    const { rows } = await this.pool.query(
      `SELECT COUNT(*)::int AS sites, COALESCE(SUM(total_bytes), 0)::text AS bytes
       FROM pages_sites WHERE status = 'active'`,
    );
    return { sites: Number(rows[0].sites || 0), bytes: Number(rows[0].bytes || 0) };
  }

  async getStats() {
    const { rows } = await this.pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM pages_sites WHERE status = 'active') AS sites,
         (SELECT COALESCE(SUM(total_bytes), 0)::text FROM pages_sites WHERE status = 'active') AS bytes,
         (SELECT COUNT(*)::int FROM pages_shares) AS shares,
         (SELECT COUNT(*)::int FROM pages_shares
           WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS "activeShares",
         (SELECT COUNT(*)::int FROM pages_reports) AS reports,
         (SELECT COUNT(*)::int FROM pages_reports WHERE status = 'open') AS "openReports"`,
    );
    const r = rows[0];
    return {
      sites: Number(r.sites || 0),
      bytes: Number(r.bytes || 0),
      shares: Number(r.shares || 0),
      activeShares: Number(r.activeShares || 0),
      reports: Number(r.reports || 0),
      openReports: Number(r.openReports || 0),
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

  // --- shares ------------------------------------------------------------
  async createShare(share) {
    const { rows } = await this.pool.query(
      `INSERT INTO pages_shares (id, site_id, token, label, expires_at)
       VALUES ($1, $2, $3, $4, $5) RETURNING ${SHARE_COLS}`,
      [share.id, share.siteId, share.token, share.label || '', share.expiresAt || null],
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

  async listShares(siteId) {
    const { rows } = await this.pool.query(
      `SELECT ${SHARE_COLS} FROM pages_shares WHERE site_id = $1 ORDER BY created_at DESC`,
      [siteId],
    );
    return rows;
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
}