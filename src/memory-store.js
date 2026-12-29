// In-memory store with the same interface as PgStore. Used by unit tests; never
// selected by the production entrypoint (DATABASE_URL is mandatory there).
const todayUtc = () => new Date().toISOString().slice(0, 10);

export class MemoryStore {
  constructor() {
    this.sites = new Map();
    this.siteVersions = new Map(); // siteId -> Map(version -> row)
    this.shares = new Map();
    this.sharesByToken = new Map();
    this.dailyViews = new Map(); // shareId -> Map(day -> count)
    this.reports = new Map();
    this.auditLog = [];
    this.auditSeq = 1;
  }

  async init() {}
  async close() {}
  async health() { return true; }

  async createSite(site) {
    const row = {
      id: site.id,
      name: site.name,
      sha256: site.sha256,
      fileCount: site.fileCount,
      totalBytes: site.totalBytes,
      status: 'active',
      spa: Boolean(site.spa),
      currentVersion: Number(site.currentVersion || 0),
      owner: site.owner || '',
      projectId: site.projectId || '',
      taskId: site.taskId || '',
      source: site.source || '',
      createdAt: new Date(),
    };
    this.sites.set(row.id, row);
    return { ...row };
  }

  async getSite(id) {
    const row = this.sites.get(id);
    return row && row.status === 'active' ? { ...row } : null;
  }

  async listSites(filters = {}) {
    return [...this.sites.values()]
      .filter((s) => s.status === 'active')
      .filter((s) => (!filters.owner || s.owner === filters.owner))
      .filter((s) => (!filters.projectId || s.projectId === filters.projectId))
      .filter((s) => (!filters.taskId || s.taskId === filters.taskId))
      .filter((s) => (!filters.source || s.source === filters.source))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => ({ ...s }));
  }

  async updateSite(id, patch = {}) {
    const row = this.sites.get(id);
    if (!row || row.status !== 'active') return null;
    for (const key of ['name', 'spa', 'owner', 'projectId', 'taskId', 'source']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) row[key] = patch[key];
    }
    return { ...row };
  }

  async setSiteCurrentVersion(id, { version, sha256, fileCount, totalBytes }) {
    const row = this.sites.get(id);
    if (!row || row.status !== 'active') return null;
    row.currentVersion = Number(version);
    row.sha256 = sha256;
    row.fileCount = fileCount;
    row.totalBytes = totalBytes;
    return { ...row };
  }

  _usageBytes() {
    let bytes = 0;
    for (const site of this.sites.values()) {
      if (site.status !== 'active') continue;
      if (site.currentVersion === 0) {
        bytes += Number(site.totalBytes || 0);
      } else {
        const versions = this.siteVersions.get(site.id);
        if (versions) {
          for (const v of versions.values()) bytes += Number(v.totalBytes || 0);
        }
      }
    }
    return bytes;
  }

  async getUsage() {
    const active = [...this.sites.values()].filter((s) => s.status === 'active');
    return { sites: active.length, bytes: this._usageBytes() };
  }

  async getStats() {
    const now = Date.now();
    const shares = [...this.shares.values()];
    const reports = [...this.reports.values()];
    let versions = 0;
    for (const site of this.sites.values()) {
      if (site.status === 'active') versions += (this.siteVersions.get(site.id)?.size || 0);
    }
    const day = todayUtc();
    let viewsToday = 0;
    for (const map of this.dailyViews.values()) viewsToday += map.get(day) || 0;
    return {
      sites: [...this.sites.values()].filter((s) => s.status === 'active').length,
      bytes: this._usageBytes(),
      versions,
      shares: shares.length,
      activeShares: shares.filter(
        (s) => !s.revokedAt && (!s.expiresAt || new Date(s.expiresAt).getTime() > now),
      ).length,
      reports: reports.length,
      openReports: reports.filter((r) => r.status === 'open').length,
      viewsToday,
    };
  }

  _dropShare(shareId) {
    const share = this.shares.get(shareId);
    if (!share) return;
    this.shares.delete(shareId);
    this.sharesByToken.delete(share.token);
    this.dailyViews.delete(shareId);
  }

  async deleteSite(id) {
    const row = this.sites.get(id);
    if (!row) return null;
    this.sites.delete(id);
    this.siteVersions.delete(id);
    for (const [shareId, share] of [...this.shares.entries()]) {
      if (share.siteId === id) this._dropShare(shareId);
    }
    return { id };
  }

  async listOrphanSites(createdBefore) {
    const cutoff = new Date(createdBefore).getTime();
    const referenced = new Set([...this.shares.values()].map((s) => s.siteId));
    return [...this.sites.values()]
      .filter((s) => s.status === 'active' && s.createdAt.getTime() < cutoff && !referenced.has(s.id))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((s) => ({ ...s }));
  }

  // --- site versions -----------------------------------------------------
  async createSiteVersion(v) {
    const row = {
      id: v.id,
      siteId: v.siteId,
      version: Number(v.version),
      sha256: v.sha256,
      fileCount: v.fileCount,
      totalBytes: v.totalBytes,
      note: v.note || '',
      createdAt: new Date(),
    };
    if (!this.siteVersions.has(row.siteId)) this.siteVersions.set(row.siteId, new Map());
    this.siteVersions.get(row.siteId).set(row.version, row);
    return { ...row };
  }

  async getSiteVersion(siteId, version) {
    const row = this.siteVersions.get(siteId)?.get(Number(version));
    return row ? { ...row } : null;
  }

  async listSiteVersions(siteId) {
    const map = this.siteVersions.get(siteId);
    if (!map) return [];
    return [...map.values()]
      .sort((a, b) => b.version - a.version)
      .map((v) => ({ ...v }));
  }

  async deleteSiteVersion(siteId, version) {
    const map = this.siteVersions.get(siteId);
    const row = map?.get(Number(version));
    if (!row) return null;
    map.delete(Number(version));
    return { id: row.id, siteId, version: row.version };
  }

  // --- shares ------------------------------------------------------------
  async createShare(share) {
    const row = {
      id: share.id,
      siteId: share.siteId,
      token: share.token,
      label: share.label || '',
      accessCodeHash: share.accessCodeHash || '',
      expiresAt: share.expiresAt || null,
      revokedAt: null,
      createdAt: new Date(),
      viewCount: 0,
      lastViewedAt: null,
    };
    this.shares.set(row.id, row);
    this.sharesByToken.set(row.token, row.id);
    return { ...row };
  }

  async getShareByToken(token) {
    const id = this.sharesByToken.get(token);
    return id ? { ...this.shares.get(id) } : null;
  }

  async getShare(siteId, shareId) {
    const row = this.shares.get(shareId);
    return row && row.siteId === siteId ? { ...row } : null;
  }

  async listShares(siteId) {
    return [...this.shares.values()]
      .filter((s) => s.siteId === siteId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => ({ ...s }));
  }

  async updateShare(siteId, shareId, patch = {}) {
    const row = this.shares.get(shareId);
    if (!row || row.siteId !== siteId || row.revokedAt) return null;
    for (const key of ['label', 'expiresAt', 'accessCodeHash']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) row[key] = patch[key];
    }
    return { ...row };
  }

  async revokeShare(siteId, shareId) {
    const row = this.shares.get(shareId);
    if (!row || row.siteId !== siteId || row.revokedAt) return null;
    row.revokedAt = new Date();
    return { ...row };
  }

  async deleteOldShares(deletedBefore) {
    const cutoff = new Date(deletedBefore).getTime();
    const removed = [];
    for (const [shareId, share] of [...this.shares.entries()]) {
      const expired = share.expiresAt && new Date(share.expiresAt).getTime() < cutoff;
      const revoked = share.revokedAt && new Date(share.revokedAt).getTime() < cutoff;
      if (!expired && !revoked) continue;
      this._dropShare(shareId);
      removed.push({ id: shareId, siteId: share.siteId });
    }
    return removed;
  }

  async recordView(shareId) {
    const row = this.shares.get(shareId);
    if (!row) return;
    row.viewCount += 1;
    row.lastViewedAt = new Date();
    if (!this.dailyViews.has(shareId)) this.dailyViews.set(shareId, new Map());
    const map = this.dailyViews.get(shareId);
    const day = todayUtc();
    map.set(day, (map.get(day) || 0) + 1);
  }

  async getDailyViews(sinceDay) {
    const totals = new Map();
    for (const map of this.dailyViews.values()) {
      for (const [day, count] of map.entries()) {
        if (day < sinceDay) continue;
        totals.set(day, (totals.get(day) || 0) + count);
      }
    }
    return [...totals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, views]) => ({ day, views }));
  }

  async createReport(report) {
    const row = {
      id: report.id,
      token: report.token || null,
      siteId: report.siteId || null,
      reason: report.reason,
      detail: report.detail || '',
      contact: report.contact || '',
      status: 'open',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.reports.set(row.id, row);
    return { ...row };
  }

  async getReport(id) {
    const row = this.reports.get(id);
    return row ? { ...row } : null;
  }

  async listReports(status = null) {
    return [...this.reports.values()]
      .filter((r) => !status || r.status === status)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => ({ ...r }));
  }

  async updateReportStatus(id, status) {
    const row = this.reports.get(id);
    if (!row) return null;
    row.status = status;
    row.updatedAt = new Date();
    return { ...row };
  }

  async audit(action, subjectType, subjectId, detail = {}) {
    this.auditLog.push({ id: this.auditSeq++, action, subjectType, subjectId, detail, at: new Date() });
  }

  async listAudit({ limit = 100, action = null, subjectId = null } = {}) {
    const max = Math.min(Math.max(Number(limit) || 100, 1), 500);
    return this.auditLog
      .filter((e) => (!action || e.action === action) && (!subjectId || e.subjectId === subjectId))
      .slice()
      .reverse()
      .slice(0, max)
      .map((e) => ({ ...e, detail: { ...e.detail } }));
  }
}