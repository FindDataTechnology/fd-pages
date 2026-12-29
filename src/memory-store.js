// In-memory store with the same interface as PgStore. Used by unit tests; never
// selected by the production entrypoint (DATABASE_URL is mandatory there).
const todayUtc = () => new Date().toISOString().slice(0, 10);

function copyRules(value) {
  if (!Array.isArray(value)) return [];
  return value.map((rule) => ({ ...rule, ...(rule.headers ? { headers: { ...rule.headers } } : {}) }));
}

export class MemoryStore {
  constructor() {
    this.sites = new Map();
    this.siteVersions = new Map(); // siteId -> Map(version -> row)
    this.shares = new Map();
    this.sharesByToken = new Map();
    this.sharesBySlug = new Map();
    this.deployTokens = new Map();
    this.siteDomains = new Map(); // domainId -> row
    this.siteDomainsByHostname = new Map(); // hostname -> domainId
    this.deployTokensByHash = new Map();
    this.apiTokens = new Map();
    this.apiTokensByHash = new Map();
    this.ownerQuotas = new Map();
    this.dailyViews = new Map(); // shareId -> Map(day -> count)
    this.dailyDownloads = new Map(); // shareId -> Map(day -> count)
    this.pathDaily = new Map(); // `${shareId}\0${day}\0${path}` -> row
    this.referrerDaily = new Map(); // `${shareId}\0${day}\0${referrer}` -> row
    this.dailyVisitors = new Map(); // `${shareId}\0${day}\0${hash}` -> row
    this.reports = new Map();
    this.auditLog = [];
    this.auditSeq = 1;
    this.webhooks = new Map();
    this.webhookDeliveries = new Map();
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
      maxVersions: site.maxVersions === undefined || site.maxVersions === null ? null : Number(site.maxVersions),
      scheduledVersion: null,
      scheduledActivateAt: null,
      owner: site.owner || '',
      projectId: site.projectId || '',
      taskId: site.taskId || '',
      source: site.source || '',
      tags: Array.isArray(site.tags) ? site.tags.map((tag) => String(tag)) : [],
      allowIndex: Boolean(site.allowIndex),
      scanStatus: site.scanStatus || 'clean',
      scanFindings: Array.isArray(site.scanFindings) ? site.scanFindings.map((f) => ({ ...f })) : [],
      scannedAt: site.scannedAt ? new Date(site.scannedAt) : null,
      expiresAt: site.expiresAt ? new Date(site.expiresAt) : null,
      suspendedAt: site.suspendedAt ? new Date(site.suspendedAt) : null,
      suspendReason: site.suspendReason || '',
      redirects: copyRules(site.redirects),
      headers: copyRules(site.headers),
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
      .filter((s) => (!filters.tag || (Array.isArray(s.tags) && s.tags.includes(filters.tag))))
      .filter((s) => (filters.suspended === true ? Boolean(s.suspendedAt) : (filters.suspended === false ? !s.suspendedAt : true)))
      .filter((s) => {
        if (!filters.q || !String(filters.q).trim()) return true;
        const needle = String(filters.q).trim().toLowerCase();
        const haystack = [s.name, s.id, s.owner, s.projectId, s.taskId, s.source, ...(s.tags || [])]
          .filter(Boolean)
          .join('\n')
          .toLowerCase();
        return haystack.includes(needle);
      })
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => ({ ...s }));
  }

  async updateSite(id, patch = {}) {
    const row = this.sites.get(id);
    if (!row || row.status !== 'active') return null;
    for (const key of ['name', 'spa', 'owner', 'projectId', 'taskId', 'source']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) row[key] = patch[key];
    }
    for (const key of ['redirects', 'headers']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) row[key] = copyRules(patch[key]);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'tags')) {
      row.tags = Array.isArray(patch.tags) ? patch.tags.map((tag) => String(tag)) : [];
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'expiresAt')) {
      row.expiresAt = patch.expiresAt ? new Date(patch.expiresAt) : null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'suspendedAt')) {
      row.suspendedAt = patch.suspendedAt ? new Date(patch.suspendedAt) : null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'suspendReason')) {
      row.suspendReason = patch.suspendReason || '';
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'maxVersions')) {
      row.maxVersions = patch.maxVersions === undefined || patch.maxVersions === null ? null : Number(patch.maxVersions);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'scheduledVersion')) {
      row.scheduledVersion = patch.scheduledVersion === undefined || patch.scheduledVersion === null ? null : Number(patch.scheduledVersion);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'scheduledActivateAt')) {
      row.scheduledActivateAt = patch.scheduledActivateAt ? new Date(patch.scheduledActivateAt) : null;
    }
    for (const key of ['allowIndex', 'scanStatus']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) row[key] = key === 'allowIndex' ? Boolean(patch[key]) : patch[key];
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'scanFindings')) {
      row.scanFindings = Array.isArray(patch.scanFindings) ? patch.scanFindings.map((f) => ({ ...f })) : [];
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'scannedAt')) {
      row.scannedAt = patch.scannedAt ? new Date(patch.scannedAt) : null;
    }
    return { ...row };
  }

  async scheduleVersionActivation(siteId, { version, activateAt }) {
    const row = this.sites.get(siteId);
    if (!row || row.status !== 'active') return null;
    row.scheduledVersion = Number(version);
    row.scheduledActivateAt = activateAt ? new Date(activateAt) : null;
    return { ...row };
  }

  async cancelScheduledActivation(siteId) {
    const row = this.sites.get(siteId);
    if (!row || row.status !== 'active') return null;
    row.scheduledVersion = null;
    row.scheduledActivateAt = null;
    return { ...row };
  }

  async listDueScheduledActivations(now = new Date(), limit = 50) {
    const nowMs = new Date(now).getTime();
    return [...this.sites.values()]
      .filter((s) => s.status === 'active' && s.scheduledVersion !== null && s.scheduledVersion !== undefined
        && s.scheduledActivateAt && new Date(s.scheduledActivateAt).getTime() <= nowMs)
      .sort((a, b) => new Date(a.scheduledActivateAt) - new Date(b.scheduledActivateAt))
      .slice(0, limit)
      .map((s) => ({ id: s.id, scheduledVersion: Number(s.scheduledVersion), scheduledActivateAt: new Date(s.scheduledActivateAt) }));
  }

  async applyScheduledActivation(siteId, { version, activateAt, sha256, fileCount, totalBytes, spa }) {
    const row = this.sites.get(siteId);
    if (!row || row.status !== 'active') return null;
    if (Number(row.scheduledVersion) !== Number(version)) return null;
    if (!row.scheduledActivateAt || new Date(row.scheduledActivateAt).getTime() !== new Date(activateAt).getTime()) return null;
    row.currentVersion = Number(version);
    row.sha256 = sha256;
    row.fileCount = fileCount;
    row.totalBytes = totalBytes;
    if (spa !== null && spa !== undefined) row.spa = Boolean(spa);
    row.scheduledVersion = null;
    row.scheduledActivateAt = null;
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

  async getOwnerUsage(owner) {
    const key = String(owner || '');
    const sites = [...this.sites.values()].filter((s) => s.status === 'active' && (s.owner || '') === key);
    const siteIds = new Set(sites.map((s) => s.id));
    let bytes = 0;
    for (const site of sites) {
      if (Number(site.currentVersion || 0) === 0) {
        bytes += Number(site.totalBytes || 0);
      } else {
        const versions = this.siteVersions.get(site.id);
        if (versions) for (const v of versions.values()) bytes += Number(v.totalBytes || 0);
      }
    }
    const now = Date.now();
    const shares = [...this.shares.values()].filter((sh) => siteIds.has(sh.siteId));
    return {
      sites: sites.length,
      bytes,
      shares: shares.length,
      activeShares: shares.filter((s) => !s.revokedAt && (!s.expiresAt || new Date(s.expiresAt).getTime() > now)).length,
    };
  }

  async listOwnerQuotas() {
    return [...this.ownerQuotas.values()]
      .sort((a, b) => a.owner.localeCompare(b.owner))
      .map((row) => ({ ...row }));
  }

  async getOwnerQuota(owner) {
    const row = this.ownerQuotas.get(String(owner || ''));
    return row ? { ...row } : null;
  }

  async setOwnerQuota(owner, quota = {}) {
    const key = String(owner || '');
    const row = {
      owner: key,
      maxSites: quota.maxSites === null || quota.maxSites === undefined ? null : Number(quota.maxSites),
      maxTotalBytes: quota.maxTotalBytes === null || quota.maxTotalBytes === undefined ? null : Number(quota.maxTotalBytes),
      maxShares: quota.maxShares === null || quota.maxShares === undefined ? null : Number(quota.maxShares),
      updatedAt: new Date(),
    };
    this.ownerQuotas.set(key, row);
    return { ...row };
  }

  async deleteOwnerQuota(owner) {
    const key = String(owner || '');
    if (!this.ownerQuotas.has(key)) return false;
    this.ownerQuotas.delete(key);
    return true;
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
    const activeScheduled = [...this.sites.values()].filter(
      (s) => s.status === 'active' && s.scheduledVersion !== null && s.scheduledVersion !== undefined
        && s.scheduledActivateAt,
    );
    const overdueScheduled = activeScheduled.filter(
      (s) => new Date(s.scheduledActivateAt).getTime() <= now,
    );
    const oldestOverdueMs = overdueScheduled.reduce(
      (min, s) => Math.min(min, new Date(s.scheduledActivateAt).getTime()), Infinity,
    );
    const deliveries = [...this.webhookDeliveries.values()];
    const pendingDeliveries = deliveries.filter((d) => d.status === 'pending');
    const oldestPendingMs = pendingDeliveries.reduce(
      (min, d) => Math.min(min, new Date(d.createdAt).getTime()), Infinity,
    );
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
      downloads: shares.reduce((sum, s) => sum + Number(s.downloadCount || 0), 0),
      activeDomains: [...this.siteDomains.values()].filter(
        (d) => d.status === 'active' && d.tlsStatus === 'active',
      ).length,
      scheduledPending: activeScheduled.length,
      scheduledOverdue: overdueScheduled.length,
      scheduledOldestOverdueSeconds: overdueScheduled.length
        ? Math.max(0, Math.floor((now - oldestOverdueMs) / 1000)) : 0,
      webhookPending: pendingDeliveries.length,
      webhookOldestPendingSeconds: pendingDeliveries.length
        ? Math.max(0, Math.floor((now - oldestPendingMs) / 1000)) : 0,
      webhookFailedRecent: deliveries.filter(
        (d) => d.status === 'failed' && now - new Date(d.createdAt).getTime() <= 24 * 3600 * 1000,
      ).length,
    };
  }

  _dropShare(shareId) {
    const share = this.shares.get(shareId);
    if (!share) return;
    this.shares.delete(shareId);
    this.sharesByToken.delete(share.token);
    if (share.slug) this.sharesBySlug.delete(share.slug);
    this.dailyViews.delete(shareId);
    this.dailyDownloads.delete(shareId);
    const prefix = `${shareId}\u0000`;
    for (const map of [this.pathDaily, this.referrerDaily, this.dailyVisitors]) {
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }
  }

  async deleteSite(id) {
    const row = this.sites.get(id);
    if (!row) return null;
    this.sites.delete(id);
    this.siteVersions.delete(id);
    for (const [shareId, share] of [...this.shares.entries()]) {
      if (share.siteId === id) this._dropShare(shareId);
    }
    for (const [tokenId, token] of [...this.deployTokens.entries()]) {
      if (token.siteId === id) {
        this.deployTokens.delete(tokenId);
        this.deployTokensByHash.delete(token.tokenHash);
      }
    }
    for (const [domainId, domain] of [...this.siteDomains.entries()]) {
      if (domain.siteId === id) {
        this.siteDomains.delete(domainId);
        this.siteDomainsByHostname.delete(domain.hostname);
      }
    }
    return { id };
  }

  async listExpiredSites(expiredBefore) {
    const cutoff = new Date(expiredBefore).getTime();
    return [...this.sites.values()]
      .filter((s) => s.status === 'active' && s.expiresAt && new Date(s.expiresAt).getTime() < cutoff)
      .sort((a, b) => new Date(a.expiresAt) - new Date(b.expiresAt))
      .map((s) => ({ ...s }));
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
      spa: v.spa === undefined || v.spa === null ? null : Boolean(v.spa),
      scanStatus: v.scanStatus || 'clean',
      scanFindings: Array.isArray(v.scanFindings) ? v.scanFindings.map((f) => ({ ...f })) : [],
      scannedAt: v.scannedAt ? new Date(v.scannedAt) : null,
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

  // --- site custom domains ------------------------------------------------
  async createSiteDomain(row) {
    if (this.siteDomainsByHostname.has(row.hostname)) {
      const err = new Error('hostname is already bound to another site');
      err.code = 'domain_taken';
      throw err;
    }
    const record = {
      id: row.id,
      siteId: row.siteId,
      hostname: row.hostname,
      verificationToken: row.verificationToken,
      status: 'pending',
      verifiedAt: null,
      lastCheckedAt: null,
      tlsStatus: '',
      tlsCheckedAt: null,
      tlsSummary: null,
      activationStatus: 'pending',
      activationBlockers: [],
      activationUpdatedAt: null,
      createdAt: new Date(),
    };
    this.siteDomains.set(record.id, record);
    this.siteDomainsByHostname.set(record.hostname, record.id);
    return { ...record };
  }

  async listSiteDomains(siteId) {
    return [...this.siteDomains.values()]
      .filter((row) => row.siteId === siteId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((row) => ({ ...row }));
  }

  async listAllSiteDomains() {
    return [...this.siteDomains.values()]
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map((row) => ({ ...row }));
  }

  async getSiteDomain(siteId, domainId) {
    const row = this.siteDomains.get(domainId);
    return row && row.siteId === siteId ? { ...row } : null;
  }

  async getSiteDomainById(domainId) {
    const row = this.siteDomains.get(domainId);
    return row ? { ...row } : null;
  }

  async getSiteDomainByHostname(hostname) {
    const id = this.siteDomainsByHostname.get(hostname);
    const row = id ? this.siteDomains.get(id) : null;
    return row ? { ...row } : null;
  }

  async getActiveSiteDomainByHostname(hostname) {
    const row = await this.getSiteDomainByHostname(hostname);
    return row && row.status === 'active' && row.verifiedAt ? row : null;
  }

  async markSiteDomainVerified(siteId, domainId) {
    const row = this.siteDomains.get(domainId);
    if (!row || row.siteId !== siteId) return null;
    row.status = 'active';
    if (!row.verifiedAt) row.verifiedAt = new Date();
    row.lastCheckedAt = new Date();
    return { ...row };
  }

  async touchSiteDomainCheck(siteId, domainId) {
    const row = this.siteDomains.get(domainId);
    if (!row || row.siteId !== siteId) return null;
    row.lastCheckedAt = new Date();
    return { ...row };
  }

  async recordSiteDomainCheck(siteId, domainId, { tlsStatus, checkedAt, summary, activationStatus, blockers } = {}) {
    const row = this.siteDomains.get(domainId);
    if (!row || row.siteId !== siteId) return null;
    const previousTlsStatus = row.tlsStatus || '';
    const previousActivationStatus = row.activationStatus
      || (row.tlsStatus === 'active' ? 'active' : 'pending');
    const when = checkedAt ? new Date(checkedAt) : new Date();
    const nextActivationStatus = activationStatus
      || (tlsStatus === 'active'
        ? 'active'
        : (Array.isArray(summary?.blockers) && summary.blockers.length > 0 ? 'blocked' : 'pending'));
    const nextBlockers = Array.isArray(blockers)
      ? [...blockers]
      : (nextActivationStatus === 'active'
        ? []
        : (Array.isArray(summary?.blockers) ? [...summary.blockers] : []));
    row.tlsStatus = tlsStatus;
    row.tlsCheckedAt = when;
    row.tlsSummary = summary ?? null;
    row.lastCheckedAt = when;
    row.activationStatus = nextActivationStatus;
    row.activationBlockers = nextActivationStatus === 'active' ? [] : nextBlockers;
    row.activationUpdatedAt = when;
    return { domain: { ...row }, previousTlsStatus, previousActivationStatus };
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
    const row = this.siteDomains.get(domainId);
    if (!row || row.siteId !== siteId) return null;
    const when = updatedAt ? new Date(updatedAt) : new Date();
    row.activationStatus = 'provisioning';
    row.activationBlockers = [];
    row.activationUpdatedAt = when;
    return { ...row };
  }

  async deleteSiteDomain(siteId, domainId) {
    const row = this.siteDomains.get(domainId);
    if (!row || row.siteId !== siteId) return null;
    this.siteDomains.delete(domainId);
    this.siteDomainsByHostname.delete(row.hostname);
    return { ...row };
  }

  // --- shares ------------------------------------------------------------
  async createShare(share) {
    const slug = share.slug || null;
    if (slug && this.sharesBySlug.has(slug)) {
      const err = new Error('slug is already used by another share');
      err.code = 'slug_taken';
      throw err;
    }
    const row = {
      id: share.id,
      siteId: share.siteId,
      token: share.token,
      slug,
      label: share.label || '',
      title: share.title || '',
      description: share.description || '',
      accessCodeHash: share.accessCodeHash || '',
      maxViews: share.maxViews === undefined || share.maxViews === null ? null : Number(share.maxViews),
      expiresAt: share.expiresAt || null,
      revokedAt: null,
      createdAt: new Date(),
      viewCount: 0,
      lastViewedAt: null,
      allowedCidrs: Array.isArray(share.allowedCidrs) ? [...share.allowedCidrs] : [],
      pinnedVersion: share.pinnedVersion === undefined || share.pinnedVersion === null ? null : Number(share.pinnedVersion),
      startsAt: share.startsAt ? new Date(share.startsAt) : null,
      bannerText: share.bannerText ? String(share.bannerText) : '',
      allowDownload: Boolean(share.allowDownload),
      downloadCount: 0,
      maxDownloads: share.maxDownloads === undefined || share.maxDownloads === null ? null : Number(share.maxDownloads),
    };
    this.shares.set(row.id, row);
    this.sharesByToken.set(row.token, row.id);
    if (slug) this.sharesBySlug.set(slug, row.id);
    return { ...row };
  }

  async getShareByToken(token) {
    const id = this.sharesByToken.get(token);
    return id ? { ...this.shares.get(id) } : null;
  }

  async getShareBySlug(slug) {
    const id = this.sharesBySlug.get(slug);
    return id ? { ...this.shares.get(id) } : null;
  }

  async getShareById(shareId) {
    const row = this.shares.get(shareId);
    return row ? { ...row } : null;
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
    if (Object.prototype.hasOwnProperty.call(patch, 'slug')) {
      const nextSlug = patch.slug || null;
      if (nextSlug && nextSlug !== row.slug && this.sharesBySlug.has(nextSlug)) {
        const err = new Error('slug is already used by another share');
        err.code = 'slug_taken';
        throw err;
      }
      if (row.slug) this.sharesBySlug.delete(row.slug);
      row.slug = nextSlug;
      if (nextSlug) this.sharesBySlug.set(nextSlug, row.id);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'token')) {
      const nextToken = patch.token;
      if (nextToken && nextToken !== row.token && this.sharesByToken.has(nextToken)) {
        const err = new Error('token is already used by another share');
        err.code = 'token_taken';
        throw err;
      }
      if (row.token) this.sharesByToken.delete(row.token);
      row.token = nextToken;
      if (nextToken) this.sharesByToken.set(nextToken, row.id);
    }
    for (const key of ['label', 'title', 'description', 'expiresAt', 'accessCodeHash', 'maxViews', 'allowedCidrs', 'pinnedVersion']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) row[key] = Array.isArray(patch[key]) ? [...patch[key]] : patch[key];
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'maxDownloads')) {
      row.maxDownloads = patch.maxDownloads === undefined || patch.maxDownloads === null ? null : Number(patch.maxDownloads);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'startsAt')) {
      row.startsAt = patch.startsAt ? new Date(patch.startsAt) : null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'bannerText')) {
      row.bannerText = patch.bannerText ? String(patch.bannerText) : '';
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'allowDownload')) {
      row.allowDownload = Boolean(patch.allowDownload);
    }
    return { ...row };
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
    const now = Date.now();
    const matchesStatus = (share) => {
      const revoked = Boolean(share.revokedAt);
      const expired = Boolean(share.expiresAt) && new Date(share.expiresAt).getTime() <= now;
      const scheduled = Boolean(share.startsAt) && new Date(share.startsAt).getTime() > now;
      if (status === 'active') return !revoked && !expired && !scheduled;
      if (status === 'scheduled') return !revoked && !expired && scheduled;
      if (status === 'expired') return !revoked && expired;
      if (status === 'revoked') return revoked;
      return true;
    };
    const rows = [];
    for (const share of this.shares.values()) {
      if (!matchesStatus(share)) continue;
      const site = this.sites.get(share.siteId);
      if (!site || site.status !== 'active') continue;
      if (siteId && share.siteId !== siteId) continue;
      if (owner && site.owner !== owner) continue;
      if (projectId && site.projectId !== projectId) continue;
      if (taskId && site.taskId !== taskId) continue;
      if (source && site.source !== source) continue;
      if (q && String(q).trim()) {
        const needle = String(q).trim().toLowerCase();
        const haystack = [share.label, share.slug, share.id, share.token, site.name, site.owner, site.projectId, site.taskId, site.source]
          .filter(Boolean)
          .join('\n')
          .toLowerCase();
        if (!haystack.includes(needle)) continue;
      }
      rows.push({
        ...share,
        siteName: site.name,
        siteOwner: site.owner,
        siteProjectId: site.projectId,
        siteTaskId: site.taskId,
        siteSource: site.source,
      });
    }
    rows.sort((a, b) => (b.createdAt - a.createdAt) || b.id.localeCompare(a.id));
    return { rows: rows.slice(offset, offset + limit).map((r) => ({ ...r })), total: rows.length };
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
    if (!row) return false;
    if (row.maxViews !== null && row.maxViews !== undefined && Number(row.viewCount || 0) >= Number(row.maxViews)) {
      return false;
    }
    row.viewCount += 1;
    row.lastViewedAt = new Date();
    if (!this.dailyViews.has(shareId)) this.dailyViews.set(shareId, new Map());
    const map = this.dailyViews.get(shareId);
    const day = todayUtc();
    map.set(day, (map.get(day) || 0) + 1);
    return true;
  }

  async recordDownload(shareId, day = todayUtc()) {
    const row = this.shares.get(shareId);
    if (!row) return null;
    if (row.maxDownloads !== null && row.maxDownloads !== undefined
      && Number(row.downloadCount || 0) >= Number(row.maxDownloads)) {
      return false;
    }
    row.downloadCount = Number(row.downloadCount || 0) + 1;
    if (!this.dailyDownloads.has(shareId)) this.dailyDownloads.set(shareId, new Map());
    const map = this.dailyDownloads.get(shareId);
    map.set(day, (map.get(day) || 0) + 1);
    return row.downloadCount;
  }

  async getDailyDownloads(sinceDay, siteId = null, shareId = null) {
    const totals = new Map();
    for (const [shareIdKey, map] of this.dailyDownloads.entries()) {
      if (siteId) {
        const share = this.shares.get(shareIdKey);
        if (!share || share.siteId !== siteId) continue;
      }
      if (shareId && shareIdKey !== shareId) continue;
      for (const [day, count] of map.entries()) {
        if (day < sinceDay) continue;
        totals.set(day, (totals.get(day) || 0) + count);
      }
    }
    return [...totals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, downloads]) => ({ day, downloads }));
  }

  async getDailyViews(sinceDay, siteId = null, shareId = null) {
    const totals = new Map();
    for (const [shareIdKey, map] of this.dailyViews.entries()) {
      if (siteId) {
        const share = this.shares.get(shareIdKey);
        if (!share || share.siteId !== siteId) continue;
      }
      if (shareId && shareIdKey !== shareId) continue;
      for (const [day, count] of map.entries()) {
        if (day < sinceDay) continue;
        totals.set(day, (totals.get(day) || 0) + count);
      }
    }
    return [...totals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, views]) => ({ day, views }));
  }

  async recordTraffic({ shareId, path: pagePath, referrer, visitorHash }) {
    const day = todayUtc();
    const pathKey = `${shareId}\u0000${day}\u0000${pagePath || '/'}`;
    const pathRow = this.pathDaily.get(pathKey);
    if (pathRow) pathRow.views += 1;
    else this.pathDaily.set(pathKey, { shareId, day, path: pagePath || '/', views: 1 });

    const refKey = `${shareId}\u0000${day}\u0000${referrer || 'direct'}`;
    const refRow = this.referrerDaily.get(refKey);
    if (refRow) refRow.views += 1;
    else this.referrerDaily.set(refKey, { shareId, day, referrer: referrer || 'direct', views: 1 });

    if (visitorHash) {
      const visitorKey = `${shareId}\u0000${day}\u0000${visitorHash}`;
      if (!this.dailyVisitors.has(visitorKey)) {
        this.dailyVisitors.set(visitorKey, { shareId, day, visitorHash });
      }
    }
  }

  _trafficMatches(shareId, { siteId = null, shareId: filterShareId = null } = {}) {
    const share = this.shares.get(shareId);
    if (!share) return false;
    if (siteId && share.siteId !== siteId) return false;
    if (filterShareId && shareId !== filterShareId) return false;
    return true;
  }

  async getUniqueVisitors(sinceDay, { siteId = null, shareId = null } = {}) {
    const hashes = new Set();
    for (const row of this.dailyVisitors.values()) {
      if (row.day < sinceDay) continue;
      if (!this._trafficMatches(row.shareId, { siteId, shareId })) continue;
      hashes.add(row.visitorHash);
    }
    return hashes.size;
  }

  async getDailyVisitors(sinceDay, { siteId = null, shareId = null } = {}) {
    const byDay = new Map();
    for (const row of this.dailyVisitors.values()) {
      if (row.day < sinceDay) continue;
      if (!this._trafficMatches(row.shareId, { siteId, shareId })) continue;
      if (!byDay.has(row.day)) byDay.set(row.day, new Set());
      byDay.get(row.day).add(row.visitorHash);
    }
    return [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, set]) => ({ day, visitors: set.size }));
  }

  async getAnalyticsPaths(sinceDay, { siteId = null, shareId = null, limit = 20 } = {}) {
    const totals = new Map();
    for (const row of this.pathDaily.values()) {
      if (row.day < sinceDay) continue;
      if (!this._trafficMatches(row.shareId, { siteId, shareId })) continue;
      totals.set(row.path, (totals.get(row.path) || 0) + row.views);
    }
    return [...totals.entries()]
      .map(([path, views]) => ({ path, views }))
      .sort((a, b) => (b.views - a.views) || a.path.localeCompare(b.path))
      .slice(0, limit);
  }

  async getAnalyticsReferrers(sinceDay, { siteId = null, shareId = null, limit = 20 } = {}) {
    const totals = new Map();
    for (const row of this.referrerDaily.values()) {
      if (row.day < sinceDay) continue;
      if (!this._trafficMatches(row.shareId, { siteId, shareId })) continue;
      totals.set(row.referrer, (totals.get(row.referrer) || 0) + row.views);
    }
    return [...totals.entries()]
      .map(([referrer, views]) => ({ referrer, views }))
      .sort((a, b) => (b.views - a.views) || a.referrer.localeCompare(b.referrer))
      .slice(0, limit);
  }

  async deleteAnalyticsBefore(day) {
    const counts = { paths: 0, referrers: 0, visitors: 0, downloads: 0 };
    for (const [key, row] of this.pathDaily.entries()) {
      if (row.day < day) { this.pathDaily.delete(key); counts.paths += 1; }
    }
    for (const [key, row] of this.referrerDaily.entries()) {
      if (row.day < day) { this.referrerDaily.delete(key); counts.referrers += 1; }
    }
    for (const [key, row] of this.dailyVisitors.entries()) {
      if (row.day < day) { this.dailyVisitors.delete(key); counts.visitors += 1; }
    }
    for (const [shareId, map] of [...this.dailyDownloads.entries()]) {
      for (const [dayKey, count] of [...map.entries()]) {
        if (dayKey < day) { map.delete(dayKey); counts.downloads += 1; }
      }
      if (map.size === 0) this.dailyDownloads.delete(shareId);
    }
    return counts;
  }

  async getSiteDailyViews(sinceDay, limit = 20) {
    const totals = new Map();
    for (const [shareId, map] of this.dailyViews.entries()) {
      const share = this.shares.get(shareId);
      if (!share) continue;
      const site = this.sites.get(share.siteId);
      if (!site || site.status !== 'active') continue;
      let views = 0;
      for (const [day, count] of map.entries()) {
        if (day >= sinceDay) views += count;
      }
      if (views <= 0) continue;
      const existing = totals.get(site.id) || {
        siteId: site.id,
        name: site.name,
        owner: site.owner,
        projectId: site.projectId,
        taskId: site.taskId,
        source: site.source,
        views: 0,
        shares: new Set(),
      };
      existing.views += views;
      existing.shares.add(shareId);
      totals.set(site.id, existing);
    }
    return [...totals.values()]
      .map((row) => ({ ...row, shares: row.shares.size }))
      .sort((a, b) => (b.views - a.views) || a.siteId.localeCompare(b.siteId))
      .slice(0, limit);
  }

  async getShareDailyViews(sinceDay, { siteId = null, limit = 20 } = {}) {
    const rows = [];
    for (const [shareId, map] of this.dailyViews.entries()) {
      const share = this.shares.get(shareId);
      if (!share) continue;
      if (siteId && share.siteId !== siteId) continue;
      const site = this.sites.get(share.siteId);
      if (!site || site.status !== 'active') continue;
      let views = 0;
      for (const [day, count] of map.entries()) {
        if (day >= sinceDay) views += count;
      }
      if (views <= 0) continue;
      rows.push({
        shareId: share.id,
        siteId: share.siteId,
        slug: share.slug || null,
        label: share.label || '',
        viewCount: Number(share.viewCount || 0),
        siteName: site.name,
        views,
      });
    }
    return rows
      .sort((a, b) => (b.views - a.views) || a.shareId.localeCompare(b.shareId))
      .slice(0, limit);
  }

  // --- deploy tokens -----------------------------------------------------
  async createDeployToken(token) {
    if (this.deployTokensByHash.has(token.tokenHash)) {
      const err = new Error('deploy token hash already exists');
      err.code = 'token_taken';
      throw err;
    }
    const row = {
      id: token.id,
      siteId: token.siteId,
      tokenHash: token.tokenHash,
      tokenHint: token.tokenHint || '',
      label: token.label || '',
      createdAt: new Date(),
      expiresAt: token.expiresAt ? new Date(token.expiresAt) : null,
      lastUsedAt: null,
      revokedAt: null,
    };
    this.deployTokens.set(row.id, row);
    this.deployTokensByHash.set(row.tokenHash, row.id);
    return { ...row };
  }

  async listDeployTokens(siteId) {
    return [...this.deployTokens.values()]
      .filter((t) => t.siteId === siteId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => ({ ...t }));
  }

  async getDeployTokenByHash(tokenHash) {
    const id = this.deployTokensByHash.get(tokenHash);
    return id ? { ...this.deployTokens.get(id) } : null;
  }

  async getDeployToken(siteId, tokenId) {
    const row = this.deployTokens.get(tokenId);
    return row && row.siteId === siteId ? { ...row } : null;
  }

  async revokeDeployToken(siteId, tokenId) {
    const row = this.deployTokens.get(tokenId);
    if (!row || row.siteId !== siteId || row.revokedAt) return null;
    row.revokedAt = new Date();
    return { ...row };
  }

  async touchDeployToken(tokenId) {
    const row = this.deployTokens.get(tokenId);
    if (!row) return null;
    row.lastUsedAt = new Date();
    return { ...row };
  }

  async rotateDeployToken(siteId, tokenId, { tokenHash, tokenHint } = {}) {
    const row = this.deployTokens.get(tokenId);
    if (!row || row.siteId !== siteId || row.revokedAt) return null;
    const existingId = this.deployTokensByHash.get(tokenHash);
    if (existingId && existingId !== tokenId) {
      const err = new Error('deploy token hash already exists');
      err.code = 'token_taken';
      throw err;
    }
    if (row.tokenHash) this.deployTokensByHash.delete(row.tokenHash);
    row.tokenHash = tokenHash;
    row.tokenHint = tokenHint || '';
    this.deployTokensByHash.set(tokenHash, tokenId);
    return { ...row };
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

  async listAudit({ limit = 100, action = null, subjectId = null, from = null, to = null, offset = 0, maxLimit = 500 } = {}) {
    const cap = Math.max(1, Number(maxLimit) || 500);
    const max = Math.min(Math.max(Number(limit) || 100, 1), cap);
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const fromMs = from ? new Date(from).getTime() : null;
    const toMs = to ? new Date(to).getTime() : null;
    const filtered = this.auditLog
      .filter((e) => (!action || e.action === action) && (!subjectId || e.subjectId === subjectId))
      .filter((e) => {
        const at = new Date(e.at).getTime();
        if (fromMs !== null && at < fromMs) return false;
        if (toMs !== null && at > toMs) return false;
        return true;
      })
      .slice()
      .reverse();
    return filtered
      .slice(start, start + max)
      .map((e) => ({ ...e, detail: { ...(e.detail || {}) } }));
  }

  async countAudit({ action = null, subjectId = null, from = null, to = null } = {}) {
    const fromMs = from ? new Date(from).getTime() : null;
    const toMs = to ? new Date(to).getTime() : null;
    let total = 0;
    for (const e of this.auditLog) {
      if (action && e.action !== action) continue;
      if (subjectId && e.subjectId !== subjectId) continue;
      const at = new Date(e.at).getTime();
      if (fromMs !== null && at < fromMs) continue;
      if (toMs !== null && at > toMs) continue;
      total += 1;
    }
    return total;
  }

  // --- scoped API tokens ------------------------------------------------
  async createApiToken(row) {
    const now = new Date();
    const record = {
      id: row.id,
      name: row.name || '',
      owner: row.owner || '',
      tokenHash: row.tokenHash,
      tokenHint: row.tokenHint || '',
      scopes: Array.isArray(row.scopes) ? [...row.scopes] : [],
      createdAt: now,
      expiresAt: row.expiresAt ? new Date(row.expiresAt) : null,
      lastUsedAt: null,
      revokedAt: null,
    };
    this.apiTokens.set(record.id, record);
    this.apiTokensByHash.set(record.tokenHash, record.id);
    return { ...record, scopes: [...record.scopes] };
  }

  async listApiTokens() {
    return [...this.apiTokens.values()]
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map((row) => ({ ...row, scopes: [...row.scopes] }));
  }

  async getApiToken(id) {
    const row = this.apiTokens.get(id);
    return row ? { ...row, scopes: [...row.scopes] } : null;
  }

  async getApiTokenByHash(tokenHash) {
    const id = this.apiTokensByHash.get(tokenHash);
    const row = id ? this.apiTokens.get(id) : null;
    return row ? { ...row, scopes: [...row.scopes] } : null;
  }

  async revokeApiToken(id) {
    const row = this.apiTokens.get(id);
    if (!row) return null;
    if (!row.revokedAt) row.revokedAt = new Date();
    return { ...row, scopes: [...row.scopes] };
  }

  async rotateApiToken(id, { tokenHash, tokenHint } = {}) {
    const row = this.apiTokens.get(id);
    if (!row) return null;
    this.apiTokensByHash.delete(row.tokenHash);
    row.tokenHash = tokenHash;
    row.tokenHint = tokenHint || '';
    row.lastUsedAt = null;
    this.apiTokensByHash.set(tokenHash, id);
    return { ...row, scopes: [...row.scopes] };
  }

  async touchApiToken(id) {
    const row = this.apiTokens.get(id);
    if (!row) return null;
    row.lastUsedAt = new Date();
    return { ...row, scopes: [...row.scopes] };
  }

  // --- webhooks ----------------------------------------------------------
  async createWebhook(row) {
    const now = new Date();
    const record = {
      id: row.id,
      url: row.url,
      description: row.description || '',
      events: Array.isArray(row.events) ? [...row.events] : ['*'],
      siteIds: Array.isArray(row.siteIds) ? [...row.siteIds] : [],
      secret: row.secret,
      enabled: row.enabled === undefined ? true : Boolean(row.enabled),
      createdAt: now,
      updatedAt: now,
    };
    this.webhooks.set(record.id, record);
    return { ...record, events: [...record.events], siteIds: [...record.siteIds] };
  }

  async getWebhook(id) {
    const row = this.webhooks.get(id);
    return row ? { ...row, events: [...row.events], siteIds: [...(row.siteIds || [])] } : null;
  }

  async listWebhooks() {
    return [...this.webhooks.values()]
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((row) => ({ ...row, events: [...row.events], siteIds: [...(row.siteIds || [])] }));
  }

  async updateWebhook(id, patch = {}) {
    const row = this.webhooks.get(id);
    if (!row) return null;
    for (const key of ['url', 'description', 'secret']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) row[key] = patch[key];
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'events')) {
      row.events = Array.isArray(patch.events) ? [...patch.events] : ['*'];
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'siteIds')) {
      row.siteIds = Array.isArray(patch.siteIds) ? [...patch.siteIds] : [];
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) row.enabled = Boolean(patch.enabled);
    row.updatedAt = new Date();
    return { ...row, events: [...row.events], siteIds: [...(row.siteIds || [])] };
  }

  async deleteWebhook(id) {
    const row = this.webhooks.get(id);
    if (!row) return null;
    this.webhooks.delete(id);
    for (const [deliveryId, delivery] of this.webhookDeliveries.entries()) {
      if (delivery.webhookId === id) this.webhookDeliveries.delete(deliveryId);
    }
    return { ...row, events: [...row.events] };
  }

  async createWebhookDelivery(row) {
    const now = new Date();
    const record = {
      id: row.id,
      webhookId: row.webhookId,
      event: row.event,
      payload: row.payload ?? {},
      status: row.status || 'pending',
      attempts: Number(row.attempts || 0),
      lastStatusCode: row.lastStatusCode === undefined ? null : row.lastStatusCode,
      lastError: row.lastError || '',
      nextAttemptAt: row.nextAttemptAt ? new Date(row.nextAttemptAt) : now,
      createdAt: row.createdAt ? new Date(row.createdAt) : now,
      updatedAt: now,
      deliveredAt: row.deliveredAt ? new Date(row.deliveredAt) : null,
    };
    this.webhookDeliveries.set(record.id, record);
    return { ...record };
  }

  async getWebhookDelivery(id) {
    const row = this.webhookDeliveries.get(id);
    return row ? { ...row } : null;
  }

  async updateWebhookDelivery(id, patch = {}) {
    const row = this.webhookDeliveries.get(id);
    if (!row) return null;
    for (const key of ['status', 'attempts', 'lastStatusCode', 'lastError']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) row[key] = patch[key];
    }
    for (const key of ['nextAttemptAt', 'deliveredAt']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        row[key] = patch[key] ? new Date(patch[key]) : null;
      }
    }
    row.updatedAt = new Date();
    return { ...row };
  }

  async listWebhookDeliveries(webhookId, { limit = 50 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return [...this.webhookDeliveries.values()]
      .filter((row) => row.webhookId === webhookId)
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .slice(0, cap)
      .map((row) => ({ ...row }));
  }

  async listDueWebhookDeliveries(now = new Date(), limit = 20) {
    const nowMs = new Date(now).getTime();
    const cap = Math.min(Math.max(Number(limit) || 20, 1), 100);
    return [...this.webhookDeliveries.values()]
      .filter((row) => row.status === 'pending' && row.nextAttemptAt && new Date(row.nextAttemptAt).getTime() <= nowMs)
      .sort((a, b) => new Date(a.nextAttemptAt).getTime() - new Date(b.nextAttemptAt).getTime() || a.id.localeCompare(b.id))
      .slice(0, cap)
      .map((row) => ({ ...row }));
  }

  async deleteWebhookDeliveriesBefore(cutoff) {
    const cutoffMs = new Date(cutoff).getTime();
    let deleted = 0;
    for (const [id, row] of this.webhookDeliveries.entries()) {
      if (row.status === 'pending') continue;
      if (new Date(row.createdAt).getTime() < cutoffMs) {
        this.webhookDeliveries.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }
}