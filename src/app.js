import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import {
  newReportId,
  newShareId,
  newShareToken,
  newSiteId,
  serializeReport,
  serializeShare,
  serializeSite,
} from './store-util.js';
import { createGcRunner } from './gc.js';
import { extractZip, ZipError } from './zip.js';
import {
  contentTypeFor,
  injectBadge,
  isHtmlType,
  parseSiteSegments,
  resolveSiteFile,
  rewriteCssUrls,
  rewriteHtmlUrls,
} from './serve.js';

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const REPORT_STATUSES = new Set(['open', 'reviewed', 'actioned', 'dismissed']);
const ZIP_ERROR_MAP = {
  invalid_zip: [400, 'invalid_zip'],
  bad_entry: [400, 'bad_entry'],
  empty_site: [400, 'empty_site'],
  too_large: [413, 'too_large'],
  too_many_files: [400, 'too_many_files'],
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
};

function escapeHtml(input) {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(html);
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, status, text, contentType, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(text);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, code, message, extraHeaders = {}) {
  return sendJson(res, status, { error: { code, message } }, extraHeaders);
}

function tokenMatches(authHeader, expected) {
  if (!authHeader || typeof authHeader !== 'string') return false;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!m) return false;
  const a = crypto.createHash('sha256').update(m[1]).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function clientIp(req, config) {
  if (config.trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function makeRateLimiter(limit, windowMs) {
  const hits = new Map();
  return function allow(key) {
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) {
      hits.set(key, arr);
      return false;
    }
    arr.push(now);
    hits.set(key, arr);
    if (hits.size > 2000) {
      for (const [k, v] of hits) {
        if (v.every((t) => now - t >= windowMs)) hits.delete(k);
      }
    }
    return true;
  };
}

async function readJsonBody(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'too_large', 'request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', 'request body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_json', 'request body must be a JSON object');
  }
  return parsed;
}

async function saveBodyToFile(req, filePath, maxBytes) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, 'too_large', 'site bundle exceeds size limit');
  }
  let size = 0;
  const hash = crypto.createHash('sha256');
  await pipeline(
    req,
    async function* (source) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > maxBytes) throw new HttpError(413, 'too_large', 'site bundle exceeds size limit');
        hash.update(chunk);
        yield chunk;
      }
    },
    fs.createWriteStream(filePath, { flags: 'wx', mode: 0o600 }),
  );
  return { size, sha256: hash.digest('hex') };
}

function shareUrl(config, token) {
  return `${config.publicBaseUrl}/p/${token}/`;
}

function shareView(config, row) {
  const out = serializeShare(row);
  const active = !row.revokedAt && (!row.expiresAt || new Date(row.expiresAt) > new Date());
  if (active) out.url = shareUrl(config, row.token);
  return out;
}

function validateTtl(value, config) {
  const ttlHours = value === undefined || value === null || value === ''
    ? config.defaultTtlHours
    : Number(value);
  if (!Number.isFinite(ttlHours) || ttlHours < 1 || ttlHours > config.maxTtlHours) {
    throw new HttpError(400, 'invalid_ttl', `ttl_hours must be between 1 and ${config.maxTtlHours}`);
  }
  return Math.floor(ttlHours);
}

function parseSiteMeta(params) {
  const read = (key) => String(params.get(key) || '').trim().slice(0, 120);
  return {
    owner: read('owner'),
    projectId: read('project_id'),
    taskId: read('task_id'),
    source: read('source'),
  };
}

// ---------------------------------------------------------------------------
// Small HTML pages served by the platform itself
// ---------------------------------------------------------------------------
const BASE_STYLE =
  'font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;' +
  'max-width:640px;margin:48px auto;padding:0 20px;color:#111827;background:#fff';

function pageShell(title, body) {
  return (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow,noarchive">' +
    `<title>${escapeHtml(title)}</title></head>` +
    `<body style="${BASE_STYLE}">${body}</body></html>`
  );
}

function notFoundHtml() {
  return pageShell(
    '页面不存在 · 404',
    '<h1 style="font-size:22px;margin:0 0 12px">页面不存在</h1>' +
      '<p style="color:#4b5563">该分享链接无效、已过期或已被撤销。</p>' +
      '<p style="color:#6b7280;font-size:13px">This shared page is unavailable — the link may be invalid, expired, or revoked.</p>',
  );
}

function rootHtml(version) {
  return pageShell(
    'fd-pages · 受控页面分享',
    '<h1 style="font-size:22px;margin:0 0 12px">fd-pages</h1>' +
      '<p style="color:#4b5563">寻数受控页面分享服务。用户通过带令牌的链接访问临时分享的页面，链接默认不可被搜索引擎收录，可随时撤销。</p>' +
      `<p style="color:#9ca3af;font-size:12px">v${escapeHtml(version)}</p>`,
  );
}

function reportHtml(prefillToken) {
  const tokenAttr = escapeHtml(prefillToken || '');
  return pageShell(
    '举报此页面 · Report',
    '<h1 style="font-size:22px;margin:0 0 8px">举报此页面</h1>' +
      '<p style="color:#4b5563;margin-top:0">如果你认为该页面包含违法有害信息、侵权内容或其他不当内容，请告诉我们。我们会在核实后处理。</p>' +
      '<form id="report-form" style="display:flex;flex-direction:column;gap:12px;margin-top:20px">' +
      '<label style="font-size:13px;color:#374151">被举报页面的令牌（自动填写）' +
      `<input id="token" name="token" value="${tokenAttr}" required style="width:100%;padding:8px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;box-sizing:border-box">` +
      '</label>' +
      '<label style="font-size:13px;color:#374151">举报原因' +
      '<select id="reason" name="reason" required style="width:100%;padding:8px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;background:#fff">' +
      '<option value="">请选择</option>' +
      '<option value="违法有害信息">违法有害信息</option>' +
      '<option value="侵权/抄袭">侵权 / 抄袭</option>' +
      '<option value="诈骗/钓鱼">诈骗 / 钓鱼</option>' +
      '<option value="隐私泄露">隐私泄露</option>' +
      '<option value="其他">其他</option>' +
      '</select></label>' +
      '<label style="font-size:13px;color:#374151">补充说明（选填）' +
      '<textarea id="detail" name="detail" rows="4" style="width:100%;padding:8px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;box-sizing:border-box"></textarea>' +
      '</label>' +
      '<label style="font-size:13px;color:#374151">联系方式（选填）' +
      '<input id="contact" name="contact" style="width:100%;padding:8px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;box-sizing:border-box">' +
      '</label>' +
      '<button type="submit" style="padding:10px 16px;border:0;border-radius:6px;background:#111827;color:#fff;font-size:14px;cursor:pointer">提交举报</button>' +
      '<p id="result" style="font-size:13px;color:#4b5563;margin:0"></p>' +
      '</form>' +
      '<script>' +
      'document.getElementById("report-form").addEventListener("submit", async function (e) {' +
      'e.preventDefault(); var out = document.getElementById("result"); out.textContent = "提交中…";' +
      'try { var r = await fetch("/v1/reports", {method: "POST", headers: {"Content-Type": "application/json"},' +
      'body: JSON.stringify({token: document.getElementById("token").value.trim(),' +
      'reason: document.getElementById("reason").value, detail: document.getElementById("detail").value,' +
      'contact: document.getElementById("contact").value})}); var j = await r.json();' +
      'if (r.ok) { out.textContent = "已收到举报，编号 " + j.report.id + "，感谢反馈。"; e.target.reset(); }' +
      'else { out.textContent = "提交失败：" + ((j.error && j.error.message) || r.status); }' +
      '} catch (err) { out.textContent = "提交失败，请稍后重试。"; }' +
      '});' +
      '</script>',
  );
}

// ---------------------------------------------------------------------------

export function createApp({ store, config, logger = console }) {
  const dataDir = path.resolve(config.dataDir);
  const sitesDir = path.join(dataDir, 'sites');
  const tmpDir = path.join(dataDir, 'tmp');
  const reportLimiter = makeRateLimiter(
    config.reportLimitPerWindow ?? 20,
    config.reportWindowMs ?? 10 * 60 * 1000,
  );
  const uploadLimiter = makeRateLimiter(
    config.uploadLimitPerWindow ?? 30,
    config.uploadWindowMs ?? 10 * 60 * 1000,
  );
  const alertWebhookUrl = config.alertWebhookUrl || '';
  const pendingAlerts = new Set();

  async function ensureDirs() {
    await fsp.mkdir(sitesDir, { recursive: true });
    await fsp.mkdir(tmpDir, { recursive: true });
  }

  async function audit(action, subjectType, subjectId, detail = {}) {
    try {
      await store.audit(action, subjectType, subjectId, detail);
    } catch (err) {
      logger.error?.(JSON.stringify({ level: 'error', msg: 'audit write failed', action, error: err.message }));
    }
  }

  // Structured log always fires; when PAGES_ALERT_WEBHOOK_URL is configured a
  // JSON payload with a human-readable `text` field is POSTed (Mattermost /
  // Slack-compatible). Delivery is best-effort and never blocks the API reply.
  function notifyAlert(event, fields, text) {
    logger.log?.(JSON.stringify({ level: 'warn', msg: 'alert', event, ...fields }));
    if (!alertWebhookUrl) return Promise.resolve(false);
    const payload = { service: 'fd-pages', event, text: `[fd-pages] ${text}`, ...fields };
    const pending = (async () => {
      try {
        const res = await fetch(alertWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error(`webhook returned ${res.status}`);
        logger.log?.(JSON.stringify({ level: 'info', msg: 'alert webhook delivered', event }));
        return true;
      } catch (err) {
        logger.error?.(JSON.stringify({
          level: 'error',
          msg: 'alert webhook failed',
          event,
          error: err?.message || String(err),
        }));
        return false;
      }
    })();
    pendingAlerts.add(pending);
    pending.finally(() => pendingAlerts.delete(pending));
    return pending;
  }

  const gc = createGcRunner({ store, config, sitesDir, tmpDir, logger, audit });

  async function ingestSite(req, url) {
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const allowed = new Set(['application/zip', 'application/x-zip-compressed', 'application/octet-stream']);
    if (!allowed.has(contentType)) {
      throw new HttpError(
        415,
        'unsupported_media_type',
        'upload a zip archive with Content-Type: application/zip',
      );
    }
    const ip = clientIp(req, config);
    if (!uploadLimiter(ip)) {
      throw new HttpError(429, 'rate_limited', 'too many uploads from this address, try again later');
    }
    const usageBefore = await store.getUsage();
    if (usageBefore.sites >= config.maxSites) {
      throw new HttpError(429, 'quota_exceeded', 'site count quota exceeded');
    }

    let name = String(url.searchParams.get('name') || 'untitled').trim().slice(0, 120);
    if (!name) name = 'untitled';
    const spa = ['1', 'true'].includes(String(url.searchParams.get('spa') || '').toLowerCase());
    const meta = parseSiteMeta(url.searchParams);

    await ensureDirs();
    const tmpZip = path.join(tmpDir, `upload-${crypto.randomBytes(8).toString('hex')}.zip`);
    let extracted = null;
    let finalDir = null;
    try {
      const { sha256 } = await saveBodyToFile(req, tmpZip, config.maxSiteBytes);
      try {
        extracted = await extractZip(tmpZip, {
          workRoot: tmpDir,
          limits: {
            maxSiteBytes: config.maxSiteBytes,
            maxFiles: config.maxFiles,
            maxFileBytes: config.maxFileBytes,
          },
        });
      } catch (err) {
        if (err instanceof ZipError) {
          const [status, code] = ZIP_ERROR_MAP[err.code] || [400, 'invalid_zip'];
          throw new HttpError(status, code, err.message);
        }
        throw err;
      }

      const { stageDir, tmpBase, fileCount, totalBytes } = extracted;
      const usageAfter = await store.getUsage();
      if (usageAfter.bytes + totalBytes > config.maxTotalBytes) {
        throw new HttpError(429, 'quota_exceeded', 'site storage quota exceeded');
      }
      const siteId = newSiteId();
      finalDir = path.join(sitesDir, siteId);
      await fsp.rename(stageDir, finalDir);
      await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
      extracted = null;

      let row;
      try {
        row = await store.createSite({
          id: siteId,
          name,
          sha256,
          fileCount,
          totalBytes,
          spa,
          ...meta,
        });
      } catch (err) {
        await fsp.rm(finalDir, { recursive: true, force: true }).catch(() => {});
        finalDir = null;
        throw err;
      }
      await audit('site.create', 'site', siteId, { name, fileCount, totalBytes, spa, ...meta });
      return row;
    } catch (err) {
      if (finalDir) await fsp.rm(finalDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      if (extracted) await fsp.rm(extracted.tmpBase, { recursive: true, force: true }).catch(() => {});
      await fsp.unlink(tmpZip).catch(() => {});
    }
  }

  async function handleUpload(req, res, url) {
    const row = await ingestSite(req, url);
    return sendJson(res, 201, { site: serializeSite(row) });
  }

  async function handlePublish(req, res, url) {
    const ttlHours = validateTtl(url.searchParams.get('ttl_hours'), config);
    const label = String(url.searchParams.get('label') || '').trim().slice(0, 120);
    const row = await ingestSite(req, url);
    let shareRow;
    try {
      shareRow = await store.createShare({
        id: newShareId(),
        siteId: row.id,
        token: newShareToken(),
        label,
        expiresAt: new Date(Date.now() + ttlHours * 3600 * 1000),
      });
    } catch (err) {
      await store.deleteSite(row.id).catch(() => {});
      await fsp.rm(path.join(sitesDir, row.id), { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    await audit('share.create', 'share', shareRow.id, { siteId: row.id, ttlHours, label });
    return sendJson(res, 201, {
      site: serializeSite(row),
      share: shareView(config, shareRow),
    });
  }

  async function handlePublic(req, res, method, pathname) {
    if (method !== 'GET' && method !== 'HEAD') {
      return sendError(res, 405, 'method_not_allowed', 'only GET and HEAD are supported', { Allow: 'GET, HEAD' });
    }
    const rawRest = pathname.slice('/p/'.length);
    const slash = rawRest.indexOf('/');
    const token = slash === -1 ? rawRest : rawRest.slice(0, slash);
    const tail = slash === -1 ? '' : rawRest.slice(slash + 1);
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return sendHtml(res, 404, notFoundHtml());

    const share = await store.getShareByToken(token);
    const now = Date.now();
    if (!share || share.revokedAt || (share.expiresAt && new Date(share.expiresAt).getTime() <= now)) {
      return sendHtml(res, 404, notFoundHtml());
    }
    const site = await store.getSite(share.siteId);
    if (!site) return sendHtml(res, 404, notFoundHtml());

    const segments = parseSiteSegments(tail);
    if (!segments) return sendHtml(res, 404, notFoundHtml());

    const siteDir = path.join(sitesDir, site.id);
    let resolved = await resolveSiteFile(siteDir, segments);
    if (!resolved && site.spa) {
      const last = segments[segments.length - 1] || '';
      if (!last.includes('.')) resolved = await resolveSiteFile(siteDir, ['index.html']);
    }
    if (!resolved) {
      let custom404 = null;
      try {
        const buf = await fsp.readFile(path.join(siteDir, '404.html'));
        custom404 = injectBadge(rewriteHtmlUrls(buf.toString('utf8'), token), token);
      } catch { /* no custom 404 page */ }
      return sendHtml(res, 404, custom404 || notFoundHtml());
    }

    const contentType = contentTypeFor(resolved.filePath);
    const stat = resolved.stat;
    const etag = `"${crypto.createHash('sha1').update(`${stat.size}:${stat.mtimeMs}`).digest('base64url')}"`;
    const baseHeaders = {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      ETag: etag,
      ...SECURITY_HEADERS,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, baseHeaders);
      return res.end();
    }

    if (isHtmlType(contentType)) {
      const raw = await fsp.readFile(resolved.filePath);
      const html = injectBadge(rewriteHtmlUrls(raw.toString('utf8'), token), token);
      const body = Buffer.from(html);
      await store.recordView(share.id).catch(() => {});
      res.writeHead(200, { ...baseHeaders, 'Content-Length': body.length });
      return res.end(method === 'HEAD' ? undefined : body);
    }
    if (contentType.startsWith('text/css')) {
      const raw = await fsp.readFile(resolved.filePath);
      const body = Buffer.from(rewriteCssUrls(raw.toString('utf8'), token));
      res.writeHead(200, { ...baseHeaders, 'Content-Length': body.length });
      return res.end(method === 'HEAD' ? undefined : body);
    }
    res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
    if (method === 'HEAD') return res.end();
    await pipeline(fs.createReadStream(resolved.filePath), res);
  }

  async function handleReportCreate(req, res) {
    const ip = clientIp(req, config);
    if (!reportLimiter(ip)) {
      return sendError(res, 429, 'rate_limited', 'too many reports from this address, try again later');
    }
    const body = await readJsonBody(req, 16 * 1024);
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const detail = typeof body.detail === 'string' ? body.detail.trim() : '';
    const contact = typeof body.contact === 'string' ? body.contact.trim() : '';
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (!reason || reason.length > 200) {
      throw new HttpError(400, 'invalid_reason', 'reason is required (1-200 chars)');
    }
    if (detail.length > 4000) throw new HttpError(400, 'invalid_detail', 'detail is too long');
    if (contact.length > 200) throw new HttpError(400, 'invalid_contact', 'contact is too long');
    if (token.length > 128) throw new HttpError(400, 'invalid_token', 'token is too long');

    let siteId = null;
    if (token) {
      const share = await store.getShareByToken(token).catch(() => null);
      siteId = share?.siteId || null;
    }
    const row = await store.createReport({
      id: newReportId(),
      token: token || null,
      siteId,
      reason,
      detail,
      contact,
    });
    await audit('report.create', 'report', row.id, { hasToken: Boolean(token), siteId });
    notifyAlert(
      'report.created',
      {
        reportId: row.id,
        siteId,
        reason,
        detail: detail.slice(0, 500),
        contact: contact.slice(0, 200),
        createdAt: new Date(row.createdAt).toISOString(),
      },
      `新举报 ${row.id}：${reason}；站点 ${siteId || '未知'}${detail ? `；详情：${detail.slice(0, 300)}` : ''}`,
    );
    return sendJson(res, 201, {
      report: {
        id: row.id,
        status: row.status,
        createdAt: new Date(row.createdAt).toISOString(),
      },
    });
  }

  async function handleAdmin(req, res, method, pathname, url) {
    if (!tokenMatches(req.headers.authorization, config.apiToken)) {
      return sendError(res, 401, 'unauthorized', 'missing or invalid bearer token', {
        'WWW-Authenticate': 'Bearer',
      });
    }

    if (pathname === '/v1/publish' && method === 'POST') return handlePublish(req, res, url);
    if (pathname === '/v1/sites' && method === 'POST') return handleUpload(req, res, url);
    if (pathname === '/v1/sites' && method === 'GET') {
      const filters = {
        owner: url.searchParams.get('owner') || '',
        projectId: url.searchParams.get('project_id') || '',
        taskId: url.searchParams.get('task_id') || '',
        source: url.searchParams.get('source') || '',
      };
      const sites = await store.listSites(filters);
      const out = [];
      for (const s of sites) {
        const shares = await store.listShares(s.id);
        out.push({
          ...serializeSite(s),
          shares: shares.filter((sh) => !sh.revokedAt).map((sh) => shareView(config, sh)),
        });
      }
      return sendJson(res, 200, { sites: out });
    }
    if (pathname === '/v1/stats' && method === 'GET') {
      const stats = await store.getStats();
      return sendJson(res, 200, {
        sites: stats.sites,
        bytes: stats.bytes,
        limits: {
          sites: config.maxSites,
          bytes: config.maxTotalBytes,
          uploadLimitPerWindow: config.uploadLimitPerWindow,
          uploadWindowMs: config.uploadWindowMs,
        },
        shares: { total: stats.shares, active: stats.activeShares },
        reports: { total: stats.reports, open: stats.openReports },
        gc: {
          intervalMs: config.gcIntervalMs,
          shareRetentionHours: config.gcShareRetentionHours,
          orphanSiteRetentionHours: config.gcOrphanSiteRetentionHours,
          tmpRetentionHours: config.gcTmpRetentionHours,
        },
      });
    }
    if (pathname === '/v1/gc' && method === 'POST') {
      const result = await gc.runOnce();
      await audit('admin.gc', 'system', 'gc', result);
      return sendJson(res, 200, { ok: true, result });
    }

    const siteMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (siteMatch && method === 'GET') {
      const site = await store.getSite(siteMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const shares = await store.listShares(site.id);
      return sendJson(res, 200, {
        site: serializeSite(site),
        shares: shares.map((sh) => shareView(config, sh)),
      });
    }
    if (siteMatch && method === 'DELETE') {
      const site = await store.getSite(siteMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      await store.deleteSite(site.id);
      await fsp.rm(path.join(sitesDir, site.id), { recursive: true, force: true }).catch(() => {});
      await audit('site.delete', 'site', site.id, { name: site.name });
      return sendJson(res, 200, { ok: true, id: site.id });
    }

    const sharesMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/shares$/.exec(pathname);
    if (sharesMatch && method === 'POST') {
      const site = await store.getSite(sharesMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const body = await readJsonBody(req, 8 * 1024);
      const ttlHours = validateTtl(body.ttl_hours, config);
      const label = typeof body.label === 'string' ? body.label.trim().slice(0, 120) : '';
      const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000);
      const row = await store.createShare({
        id: newShareId(),
        siteId: site.id,
        token: newShareToken(),
        label,
        expiresAt,
      });
      await audit('share.create', 'share', row.id, { siteId: site.id, ttlHours, label });
      return sendJson(res, 201, { share: shareView(config, row) });
    }

    const shareDeleteMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/shares\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (shareDeleteMatch && method === 'DELETE') {
      const row = await store.revokeShare(shareDeleteMatch[1], shareDeleteMatch[2]);
      if (!row) return sendError(res, 404, 'share_not_found', 'active share not found');
      await audit('share.revoke', 'share', row.id, { siteId: row.siteId });
      return sendJson(res, 200, { ok: true, share: shareView(config, row) });
    }

    if (pathname === '/v1/reports' && method === 'GET') {
      const rawStatus = url.searchParams.get('status');
      if (rawStatus && !REPORT_STATUSES.has(rawStatus)) {
        throw new HttpError(400, 'invalid_status', 'unknown report status');
      }
      const rows = await store.listReports(rawStatus || null);
      return sendJson(res, 200, { reports: rows.map(serializeReport) });
    }

    const reportMatch = /^\/v1\/reports\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (reportMatch && method === 'GET') {
      const row = await store.getReport(reportMatch[1]);
      if (!row) return sendError(res, 404, 'report_not_found', 'report not found');
      return sendJson(res, 200, { report: serializeReport(row) });
    }
    if (reportMatch && method === 'PATCH') {
      const body = await readJsonBody(req, 8 * 1024);
      if (!REPORT_STATUSES.has(body.status)) {
        throw new HttpError(400, 'invalid_status', 'status must be one of open, reviewed, actioned, dismissed');
      }
      const row = await store.updateReportStatus(reportMatch[1], body.status);
      if (!row) return sendError(res, 404, 'report_not_found', 'report not found');
      await audit('report.update', 'report', row.id, { status: row.status });
      return sendJson(res, 200, { report: serializeReport(row) });
    }

    const takedownMatch = /^\/v1\/reports\/([A-Za-z0-9_]+)\/takedown$/.exec(pathname);
    if (takedownMatch && method === 'POST') {
      const report = await store.getReport(takedownMatch[1]);
      if (!report) return sendError(res, 404, 'report_not_found', 'report not found');
      const body = await readJsonBody(req, 8 * 1024);
      const scope = body.scope === undefined ? 'share' : body.scope;
      if (scope !== 'share' && scope !== 'site') {
        throw new HttpError(400, 'invalid_scope', 'scope must be share or site');
      }
      const linkedShare = report.token ? await store.getShareByToken(report.token) : null;
      let target;
      if (scope === 'share') {
        if (!linkedShare) throw new HttpError(409, 'no_target', 'report is not linked to a share');
        const revokedRow = linkedShare.revokedAt
          ? null
          : await store.revokeShare(linkedShare.siteId, linkedShare.id);
        if (revokedRow) {
          await audit('share.revoke', 'share', linkedShare.id, {
            siteId: linkedShare.siteId,
            reportId: report.id,
          });
        }
        target = {
          scope: 'share',
          siteId: linkedShare.siteId,
          shareId: linkedShare.id,
          revoked: Boolean(revokedRow),
          alreadyRevoked: !revokedRow,
        };
      } else {
        const siteId = report.siteId || linkedShare?.siteId || null;
        if (!siteId) throw new HttpError(409, 'no_target', 'report is not linked to a site');
        const site = await store.getSite(siteId);
        if (!site) throw new HttpError(409, 'no_target', 'linked site no longer exists');
        await store.deleteSite(site.id);
        await fsp.rm(path.join(sitesDir, site.id), { recursive: true, force: true }).catch(() => {});
        await audit('site.delete', 'site', site.id, {
          name: site.name,
          reportId: report.id,
          reason: 'report_takedown',
        });
        target = { scope: 'site', siteId: site.id, deleted: true };
      }
      const updated = await store.updateReportStatus(report.id, 'actioned');
      await audit('report.takedown', 'report', report.id, { scope, ...target });
      notifyAlert(
        'report.takedown',
        { reportId: report.id, siteId: target.siteId || null, scope },
        `已处置举报 ${report.id}（范围：${scope}，站点：${target.siteId || '-'}）`,
      );
      return sendJson(res, 200, { ok: true, report: serializeReport(updated), target });
    }

    return sendError(res, 404, 'not_found', 'unknown API route');
  }

  async function handler(req, res) {
    const started = Date.now();
    let pathname = '/';
    try {
      const method = (req.method || 'GET').toUpperCase();
      let url;
      try {
        url = new URL(req.url || '/', 'http://fd-pages.internal');
      } catch {
        return sendError(res, 400, 'bad_request', 'malformed URL');
      }
      pathname = url.pathname;

      if ((pathname === '/healthz' || pathname === '/readyz') && method === 'GET') {
        try {
          await store.health();
          return sendJson(res, 200, { ok: true, service: 'fd-pages', version: config.version });
        } catch {
          return sendJson(res, 503, { ok: false, service: 'fd-pages', error: 'database_unavailable' });
        }
      }
      if (pathname === '/robots.txt' && method === 'GET') {
        return sendText(res, 200, 'User-agent: *\nDisallow: /\n', 'text/plain; charset=utf-8', {
          'Cache-Control': 'public, max-age=3600',
        });
      }
      if ((pathname === '/' || pathname === '/index.html') && method === 'GET') {
        return sendHtml(res, 200, rootHtml(config.version));
      }
      if (pathname === '/report' && method === 'GET') {
        return sendHtml(res, 200, reportHtml(url.searchParams.get('token') || ''));
      }
      if (pathname.startsWith('/p/')) return await handlePublic(req, res, method, pathname);

      if (pathname === '/v1/reports' && method === 'POST') return await handleReportCreate(req, res);
      if (pathname.startsWith('/v1/')) return await handleAdmin(req, res, method, pathname, url);

      return sendError(res, 404, 'not_found', 'not found');
    } catch (err) {
      if (err instanceof HttpError) {
        return sendError(res, err.status, err.code, err.message);
      }
      logger.error?.(JSON.stringify({
        level: 'error',
        msg: 'unhandled request error',
        method: req.method,
        path: pathname.replace(/^\/p\/[^/]+/, '/p/***'),
        error: err?.stack || String(err),
      }));
      if (!res.headersSent) return sendError(res, 500, 'internal', 'internal server error');
      try { res.end(); } catch { /* ignore */ }
    } finally {
      logger.log?.(JSON.stringify({
        level: 'info',
        msg: 'request',
        method: req.method,
        path: pathname.replace(/^\/p\/[^/]+/, '/p/***'),
        status: res.statusCode,
        ms: Date.now() - started,
      }));
    }
  }

  return { handler, gc };
}