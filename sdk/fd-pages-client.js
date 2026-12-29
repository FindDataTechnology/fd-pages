// Zero-dependency client for the fd-pages internal management API. Intended
// for Node 22 services (萬星 / FACET / harness backends) calling fd-pages over
// the cluster-internal Service URL http://fd-pages.fd-prod.svc.cluster.local.
import crypto from 'node:crypto';

export function verifyWebhookSignature(secret, timestamp, rawBody, signature) {
  const expected = `sha256=${crypto.createHmac('sha256', String(secret)).update(`${timestamp}.${rawBody}`).digest('hex')}`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export class PagesApiError extends Error {
  constructor(status, code, message) {
    super(message || `fd-pages request failed (${status})`);
    this.name = 'PagesApiError';
    this.status = status;
    this.code = code;
  }
}

function buildQuery(params) {
  const parts = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

export function createPagesClient({ baseUrl, token, fetchImpl = globalThis.fetch } = {}) {
  if (!baseUrl) throw new Error('baseUrl is required');
  if (!token) throw new Error('token is required');
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required');
  const base = String(baseUrl).replace(/\/+$/, '');
  const authHeaders = { Authorization: `Bearer ${token}` };

  async function request(pathname, { method = 'GET', body, contentType, headers = {}, auth = true } = {}) {
    const res = await fetchImpl(`${base}${pathname}`, {
      method,
      headers: {
        ...(auth ? authHeaders : {}),
        ...(contentType ? { 'Content-Type': contentType } : {}),
        ...headers,
      },
      body,
    });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      throw new PagesApiError(
        res.status,
        data?.error?.code || `http_${res.status}`,
        data?.error?.message || text || res.statusText,
      );
    }
    return data;
  }

  function sendUpload(pathname, body, contentType, { base64 = false, auth = true } = {}) {
    if (base64) {
      const encoded = Buffer.isBuffer(body) ? body.toString('base64') : Buffer.from(String(body ?? ''), 'utf8').toString('base64');
      return request(pathname, {
        method: 'POST',
        body: encoded,
        contentType: 'text/plain; charset=utf-8',
        auth,
        headers: {
          'X-FD-Pages-Encoding': 'base64',
          'X-FD-Pages-Content-Type': contentType,
        },
      });
    }
    return request(pathname, { method: 'POST', body, contentType, auth });
  }

  function siteQuery({ name, spa, allowIndex, ttlHours, label, accessCode, maxViews, slug, title, description, owner, projectId, taskId, source, expiresAt, tags, allowDownload, maxDownloads } = {}) {
    return buildQuery({
      name,
      spa: spa ? '1' : undefined,
      allow_index: allowIndex ? '1' : undefined,
      ttl_hours: ttlHours,
      label,
      access_code: accessCode,
      max_views: maxViews,
      allow_download: allowDownload === undefined ? undefined : (allowDownload ? '1' : '0'),
      max_downloads: maxDownloads === null ? 'none' : maxDownloads,
      slug,
      title,
      description,
      owner,
      project_id: projectId,
      task_id: taskId,
      source,
      tags: Array.isArray(tags) ? tags.join(',') : tags,
      expires_at: expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt,
    });
  }

  return {
    uploadSite(zip, options = {}) {
      const { base64 = false, ...queryOptions } = options;
      return sendUpload(`/v1/sites${siteQuery(queryOptions)}`, zip, 'application/zip', { base64 });
    },

    publish(zip, options = {}) {
      const { base64 = false, ...queryOptions } = options;
      return sendUpload(`/v1/publish${siteQuery(queryOptions)}`, zip, 'application/zip', { base64 });
    },

    uploadHtmlSite(html, options = {}) {
      const { base64 = false, ...queryOptions } = options;
      return sendUpload(`/v1/sites${siteQuery(queryOptions)}`, html, 'text/html; charset=utf-8', { base64 });
    },

    publishHtml(html, options = {}) {
      const { base64 = false, ...queryOptions } = options;
      return sendUpload(`/v1/publish${siteQuery(queryOptions)}`, html, 'text/html; charset=utf-8', { base64 });
    },

    preflightZip(zip, { strict } = {}) {
      return request(`/v1/sites/preflight${buildQuery({ strict: strict ? '1' : undefined })}`, {
        method: 'POST',
        body: zip,
        contentType: 'application/zip',
      });
    },

    preflightHtml(html, { strict } = {}) {
      return request(`/v1/sites/preflight${buildQuery({ strict: strict ? '1' : undefined })}`, {
        method: 'POST',
        body: html,
        contentType: 'text/html; charset=utf-8',
      });
    },

    listSites({ owner, projectId, taskId, source, q, tag, sort, suspended, limit, offset } = {}) {
      return request(`/v1/sites${buildQuery({
        owner,
        project_id: projectId,
        task_id: taskId,
        source,
        q,
        tag,
        sort,
        suspended: suspended === undefined ? undefined : (suspended ? '1' : '0'),
        limit,
        offset,
      })}`);
    },

    getSite(siteId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}`);
    },

    updateSite(siteId, patch = {}) {
      const body = {};
      for (const key of ['name', 'spa', 'allowIndex', 'owner', 'projectId', 'taskId', 'source', 'tags', 'redirects', 'headers', 'suspended']) {
        if (patch[key] !== undefined) body[key] = patch[key];
      }
      if (patch.suspendReason !== undefined) body.suspend_reason = patch.suspendReason;
      if (patch.expiresAt !== undefined) {
        body.expires_at = patch.expiresAt instanceof Date ? patch.expiresAt.toISOString() : patch.expiresAt;
      }
      if (patch.maxVersions !== undefined) body.max_versions = patch.maxVersions;
      else if (patch.max_versions !== undefined) body.max_versions = patch.max_versions;
      return request(`/v1/sites/${encodeURIComponent(siteId)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    suspendSite(siteId, { reason } = {}) {
      return this.updateSite(siteId, { suspended: true, ...(reason !== undefined ? { suspendReason: reason } : {}) });
    },

    resumeSite(siteId) {
      return this.updateSite(siteId, { suspended: false });
    },

    deleteSite(siteId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}`, { method: 'DELETE' });
    },

    cloneSite(siteId, { name, version } = {}) {
      const body = {};
      if (name !== undefined) body.name = name;
      if (version !== undefined) body.version = version;
      return request(`/v1/sites/${encodeURIComponent(siteId)}/clone`, {
        method: 'POST',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    uploadVersion(siteId, zip, { note, spa, activate, base64 = false } = {}) {
      return sendUpload(`/v1/sites/${encodeURIComponent(siteId)}/versions${buildQuery({
        note,
        spa: spa === undefined ? undefined : (spa ? '1' : '0'),
        activate: activate === undefined ? undefined : (activate ? '1' : '0'),
      })}`, zip, 'application/zip', { base64 });
    },

    uploadHtmlVersion(siteId, html, { note, spa, activate, base64 = false } = {}) {
      return sendUpload(`/v1/sites/${encodeURIComponent(siteId)}/versions${buildQuery({
        note,
        spa: spa === undefined ? undefined : (spa ? '1' : '0'),
        activate: activate === undefined ? undefined : (activate ? '1' : '0'),
      })}`, html, 'text/html; charset=utf-8', { base64 });
    },

    listDomains(siteId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/domains`);
    },

    addDomain(siteId, hostname) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/domains`, {
        method: 'POST',
        body: JSON.stringify({ hostname }),
        contentType: 'application/json',
      });
    },

    verifyDomain(siteId, domainId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/domains/${encodeURIComponent(domainId)}/verify`, {
        method: 'POST',
        body: '{}',
        contentType: 'application/json',
      });
    },

    checkDomain(siteId, domainId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/domains/${encodeURIComponent(domainId)}/check`, {
        method: 'POST',
        body: '{}',
        contentType: 'application/json',
      });
    },

    getDomain(siteId, domainId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/domains/${encodeURIComponent(domainId)}`);
    },

    activateDomain(siteId, domainId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/domains/${encodeURIComponent(domainId)}/activate`, {
        method: 'POST',
        body: '{}',
        contentType: 'application/json',
      });
    },

    deleteDomain(siteId, domainId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/domains/${encodeURIComponent(domainId)}`, { method: 'DELETE' });
    },

    listAllDomains() {
      return request('/v1/domains');
    },

    scanSite(siteId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/scan`, { method: 'POST', body: '{}', contentType: 'application/json' });
    },

    whoami() {
      return request('/v1/auth/whoami');
    },

    getSiteManifest(siteId, { version } = {}) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/manifest${buildQuery({ version })}`);
    },

    listVersions(siteId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/versions`);
    },

    activateVersion(siteId, version) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/versions/${encodeURIComponent(version)}/activate`, {
        method: 'POST',
        body: '{}',
        contentType: 'application/json',
      });
    },

    deleteVersion(siteId, version) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/versions/${encodeURIComponent(version)}`, {
        method: 'DELETE',
      });
    },

    diffVersions(siteId, { from, to } = {}) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/diff${buildQuery({ from, to })}`);
    },

    createShare(siteId, { ttlHours, label, title, description, accessCode, maxViews, slug, allowedCidrs, pinnedVersion, version, startsAt, bannerText, allowDownload, maxDownloads } = {}) {
      const body = {};
      if (ttlHours !== undefined) body.ttl_hours = ttlHours;
      if (label !== undefined) body.label = label;
      if (title !== undefined) body.title = title;
      if (description !== undefined) body.description = description;
      if (accessCode !== undefined) body.access_code = accessCode;
      if (maxViews !== undefined) body.max_views = maxViews;
      if (slug !== undefined) body.slug = slug;
      if (allowedCidrs !== undefined) body.allowed_cidrs = allowedCidrs;
      if (pinnedVersion !== undefined) body.pinned_version = pinnedVersion;
      else if (version !== undefined) body.pinned_version = version;
      if (startsAt !== undefined) body.starts_at = startsAt instanceof Date ? startsAt.toISOString() : startsAt;
      if (bannerText !== undefined) body.banner_text = bannerText;
      if (allowDownload !== undefined) body.allow_download = allowDownload;
      if (maxDownloads !== undefined) body.max_downloads = maxDownloads;
      return request(`/v1/sites/${encodeURIComponent(siteId)}/shares`, {
        method: 'POST',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    updateShare(siteId, shareId, patch = {}) {
      const body = {};
      if (patch.ttlHours !== undefined) body.ttl_hours = patch.ttlHours;
      if (patch.label !== undefined) body.label = patch.label;
      if (patch.title !== undefined) body.title = patch.title;
      if (patch.description !== undefined) body.description = patch.description;
      if (patch.accessCode !== undefined) body.access_code = patch.accessCode;
      if (patch.maxViews !== undefined) body.max_views = patch.maxViews;
      if (patch.slug !== undefined) body.slug = patch.slug;
      if (patch.allowedCidrs !== undefined) body.allowed_cidrs = patch.allowedCidrs;
      if (patch.pinnedVersion !== undefined) body.pinned_version = patch.pinnedVersion;
      else if (patch.version !== undefined) body.pinned_version = patch.version;
      if (patch.startsAt !== undefined) body.starts_at = patch.startsAt instanceof Date ? patch.startsAt.toISOString() : patch.startsAt;
      if (patch.bannerText !== undefined) body.banner_text = patch.bannerText;
      if (patch.allowDownload !== undefined) body.allow_download = patch.allowDownload;
      if (patch.maxDownloads !== undefined) body.max_downloads = patch.maxDownloads;
      return request(
        `/v1/sites/${encodeURIComponent(siteId)}/shares/${encodeURIComponent(shareId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(body),
          contentType: 'application/json',
        },
      );
    },

    listShares({ status, siteId, owner, projectId, taskId, source, q, limit, offset } = {}) {
      return request(`/v1/shares${buildQuery({
        status,
        site_id: siteId,
        owner,
        project_id: projectId,
        task_id: taskId,
        source,
        q,
        limit,
        offset,
      })}`);
    },

    async exportSharesCsv({ status, siteId, owner, projectId, taskId, source, q, limit } = {}) {
      const query = buildQuery({
        status,
        site_id: siteId,
        owner,
        project_id: projectId,
        task_id: taskId,
        source,
        q,
        limit,
      });
      const res = await fetchImpl(`${base}/v1/shares/export.csv${query}`, { headers: authHeaders });
      const text = await res.text();
      if (!res.ok) {
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
        throw new PagesApiError(
          res.status,
          data?.error?.code || `http_${res.status}`,
          data?.error?.message || text || res.statusText,
        );
      }
      return text;
    },

    batchShares({ action, shareIds, ttlHours, allowedCidrs, pinnedVersion, version, startsAt, bannerText, allowDownload, maxDownloads } = {}) {
      const body = { action, share_ids: shareIds };
      if (ttlHours !== undefined) body.ttl_hours = ttlHours;
      if (allowedCidrs !== undefined) body.allowed_cidrs = allowedCidrs;
      if (pinnedVersion !== undefined) body.pinned_version = pinnedVersion;
      else if (version !== undefined) body.pinned_version = version;
      if (startsAt !== undefined) body.starts_at = startsAt instanceof Date ? startsAt.toISOString() : startsAt;
      if (bannerText !== undefined) body.banner_text = bannerText;
      if (allowDownload !== undefined) body.allow_download = allowDownload;
      if (maxDownloads !== undefined) body.max_downloads = maxDownloads;
      return request('/v1/shares/batch', {
        method: 'POST',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    batchSites({ action, siteIds, expiresAt, tags, reason } = {}) {
      const body = { action, site_ids: siteIds };
      if (expiresAt !== undefined) {
        body.expires_at = expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt;
      }
      if (tags !== undefined) body.tags = tags;
      if (reason !== undefined) body.reason = reason;
      return request('/v1/sites/batch', {
        method: 'POST',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    createDeployToken(siteId, { label, ttlHours } = {}) {
      const body = {};
      if (label !== undefined) body.label = label;
      if (ttlHours !== undefined) body.ttl_hours = ttlHours;
      return request(`/v1/sites/${encodeURIComponent(siteId)}/deploy-tokens`, {
        method: 'POST',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    listDeployTokens(siteId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/deploy-tokens`);
    },

    revokeDeployToken(siteId, tokenId) {
      return request(
        `/v1/sites/${encodeURIComponent(siteId)}/deploy-tokens/${encodeURIComponent(tokenId)}`,
        { method: 'DELETE' },
      );
    },

    rotateDeployToken(siteId, tokenId) {
      return request(
        `/v1/sites/${encodeURIComponent(siteId)}/deploy-tokens/${encodeURIComponent(tokenId)}/rotate`,
        { method: 'POST', body: '{}', contentType: 'application/json' },
      );
    },

    deployZip(token, zip, { note, spa, activate, base64 = false } = {}) {
      const query = buildQuery({
        note,
        spa: spa === undefined ? undefined : (spa ? '1' : '0'),
        activate: activate === undefined ? undefined : (activate ? '1' : '0'),
      });
      return sendUpload(`/deploy/${encodeURIComponent(token)}${query}`, zip, 'application/zip', { base64, auth: false });
    },

    deployHtml(token, html, { note, spa, activate, base64 = false } = {}) {
      const query = buildQuery({
        note,
        spa: spa === undefined ? undefined : (spa ? '1' : '0'),
        activate: activate === undefined ? undefined : (activate ? '1' : '0'),
      });
      return sendUpload(`/deploy/${encodeURIComponent(token)}${query}`, html, 'text/html; charset=utf-8', { base64, auth: false });
    },

    deployGit(token, { provider, repo, ref, subdir, note, spa, activate } = {}) {
      const body = { provider, repo, ref, subdir, note, spa, activate };
      for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
      return request(`/deploy/${encodeURIComponent(token)}/git`, {
        method: 'POST',
        body: JSON.stringify(body),
        contentType: 'application/json',
        auth: false,
      });
    },

    scheduleVersion(siteId, version, activateAt) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/versions/${encodeURIComponent(version)}/schedule`, {
        method: 'POST',
        body: JSON.stringify({ activate_at: activateAt instanceof Date ? activateAt.toISOString() : activateAt }),
        contentType: 'application/json',
      });
    },

    cancelScheduledVersion(siteId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/schedule`, { method: 'DELETE' });
    },

    async exportSite(siteId, { version } = {}) {
      const query = buildQuery({ version });
      const res = await fetchImpl(`${base}/v1/sites/${encodeURIComponent(siteId)}/export${query}`, {
        headers: authHeaders,
      });
      if (!res.ok) {
        const text = await res.text();
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
        throw new PagesApiError(
          res.status,
          data?.error?.code || `http_${res.status}`,
          data?.error?.message || text || res.statusText,
        );
      }
      return Buffer.from(await res.arrayBuffer());
    },

    async exportSiteBackup(siteId) {
      const res = await fetchImpl(`${base}/v1/sites/${encodeURIComponent(siteId)}/backup`, {
        headers: authHeaders,
      });
      if (!res.ok) {
        const text = await res.text();
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
        throw new PagesApiError(
          res.status,
          data?.error?.code || `http_${res.status}`,
          data?.error?.message || text || res.statusText,
        );
      }
      return Buffer.from(await res.arrayBuffer());
    },

    restoreSiteBackup(zip, { name, rename, owner, base64 = false } = {}) {
      const query = buildQuery({
        name,
        rename: rename === undefined ? undefined : (rename ? '1' : '0'),
        owner,
      });
      return sendUpload(`/v1/sites/restore${query}`, zip, 'application/zip', { base64 });
    },

    cloneShare(siteId, shareId, { label, slug, ttlHours } = {}) {
      const body = {};
      if (label !== undefined) body.label = label;
      if (slug !== undefined) body.slug = slug;
      if (ttlHours !== undefined) body.ttl_hours = ttlHours;
      return request(`/v1/sites/${encodeURIComponent(siteId)}/shares/${encodeURIComponent(shareId)}/clone`, {
        method: 'POST',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    rotateShareToken(siteId, shareId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/shares/${encodeURIComponent(shareId)}/rotate-token`, {
        method: 'POST',
        body: '{}',
        contentType: 'application/json',
      });
    },

    meta() {
      return request('/v1/meta');
    },

    revokeShare(siteId, shareId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/shares/${encodeURIComponent(shareId)}`, {
        method: 'DELETE',
      });
    },

    getDailyViews({ days, siteId } = {}) {
      return request(`/v1/analytics/views${buildQuery({ days, site_id: siteId })}`);
    },

    getSiteAnalytics({ days, limit } = {}) {
      return request(`/v1/analytics/sites${buildQuery({ days, limit })}`);
    },

    getShareAnalytics({ days, limit, siteId } = {}) {
      return request(`/v1/analytics/shares${buildQuery({ days, limit, site_id: siteId })}`);
    },

    getAnalyticsOverview({ days, siteId, shareId, limit } = {}) {
      return request(`/v1/analytics/overview${buildQuery({
        days,
        site_id: siteId,
        share_id: shareId,
        limit,
      })}`);
    },

    async exportAnalyticsCsv({ days, siteId, shareId, limit } = {}) {
      const query = buildQuery({ days, site_id: siteId, share_id: shareId, limit, format: 'csv' });
      const res = await fetchImpl(`${base}/v1/analytics/export${query}`, { headers: authHeaders });
      const text = await res.text();
      if (!res.ok) {
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
        throw new PagesApiError(
          res.status,
          data?.error?.code || `http_${res.status}`,
          data?.error?.message || text || res.statusText,
        );
      }
      return text;
    },

    listAudit({ limit, action, subjectId, from, to, offset } = {}) {
      return request(`/v1/audit${buildQuery({ limit, action, subject_id: subjectId, from, to, offset })}`);
    },

    async exportAuditCsv({ limit, action, subjectId, from, to, offset } = {}) {
      const query = buildQuery({ limit, action, subject_id: subjectId, from, to, offset, format: 'csv' });
      const res = await fetchImpl(`${base}/v1/audit/export${query}`, { headers: authHeaders });
      const text = await res.text();
      if (!res.ok) {
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
        throw new PagesApiError(
          res.status,
          data?.error?.code || `http_${res.status}`,
          data?.error?.message || text || res.statusText,
        );
      }
      return text;
    },

    listWebhooks() {
      return request('/v1/webhooks');
    },

    createWebhook({ url, description, events, enabled, secret, siteIds } = {}) {
      const body = { url };
      if (description !== undefined) body.description = description;
      if (events !== undefined) body.events = events;
      if (enabled !== undefined) body.enabled = enabled;
      if (secret !== undefined) body.secret = secret;
      if (siteIds !== undefined) body.site_ids = siteIds;
      return request('/v1/webhooks', {
        method: 'POST',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    getWebhook(webhookId) {
      return request(`/v1/webhooks/${encodeURIComponent(webhookId)}`);
    },

    updateWebhook(webhookId, patch = {}) {
      const body = {};
      for (const key of ['url', 'description', 'events', 'enabled']) {
        if (patch[key] !== undefined) body[key] = patch[key];
      }
      if (patch.siteIds !== undefined) body.site_ids = patch.siteIds;
      return request(`/v1/webhooks/${encodeURIComponent(webhookId)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    deleteWebhook(webhookId) {
      return request(`/v1/webhooks/${encodeURIComponent(webhookId)}`, { method: 'DELETE' });
    },

    rotateWebhookSecret(webhookId) {
      return request(`/v1/webhooks/${encodeURIComponent(webhookId)}/rotate-secret`, {
        method: 'POST',
        body: '{}',
        contentType: 'application/json',
      });
    },

    testWebhook(webhookId) {
      return request(`/v1/webhooks/${encodeURIComponent(webhookId)}/test`, {
        method: 'POST',
        body: '{}',
        contentType: 'application/json',
      });
    },

    listWebhookDeliveries(webhookId, { limit } = {}) {
      return request(`/v1/webhooks/${encodeURIComponent(webhookId)}/deliveries${buildQuery({ limit })}`);
    },

    retryWebhookDelivery(webhookId, deliveryId) {
      return request(
        `/v1/webhooks/${encodeURIComponent(webhookId)}/deliveries/${encodeURIComponent(deliveryId)}/retry`,
        {
          method: 'POST',
          body: '{}',
          contentType: 'application/json',
        },
      );
    },

    listReports(status) {
      return request(`/v1/reports${buildQuery({ status })}`);
    },

    getReport(reportId) {
      return request(`/v1/reports/${encodeURIComponent(reportId)}`);
    },

    updateReport(reportId, status) {
      return request(`/v1/reports/${encodeURIComponent(reportId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
        contentType: 'application/json',
      });
    },

    takedownReport(reportId, { scope = 'share' } = {}) {
      return request(`/v1/reports/${encodeURIComponent(reportId)}/takedown`, {
        method: 'POST',
        body: JSON.stringify({ scope }),
        contentType: 'application/json',
      });
    },

    async exportSitesCsv({ owner, projectId, taskId, source, q, tag, sort, suspended } = {}) {
      const query = buildQuery({
        owner,
        project_id: projectId,
        task_id: taskId,
        source,
        q,
        tag,
        sort,
        suspended: suspended === undefined ? undefined : (suspended ? '1' : '0'),
      });
      const res = await fetchImpl(`${base}/v1/sites/export.csv${query}`, { headers: authHeaders });
      const text = await res.text();
      if (!res.ok) {
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
        throw new PagesApiError(
          res.status,
          data?.error?.code || `http_${res.status}`,
          data?.error?.message || text || res.statusText,
        );
      }
      return text;
    },

    listApiTokens() {
      return request('/v1/tokens');
    },

    createApiToken({ name, scopes, ttlHours, owner } = {}) {
      const body = { name, scopes };
      if (ttlHours !== undefined) body.ttl_hours = ttlHours;
      if (owner !== undefined) body.owner = owner;
      return request('/v1/tokens', {
        method: 'POST',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    getApiToken(tokenId) {
      return request(`/v1/tokens/${encodeURIComponent(tokenId)}`);
    },

    rotateApiToken(tokenId) {
      return request(`/v1/tokens/${encodeURIComponent(tokenId)}/rotate`, {
        method: 'POST',
        body: '{}',
        contentType: 'application/json',
      });
    },

    revokeApiToken(tokenId) {
      return request(`/v1/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' });
    },

    listOwnerQuotas() {
      return request('/v1/quotas');
    },

    getOwnerQuota(owner) {
      return request(`/v1/quotas/${encodeURIComponent(owner)}`);
    },

    setOwnerQuota(owner, quota = {}) {
      const body = {};
      for (const key of ['maxSites', 'maxTotalBytes', 'maxShares']) {
        if (quota[key] !== undefined) body[key.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`)] = quota[key];
      }
      return request(`/v1/quotas/${encodeURIComponent(owner)}`, {
        method: 'PUT',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    deleteOwnerQuota(owner) {
      return request(`/v1/quotas/${encodeURIComponent(owner)}`, { method: 'DELETE' });
    },

    stats() {
      return request('/v1/stats');
    },

    runGc() {
      return request('/v1/gc', { method: 'POST', body: '{}', contentType: 'application/json' });
    },
  };
}