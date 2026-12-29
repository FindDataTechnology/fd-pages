import crypto from 'node:crypto';

export const newSiteId = () => `sit_${crypto.randomBytes(8).toString('hex')}`;
export const newShareId = () => `sh_${crypto.randomBytes(8).toString('hex')}`;
export const newReportId = () => `rep_${crypto.randomBytes(8).toString('hex')}`;
export const newVersionId = () => `ver_${crypto.randomBytes(8).toString('hex')}`;
export const newDeployTokenId = () => `dpt_${crypto.randomBytes(8).toString('hex')}`;
export const newSiteDomainId = () => `dom_${crypto.randomBytes(8).toString('hex')}`;
export const newApiTokenId = () => `tok_${crypto.randomBytes(8).toString('hex')}`;
export const newApiToken = () => `fda_${crypto.randomBytes(24).toString('base64url')}`;
export const newWebhookId = () => `wh_${crypto.randomBytes(8).toString('hex')}`;
export const newWebhookDeliveryId = () => `whd_${crypto.randomBytes(8).toString('hex')}`;
export const newWebhookSecret = () => `whsec_${crypto.randomBytes(24).toString('base64url')}`;
export const newEventId = () => `evt_${crypto.randomBytes(10).toString('hex')}`;
// 24 random bytes -> 32 URL-safe characters. The token is the only capability
// guarding an unlisted page, so it must stay unguessable.
export const newShareToken = () => crypto.randomBytes(24).toString('base64url');
// Site-scoped deploy tokens are shown once and stored only as a SHA-256 hash.
export const newDeployToken = () => `fdp_${crypto.randomBytes(24).toString('base64url')}`;

const iso = (value) => (value ? new Date(value).toISOString() : null);

export function serializeSite(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    sha256: row.sha256,
    fileCount: Number(row.fileCount ?? 0),
    totalBytes: Number(row.totalBytes ?? 0),
    status: row.status || 'active',
    spa: Boolean(row.spa),
    currentVersion: Number(row.currentVersion ?? 0),
    maxVersions: row.maxVersions === null || row.maxVersions === undefined ? null : Number(row.maxVersions),
    scheduledVersion: row.scheduledVersion === null || row.scheduledVersion === undefined ? null : Number(row.scheduledVersion),
    scheduledActivateAt: iso(row.scheduledActivateAt),
    owner: row.owner || '',
    projectId: row.projectId || '',
    taskId: row.taskId || '',
    source: row.source || '',
    tags: Array.isArray(row.tags) ? row.tags.map((tag) => String(tag)) : [],
    allowIndex: Boolean(row.allowIndex),
    scanStatus: row.scanStatus || 'clean',
    scanFindings: Array.isArray(row.scanFindings) ? row.scanFindings : [],
    scannedAt: iso(row.scannedAt),
    expiresAt: iso(row.expiresAt),
    expired: Boolean(row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()),
    suspended: Boolean(row.suspendedAt),
    suspendedAt: iso(row.suspendedAt),
    suspendReason: row.suspendReason || '',
    redirects: Array.isArray(row.redirects)
      ? row.redirects.map((rule) => ({ from: rule.from, to: rule.to, status: Number(rule.status || 302) }))
      : [],
    headers: Array.isArray(row.headers)
      ? row.headers.map((rule) => ({ source: rule.source, headers: { ...(rule.headers || {}) } }))
      : [],
    createdAt: iso(row.createdAt),
  };
}

export function serializeSiteVersion(row, currentVersion) {
  if (!row) return null;
  return {
    id: row.id,
    siteId: row.siteId,
    version: Number(row.version ?? 0),
    sha256: row.sha256,
    fileCount: Number(row.fileCount ?? 0),
    totalBytes: Number(row.totalBytes ?? 0),
    note: row.note || '',
    spa: row.spa === null || row.spa === undefined ? null : Boolean(row.spa),
    scanStatus: row.scanStatus || 'clean',
    scanFindings: Array.isArray(row.scanFindings) ? row.scanFindings : [],
    scannedAt: iso(row.scannedAt),
    isCurrent: Number(row.version ?? 0) === Number(currentVersion ?? 0),
    createdAt: iso(row.createdAt),
  };
}

export function serializeShare(row, { includeToken = true } = {}) {
  if (!row) return null;
  const viewCount = Number(row.viewCount ?? 0);
  const maxViews = row.maxViews === null || row.maxViews === undefined ? null : Number(row.maxViews);
  const out = {
    id: row.id,
    siteId: row.siteId,
    slug: row.slug || null,
    label: row.label || '',
    title: row.title || '',
    description: row.description || '',
    expiresAt: iso(row.expiresAt),
    revokedAt: iso(row.revokedAt),
    createdAt: iso(row.createdAt),
    viewCount,
    maxViews,
    remainingViews: maxViews === null ? null : Math.max(0, maxViews - viewCount),
    lastViewedAt: iso(row.lastViewedAt),
    hasAccessCode: Boolean(row.accessCodeHash),
    allowedCidrs: Array.isArray(row.allowedCidrs) ? row.allowedCidrs.map((v) => String(v)) : [],
    pinnedVersion: row.pinnedVersion === null || row.pinnedVersion === undefined ? null : Number(row.pinnedVersion),
    startsAt: iso(row.startsAt),
    bannerText: row.bannerText || '',
    allowDownload: Boolean(row.allowDownload),
    downloadCount: Number(row.downloadCount ?? 0),
    maxDownloads: row.maxDownloads === null || row.maxDownloads === undefined ? null : Number(row.maxDownloads),
    remainingDownloads: row.maxDownloads === null || row.maxDownloads === undefined
      ? null
      : Math.max(0, Number(row.maxDownloads) - Number(row.downloadCount ?? 0)),
  };
  if (includeToken) out.token = row.token;
  return out;
}

/**
 * Derived share lifecycle state. Priority: revoked > expired > scheduled >
 * active. Kept in sync with the store list filters (Memory/Pg).
 */
export function shareStateOf(row, nowMs = Date.now()) {
  if (!row) return 'missing';
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt && new Date(row.expiresAt).getTime() <= nowMs) return 'expired';
  if (row.startsAt && new Date(row.startsAt).getTime() > nowMs) return 'scheduled';
  return 'active';
}

export function serializeReport(row) {
  if (!row) return null;
  return {
    id: row.id,
    token: row.token || null,
    siteId: row.siteId || null,
    reason: row.reason,
    detail: row.detail || '',
    contact: row.contact || '',
    status: row.status,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function serializeDeployToken(row, { includeToken = false, token = null } = {}) {
  if (!row) return null;
  const active = !row.revokedAt && (!row.expiresAt || new Date(row.expiresAt).getTime() > Date.now());
  const out = {
    id: row.id,
    siteId: row.siteId,
    label: row.label || '',
    hint: row.tokenHint || '',
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
    lastUsedAt: iso(row.lastUsedAt),
    revokedAt: iso(row.revokedAt),
    active,
  };
  if (includeToken && token) out.token = token;
  return out;
}

export function serializeApiToken(row, { includeToken = false, token = null } = {}) {
  if (!row) return null;
  const active = !row.revokedAt && (!row.expiresAt || new Date(row.expiresAt).getTime() > Date.now());
  const out = {
    id: row.id,
    name: row.name || '',
    owner: row.owner || '',
    hint: row.tokenHint || '',
    scopes: Array.isArray(row.scopes) ? row.scopes.map((scope) => String(scope)) : [],
    active,
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
    lastUsedAt: iso(row.lastUsedAt),
    revokedAt: iso(row.revokedAt),
  };
  if (includeToken && token) out.token = token;
  return out;
}

export function serializeOwnerQuota(row) {
  if (!row) return null;
  return {
    owner: row.owner,
    maxSites: row.maxSites === null || row.maxSites === undefined ? null : Number(row.maxSites),
    maxTotalBytes: row.maxTotalBytes === null || row.maxTotalBytes === undefined ? null : Number(row.maxTotalBytes),
    maxShares: row.maxShares === null || row.maxShares === undefined ? null : Number(row.maxShares),
    updatedAt: iso(row.updatedAt),
  };
}

export function serializeWebhook(row, { includeSecret = false } = {}) {
  if (!row) return null;
  const events = Array.isArray(row.events) ? row.events.map((event) => String(event)) : [];
  const out = {
    id: row.id,
    url: row.url,
    description: row.description || '',
    events,
    enabled: Boolean(row.enabled),
    siteIds: Array.isArray(row.siteIds) ? row.siteIds.map((id) => String(id)) : [],
    secretHint: row.secret ? String(row.secret).slice(-4) : '',
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
  if (includeSecret) out.secret = row.secret || '';
  return out;
}

export function serializeWebhookDelivery(row) {
  if (!row) return null;
  return {
    id: row.id,
    webhookId: row.webhookId,
    event: row.event,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    lastStatusCode: row.lastStatusCode === null || row.lastStatusCode === undefined ? null : Number(row.lastStatusCode),
    lastError: row.lastError || '',
    nextAttemptAt: iso(row.nextAttemptAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    deliveredAt: iso(row.deliveredAt),
    payload: row.payload ?? null,
  };
}

export function activationStatusOf(row) {
  if (!row) return 'pending';
  if (row.activationStatus) return row.activationStatus;
  if (row.tlsStatus === 'active') return 'active';
  const blockers = row.tlsSummary && Array.isArray(row.tlsSummary.blockers) ? row.tlsSummary.blockers : [];
  if (row.tlsStatus === 'edge_activation_required' && blockers.length > 0) return 'blocked';
  return 'pending';
}

export function serializeSiteDomain(row) {
  if (!row) return null;
  const activationStatus = activationStatusOf(row);
  const blockers = activationStatus === 'active'
    ? []
    : (Array.isArray(row.activationBlockers) ? row.activationBlockers.map((v) => String(v)) : []);
  return {
    id: row.id,
    siteId: row.siteId,
    hostname: row.hostname,
    status: row.status || 'pending',
    verified: Boolean(row.verifiedAt),
    verifiedAt: iso(row.verifiedAt),
    lastCheckedAt: iso(row.lastCheckedAt),
    tlsStatus: row.tlsStatus || '',
    tlsCheckedAt: iso(row.tlsCheckedAt),
    tlsSummary: row.tlsSummary ?? null,
    activationStatus,
    activationBlockers: blockers,
    activationUpdatedAt: iso(row.activationUpdatedAt),
    createdAt: iso(row.createdAt),
  };
}
