// In-memory store with the same interface as PgStore. Used by unit tests; never
// selected by the production entrypoint (DATABASE_URL is mandatory there).
export class MemoryStore {
  constructor() {
    this.sites = new Map();
    this.shares = new Map();
    this.sharesByToken = new Map();
    this.reports = new Map();
    this.auditLog = [];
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

  async getUsage() {
    const active = [...this.sites.values()].filter((s) => s.status === 'active');
    return {
      sites: active.length,
      bytes: active.reduce((sum, s) => sum + Number(s.totalBytes || 0), 0),
    };
  }

  async getStats() {
    const now = Date.now();
    const shares = [...this.shares.values()];
    const reports = [...this.reports.values()];
    return {
      sites: [...this.sites.values()].filter((s) => s.status === 'active').length,
      bytes: [...this.sites.values()]
        .filter((s) => s.status === 'active')
        .reduce((sum, s) => sum + Number(s.totalBytes || 0), 0),
      shares: shares.length,
      activeShares: shares.filter(
        (s) => !s.revokedAt && (!s.expiresAt || new Date(s.expiresAt).getTime() > now),
      ).length,
      reports: reports.length,
      openReports: reports.filter((r) => r.status === 'open').length,
    };
  }

  async deleteSite(id) {
    const row = this.sites.get(id);
    if (!row) return null;
    this.sites.delete(id);
    for (const [shareId, share] of [...this.shares.entries()]) {
      if (share.siteId === id) {
        this.shares.delete(shareId);
        this.sharesByToken.delete(share.token);
      }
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

  async createShare(share) {
    const row = {
      id: share.id,
      siteId: share.siteId,
      token: share.token,
      label: share.label || '',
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

  async listShares(siteId) {
    return [...this.shares.values()]
      .filter((s) => s.siteId === siteId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => ({ ...s }));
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
      this.shares.delete(shareId);
      this.sharesByToken.delete(share.token);
      removed.push({ id: shareId, siteId: share.siteId });
    }
    return removed;
  }

  async recordView(shareId) {
    const row = this.shares.get(shareId);
    if (!row) return;
    row.viewCount += 1;
    row.lastViewedAt = new Date();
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
    this.auditLog.push({ action, subjectType, subjectId, detail, at: new Date() });
  }
}