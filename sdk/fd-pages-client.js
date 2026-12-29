// Zero-dependency client for the fd-pages internal management API. Intended
// for Node 22 services (萬星 / FACET / harness backends) calling fd-pages over
// the cluster-internal Service URL http://fd-pages.fd-prod.svc.cluster.local.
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

  async function request(pathname, { method = 'GET', body, contentType, headers = {} } = {}) {
    const res = await fetchImpl(`${base}${pathname}`, {
      method,
      headers: {
        ...authHeaders,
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

  function siteQuery({ name, spa, ttlHours, label, accessCode, owner, projectId, taskId, source } = {}) {
    return buildQuery({
      name,
      spa: spa ? '1' : undefined,
      ttl_hours: ttlHours,
      label,
      access_code: accessCode,
      owner,
      project_id: projectId,
      task_id: taskId,
      source,
    });
  }

  return {
    uploadSite(zip, options = {}) {
      return request(`/v1/sites${siteQuery(options)}`, {
        method: 'POST',
        body: zip,
        contentType: 'application/zip',
      });
    },

    publish(zip, options = {}) {
      return request(`/v1/publish${siteQuery(options)}`, {
        method: 'POST',
        body: zip,
        contentType: 'application/zip',
      });
    },

    listSites({ owner, projectId, taskId, source } = {}) {
      return request(`/v1/sites${buildQuery({ owner, project_id: projectId, task_id: taskId, source })}`);
    },

    getSite(siteId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}`);
    },

    updateSite(siteId, patch = {}) {
      const body = {};
      for (const key of ['name', 'spa', 'owner', 'projectId', 'taskId', 'source']) {
        if (patch[key] !== undefined) body[key] = patch[key];
      }
      return request(`/v1/sites/${encodeURIComponent(siteId)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
        contentType: 'application/json',
      });
    },

    deleteSite(siteId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}`, { method: 'DELETE' });
    },

    uploadVersion(siteId, zip, { note, spa } = {}) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/versions${buildQuery({
        note,
        spa: spa === undefined ? undefined : (spa ? '1' : '0'),
      })}`, {
        method: 'POST',
        body: zip,
        contentType: 'application/zip',
      });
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

    createShare(siteId, { ttlHours, label, accessCode } = {}) {
      const body = {};
      if (ttlHours !== undefined) body.ttl_hours = ttlHours;
      if (label !== undefined) body.label = label;
      if (accessCode !== undefined) body.access_code = accessCode;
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
      if (patch.accessCode !== undefined) body.access_code = patch.accessCode;
      return request(
        `/v1/sites/${encodeURIComponent(siteId)}/shares/${encodeURIComponent(shareId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(body),
          contentType: 'application/json',
        },
      );
    },

    revokeShare(siteId, shareId) {
      return request(`/v1/sites/${encodeURIComponent(siteId)}/shares/${encodeURIComponent(shareId)}`, {
        method: 'DELETE',
      });
    },

    getDailyViews({ days } = {}) {
      return request(`/v1/analytics/views${buildQuery({ days })}`);
    },

    listAudit({ limit, action, subjectId } = {}) {
      return request(`/v1/audit${buildQuery({ limit, action, subject_id: subjectId })}`);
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

    stats() {
      return request('/v1/stats');
    },

    runGc() {
      return request('/v1/gc', { method: 'POST', body: '{}', contentType: 'application/json' });
    },
  };
}