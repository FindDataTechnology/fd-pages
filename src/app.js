import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { pipeline } from 'node:stream/promises';
import { domainToASCII } from 'node:url';

import {
  activationStatusOf,
  newApiToken,
  newApiTokenId,
  newDeployToken,
  newDeployTokenId,
  newReportId,
  newShareId,
  newShareToken,
  newSiteDomainId,
  newSiteId,
  newVersionId,
  newWebhookId,
  newWebhookSecret,
  serializeApiToken,
  serializeDeployToken,
  serializeOwnerQuota,
  serializeReport,
  serializeShare,
  serializeSite,
  serializeSiteDomain,
  serializeSiteVersion,
  serializeWebhook,
  serializeWebhookDelivery,
  shareStateOf,
} from './store-util.js';
import {
  ApiTokenError,
  hasApiScopes,
  normalizeApiTokenScopes,
  requiredScopesFor,
} from './api-tokens.js';
import {
  AccessPolicyError,
  MAX_ALLOWED_CIDRS,
  clientIpAllowed,
  parseAllowedCidrs,
} from './access-policy.js';
import {
  MAX_SITE_TAGS,
  SiteTagError,
  normalizeTagFilter,
  normalizeTags,
  parseTagsFromParams,
} from './site-tags.js';
import {
  MAX_WEBHOOK_EVENTS,
  MAX_WEBHOOK_SITE_IDS,
  WEBHOOK_EVENTS,
  WebhookConfigError,
  createWebhookDispatcher,
  normalizeWebhookEvents,
  normalizeWebhookSiteIds,
} from './webhooks.js';
import { adminConsoleHtml } from './admin-console.js';
import { createRequestMetrics } from './metrics.js';
import { hashAccessCode, parseCookies, safeEqual, unlockCookie, verifyAccessCode } from './access-code.js';
import { createGcRunner } from './gc.js';
import { createScheduleRunner } from './schedule-runner.js';
import { extractZip, ZipError } from './zip.js';
import { buildStoredZip } from './zip-export.js';
import {
  BackupError,
  buildBackupManifest,
  nextRestoredName,
  readAndVerifyBackupZip,
  writeBackupZip,
} from './site-backup.js';
import {
  MAX_HEADER_RULES,
  MAX_REDIRECTS,
  SiteRuleError,
  normalizeHeaders,
  normalizeRedirects,
  resolveHeaderRules,
  resolveRedirect,
} from './site-rules.js';
import { analyzeSiteDir } from './preflight.js';
import { diffVersionDirs } from './version-diff.js';
import { runDomainActivationChecks } from './domain-activation.js';
import { buildSiteManifest } from './site-manifest.js';
import { scanSiteDir, summarizeScanFindings } from './content-scan.js';
import QRCode from 'qrcode';
import {
  contentTypeFor,
  injectBadge,
  injectBanner,
  injectPreviewMeta,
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
const SHARE_STATUSES = new Set(['active', 'scheduled', 'expired', 'revoked']);
const MAX_SHARE_MAX_VIEWS = 1_000_000;
const MAX_SHARE_MAX_DOWNLOADS = 1_000_000;
const MAX_BANNER_TEXT_LENGTH = 200;
const MAX_SITE_VERSION_LIMIT = 100;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;
const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{3,128}$/;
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

function parseRangeHeader(header, size) {
  if (!header || typeof header !== 'string') return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return null;
  const spec = trimmed.slice(6);
  if (spec.includes(',')) return null; // multi-range unsupported: serve full content
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m || (!m[1] && !m[2])) return { invalid: true };
  const [, startStr, endStr] = m;
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix) || suffix <= 0) return { invalid: true };
    if (size <= 0) return { invalid: true };
    if (suffix >= size) return { start: 0, end: size - 1 };
    return { start: size - suffix, end: size - 1 };
  }
  const start = Number(startStr);
  if (!Number.isInteger(start) || start < 0 || start >= size) return { invalid: true };
  let end = endStr ? Number(endStr) : size - 1;
  if (!Number.isInteger(end) || end < start) return { invalid: true };
  if (end >= size) end = size - 1;
  return { start, end };
}

function routeGroupFor(pathname) {
  if (pathname === '/healthz' || pathname === '/readyz' || pathname === '/metrics'
    || pathname === '/' || pathname === '/index.html' || pathname === '/robots.txt') return 'system';
  if (pathname === '/admin' || pathname === '/admin/' || pathname.startsWith('/v1/')) return 'admin';
  if (pathname.startsWith('/deploy/')) return 'deploy';
  if (pathname.startsWith('/p/')) return 'public';
  if (pathname === '/report') return 'report';
  return 'other';
}

function metricsText(stats, gcStatus, uptimeSeconds, extras = {}) {
  const lines = [];
  const metric = (name, type, help, value) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
    const num = Number(value);
    lines.push(`${name} ${Number.isFinite(num) ? num : 0}`);
  };
  metric('fd_pages_sites', 'gauge', 'Total number of published sites.', stats.sites);
  metric('fd_pages_bytes', 'gauge', 'Total bytes stored for active site versions.', stats.bytes);
  metric('fd_pages_site_versions', 'gauge', 'Total number of stored site versions.', stats.versions);
  metric('fd_pages_shares_active', 'gauge', 'Number of active (non-revoked, unexpired) shares.', stats.activeShares);
  metric('fd_pages_shares_total', 'gauge', 'Total number of share records.', stats.shares);
  metric('fd_pages_share_downloads_total', 'gauge', 'Total number of package downloads across shares.', stats.downloads || 0);
  metric('fd_pages_reports_open', 'gauge', 'Number of open abuse reports.', stats.openReports);
  metric('fd_pages_reports_total', 'gauge', 'Total number of abuse reports.', stats.reports);
  metric('fd_pages_views_today', 'gauge', 'Share page views recorded today (UTC).', stats.viewsToday);
  metric('fd_pages_uptime_seconds', 'gauge', 'Process uptime in seconds.', uptimeSeconds);
  metric(
    'fd_pages_gc_last_run_timestamp_seconds',
    'gauge',
    'Unix timestamp of the last completed GC run (0 if never).',
    gcStatus?.at ? Math.floor(new Date(gcStatus.at).getTime() / 1000) : 0,
  );
  metric('fd_pages_gc_deleted_shares_total', 'gauge', 'Shares deleted during the last GC run.', gcStatus?.sharesDeleted ?? 0);
  metric('fd_pages_gc_deleted_sites_total', 'gauge', 'Orphan sites deleted during the last GC run.', gcStatus?.sitesDeleted ?? 0);
  metric('fd_pages_gc_deleted_tmp_entries_total', 'gauge', 'Stale temp entries deleted during the last GC run.', gcStatus?.tmpRemoved ?? 0);
  metric('fd_pages_scheduled_activations_pending', 'gauge', 'Active sites with a scheduled version activation pending.', stats.scheduledPending ?? 0);
  metric('fd_pages_scheduled_activations_overdue', 'gauge', 'Scheduled activations whose activate time has passed and are still pending.', stats.scheduledOverdue ?? 0);
  metric('fd_pages_scheduled_activations_oldest_overdue_seconds', 'gauge', 'Age in seconds of the oldest overdue scheduled activation (0 if none).', stats.scheduledOldestOverdueSeconds ?? 0);
  metric('fd_pages_webhook_deliveries_pending', 'gauge', 'Webhook deliveries currently pending.', stats.webhookPending ?? 0);
  metric('fd_pages_webhook_deliveries_oldest_pending_seconds', 'gauge', 'Age in seconds of the oldest pending webhook delivery (0 if none).', stats.webhookOldestPendingSeconds ?? 0);
  metric('fd_pages_webhook_deliveries_failed_recent_24h', 'gauge', 'Webhook deliveries that reached failed status in the last 24 hours.', stats.webhookFailedRecent ?? 0);
  metric('fd_pages_custom_domains_active', 'gauge', 'Custom domains verified and activated for HTTPS.', stats.activeDomains ?? 0);
  metric('fd_pages_storage_quota_bytes', 'gauge', 'Configured total site storage quota in bytes.', extras.storageQuotaBytes ?? 0);
  metric('fd_pages_data_fs_free_bytes', 'gauge', 'Free bytes on the filesystem holding the data directory (-1 if unavailable).', extras.fsFreeBytes ?? -1);
  metric('fd_pages_data_fs_total_bytes', 'gauge', 'Total bytes on the filesystem holding the data directory (-1 if unavailable).', extras.fsTotalBytes ?? -1);
  if (extras.requestMetrics) lines.push(...extras.requestMetrics.render());
  return `${lines.join('\n')}\n`;
}

function tokenMatches(authHeader, expected) {
  if (!authHeader || typeof authHeader !== 'string') return false;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!m) return false;
  const a = crypto.createHash('sha256').update(m[1]).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function bearerToken(authHeader) {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return m ? m[1].trim() : null;
}

function edgeTokenMatches(presented, expected) {
  if (!presented || !expected || typeof presented !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(presented.trim()).digest();
  const b = crypto.createHash('sha256').update(expected.trim()).digest();
  return crypto.timingSafeEqual(a, b);
}

// Strict hostname parser for the edge authorization endpoint: no scheme, port,
// path, wildcard, whitespace or single-label hosts.
function normalizeEdgeAskHostname(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  if (/[\s/\\?#@:*]/.test(value)) return null;
  while (value.endsWith('.')) value = value.slice(0, -1);
  if (!value || value.startsWith('.') || value.includes('..')) return null;
  const ascii = domainToASCII(value);
  if (!ascii || ascii.length > 253) return null;
  const labels = ascii.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!label || label.length > 63) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  }
  if (net.isIP(ascii)) return null;
  if (ascii === 'localhost' || ascii.endsWith('.localhost')) return null;
  return ascii;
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

async function saveStreamToFile(stream, filePath, maxBytes, { base64 = false } = {}) {
  let size = 0;
  const hash = crypto.createHash('sha256');
  function decodePart(text) {
    if (!text) return null;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || (text.length % 4 !== 0)) {
      throw new HttpError(400, 'invalid_base64', 'request body is not valid base64');
    }
    const buf = Buffer.from(text, 'base64');
    size += buf.length;
    if (size > maxBytes) throw new HttpError(413, 'too_large', 'decoded upload exceeds size limit');
    hash.update(buf);
    return buf;
  }
  await pipeline(
    stream,
    async function* (source) {
      if (!base64) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > maxBytes) throw new HttpError(413, 'too_large', 'site bundle exceeds size limit');
          hash.update(chunk);
          yield chunk;
        }
        return;
      }
      let pending = '';
      for await (const chunk of source) {
        pending += chunk.toString('ascii').replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/=]*$/.test(pending)) {
          throw new HttpError(400, 'invalid_base64', 'request body is not valid base64');
        }
        const take = pending.length - (pending.length % 4);
        if (take >= 4) {
          const part = pending.slice(0, take);
          pending = pending.slice(take);
          const buf = decodePart(part);
          if (buf) yield buf;
        }
      }
      if (pending) {
        const buf = decodePart(pending);
        if (buf) yield buf;
      }
    },
    fs.createWriteStream(filePath, { flags: 'wx', mode: 0o600 }),
  );
  return { size, sha256: hash.digest('hex') };
}

function normalizeHostnameInput(raw) {
  let value = String(raw || '').trim().toLowerCase();
  if (!value) return null;
  if (value.includes('://') || value.includes('/') || value.includes('?') || value.includes('#') || value.includes('@')) return null;
  if (value.includes(':')) {
    // Allow a trailing :port only for convenience; stored hostnames never include it.
    const idx = value.lastIndexOf(':');
    const port = value.slice(idx + 1);
    if (/^\d+$/.test(port)) value = value.slice(0, idx);
    else return null;
  }
  if (value.endsWith('.')) value = value.slice(0, -1);
  const ascii = domainToASCII(value);
  if (!ascii || ascii.length > 253) return null;
  const labels = ascii.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!label || label.length > 63) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  }
  if (net.isIP(ascii)) return null;
  if (ascii === 'localhost' || ascii.endsWith('.localhost')) return null;
  return ascii;
}

function hostnameFromHostHeader(rawHeader) {
  const first = String(rawHeader || '').split(',')[0].trim().toLowerCase();
  if (!first) return '';
  // IPv6 literals in Host headers are bracketed: [::1]:8080
  if (first.startsWith('[')) {
    const end = first.indexOf(']');
    return end === -1 ? '' : first.slice(1, end);
  }
  const idx = first.lastIndexOf(':');
  if (idx !== -1 && /^\d+$/.test(first.slice(idx + 1))) return first.slice(0, idx);
  return first;
}

function shareUrl(config, token, slug = null) {
  return `${config.publicBaseUrl}/p/${slug || token}/`;
}

function shareView(config, row, nowMs = Date.now()) {
  const out = serializeShare(row);
  out.status = shareStateOf(row, nowMs);
  const active = !row.revokedAt && (!row.expiresAt || new Date(row.expiresAt).getTime() > nowMs);
  if (active) {
    out.url = shareUrl(config, row.token, row.slug);
    if (row.allowDownload) out.downloadUrl = `${out.url}download`;
  }
  return out;
}

function deployTokenView(config, row, { token = null } = {}) {
  const out = serializeDeployToken(row, { includeToken: Boolean(token), token });
  if (token) out.deployUrl = `${config.publicBaseUrl}/deploy/${token}`;
  return out;
}

function domainTlsStatusOf(row) {
  if (!row || row.status !== 'active' || !row.verifiedAt) return 'pending_domain_verification';
  if (row.tlsStatus === 'active') return 'active';
  return 'edge_activation_required';
}

function siteDomainView(config, row) {
  const out = serializeSiteDomain(row);
  const tlsStatus = domainTlsStatusOf(row);
  const activationStatus = activationStatusOf(row);
  const summary = row.tlsSummary && typeof row.tlsSummary === 'object' ? row.tlsSummary : null;
  const summaryBlockers = Array.isArray(summary?.blockers) ? summary.blockers.map((v) => String(v)) : [];
  const storedBlockers = Array.isArray(row.activationBlockers) ? row.activationBlockers.map((v) => String(v)) : [];
  let activationBlockers;
  if (activationStatus === 'active') activationBlockers = [];
  else if (storedBlockers.length > 0) activationBlockers = storedBlockers;
  else if (activationStatus === 'blocked') activationBlockers = summaryBlockers;
  else activationBlockers = [];
  out.domainId = row.id;
  out.verification = {
    txtName: `_fd-pages-verify.${row.hostname}`,
    txtValue: `fd-pages-verify=${row.verificationToken}`,
    cnameName: row.hostname,
    cnameTarget: config.customDomainCnameTarget,
    edgeIps: Array.isArray(config.customDomainEdgeIps) ? [...config.customDomainEdgeIps] : [],
  };
  out.url = row.status === 'active' ? `https://${row.hostname}/` : null;
  out.tlsStatus = tlsStatus;
  out.activationStatus = activationStatus;
  out.activationBlockers = activationBlockers;
  out.activated = activationStatus === 'active' && tlsStatus === 'active';
  const blockers = tlsStatus === 'active' ? [] : (activationBlockers.length > 0 ? activationBlockers : summaryBlockers);
  let note;
  if (tlsStatus === 'active') {
    note = 'Activation passed: DNS points at the platform entry, the edge certificate is valid for this hostname and the Host route serves platform responses.';
  } else if (tlsStatus === 'edge_activation_required') {
    note = blockers.length > 0
      ? `DNS ownership verified. Activation is blocked by: ${blockers.join(', ')}.`
      : 'DNS ownership verified. Point its CNAME at the target (or A at the edge IPs) above, then trigger activation so the platform edge can authorize and issue HTTPS for this hostname.';
  } else {
    note = 'Verify DNS ownership first; TLS activation happens after the domain becomes active.';
  }
  out.tls = {
    mode: 'platform_edge',
    status: tlsStatus,
    checkedAt: out.tlsCheckedAt,
    blockers,
    summary,
    note,
  };
  return out;
}

function isSiteExpired(site, nowMs = Date.now()) {
  return Boolean(site && site.expiresAt && new Date(site.expiresAt).getTime() <= nowMs);
}

const MAX_SUSPEND_REASON = 300;

function isSiteSuspended(site) {
  return Boolean(site && site.suspendedAt);
}

function parseSuspendedFilter(raw) {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const v = String(raw).toLowerCase();
  if (['1', 'true', 'yes'].includes(v)) return true;
  if (['0', 'false', 'no'].includes(v)) return false;
  throw new HttpError(400, 'invalid_suspended', 'suspended must be 1 or 0');
}

function parseSiteExpiresAt(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_expires_at', 'expires_at must be an ISO date string or null');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, 'invalid_expires_at', 'expires_at must be a valid ISO date string or null');
  }
  return date;
}

function parsePreviewText(value, field, maxLen) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new HttpError(400, `invalid_${field}`, `${field} must be a string`);
  }
  const text = value.trim();
  if (text.length > maxLen) {
    throw new HttpError(400, `invalid_${field}`, `${field} must be at most ${maxLen} characters`);
  }
  return text;
}

function hashDeployToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function parseSlug(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_slug', 'slug must be a string (3-48 lowercase letters, digits or hyphens)');
  }
  const slug = value.trim();
  if (!SLUG_RE.test(slug)) {
    throw new HttpError(400, 'invalid_slug', 'slug must be 3-48 lowercase letters, digits or hyphens, starting and ending with a letter or digit');
  }
  return slug;
}

async function findShareByIdentifier(store, identifier) {
  const byToken = await store.getShareByToken(identifier);
  if (byToken) return byToken;
  if (SLUG_RE.test(identifier)) return store.getShareBySlug(identifier);
  return null;
}

async function assertSlugAvailable(store, slug, excludeShareId = null) {
  if (!slug) return;
  const bySlug = await store.getShareBySlug(slug);
  if (bySlug && bySlug.id !== excludeShareId) {
    throw new HttpError(409, 'slug_taken', 'slug is already used by another share');
  }
  const byToken = await store.getShareByToken(slug);
  if (byToken && byToken.id !== excludeShareId) {
    throw new HttpError(409, 'slug_taken', 'slug conflicts with an existing share token');
  }
}

function rethrowSlugConflict(err) {
  if (err && err.code === 'slug_taken') {
    throw new HttpError(409, 'slug_taken', 'slug is already used by another share');
  }
  throw err;
}

function sanitizeFilename(value) {
  const cleaned = String(value || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'site';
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
  let tags;
  try {
    tags = parseTagsFromParams(params);
  } catch (err) {
    if (err instanceof SiteTagError) throw new HttpError(400, err.code, err.message);
    throw err;
  }
  return {
    owner: read('owner'),
    projectId: read('project_id'),
    taskId: read('task_id'),
    source: read('source'),
    tags,
  };
}

function parseAccessCode(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_access_code', 'access_code must be a string (4-64 chars)');
  }
  const code = value.trim();
  if (code.length < 4 || code.length > 64) {
    throw new HttpError(400, 'invalid_access_code', 'access_code must be 4-64 characters');
  }
  return code;
}

function parseMaxViews(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_SHARE_MAX_VIEWS) {
    throw new HttpError(400, 'invalid_max_views', `max_views must be an integer between 1 and ${MAX_SHARE_MAX_VIEWS}, or null to clear`);
  }
  return n;
}

function parseMaxDownloads(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === '' || text === 'none') return null;
    if (!/^\d+$/.test(text)) {
      throw new HttpError(400, 'invalid_max_downloads', `max_downloads must be an integer between 1 and ${MAX_SHARE_MAX_DOWNLOADS}, or null to clear`);
    }
    const n = Number(text);
    if (n < 1 || n > MAX_SHARE_MAX_DOWNLOADS) {
      throw new HttpError(400, 'invalid_max_downloads', `max_downloads must be an integer between 1 and ${MAX_SHARE_MAX_DOWNLOADS}, or null to clear`);
    }
    return n;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_SHARE_MAX_DOWNLOADS) {
    throw new HttpError(400, 'invalid_max_downloads', `max_downloads must be an integer between 1 and ${MAX_SHARE_MAX_DOWNLOADS}, or null to clear`);
  }
  return value;
}

function parseActivateAtInput(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'invalid_activate_at', 'activate_at must be an ISO date string');
  }
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) {
    throw new HttpError(400, 'invalid_activate_at', 'activate_at must be a valid ISO date string');
  }
  return new Date(ms);
}

function parsePinnedVersionInput(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let n = value;
  if (typeof n === 'string') {
    const text = n.trim().toLowerCase();
    if (text === '' || text === 'none') return null;
    if (!/^\d+$/.test(text)) {
      throw new HttpError(400, 'invalid_pinned_version', 'pinned_version must be a positive integer version or null to clear');
    }
    n = Number(text);
  }
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || !Number.isSafeInteger(n)) {
    throw new HttpError(400, 'invalid_pinned_version', 'pinned_version must be a positive integer version or null to clear');
  }
  return n;
}

function parseAllowedCidrsInput(value, config) {
  try {
    return parseAllowedCidrs(value, { max: config.maxAllowedCidrs || MAX_ALLOWED_CIDRS });
  } catch (err) {
    if (err instanceof AccessPolicyError) throw new HttpError(400, err.code, err.message);
    throw err;
  }
}

function shareIsActive(share, nowMs = Date.now()) {
  return Boolean(share) && !share.revokedAt
    && (!share.expiresAt || new Date(share.expiresAt).getTime() > nowMs);
}

// Public visibility additionally requires starts_at (if set) to have arrived.
function shareIsAccessible(share, nowMs = Date.now()) {
  if (!shareIsActive(share, nowMs)) return false;
  return !share.startsAt || new Date(share.startsAt).getTime() <= nowMs;
}

function parseStartsAtInput(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_starts_at', 'starts_at must be an ISO date string or null to clear');
  }
  const text = value.trim();
  if (!text || text.toLowerCase() === 'none') return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) {
    throw new HttpError(400, 'invalid_starts_at', 'starts_at must be a valid ISO date string or null to clear');
  }
  return new Date(ms);
}

function assertStartsBeforeExpiry(startsAt, expiresAt) {
  if (!startsAt || !expiresAt) return;
  if (new Date(startsAt).getTime() >= new Date(expiresAt).getTime()) {
    throw new HttpError(400, 'starts_at_after_expiry', 'starts_at must be earlier than expires_at');
  }
}

function parseBannerTextInput(value) {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_banner_text', 'banner_text must be a string');
  }
  const text = value.trim();
  if (text.length > MAX_BANNER_TEXT_LENGTH) {
    throw new HttpError(400, 'invalid_banner_text', `banner_text must be at most ${MAX_BANNER_TEXT_LENGTH} characters`);
  }
  return text;
}

function parseAllowDownloadInput(value) {
  if (value === undefined) return undefined;
  if (value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && (value === 0 || value === 1)) return value === 1;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['', 'none', 'false', '0', 'off', 'no'].includes(text)) return false;
    if (['true', '1', 'on', 'yes'].includes(text)) return true;
  }
  throw new HttpError(400, 'invalid_allow_download', 'allow_download must be a boolean');
}

function parseMaxVersionsInput(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let n = value;
  if (typeof n === 'string') {
    const text = n.trim().toLowerCase();
    if (text === '' || text === 'none') return null;
    if (!/^\d+$/.test(text)) {
      throw new HttpError(400, 'invalid_max_versions', `max_versions must be an integer between 1 and ${MAX_SITE_VERSION_LIMIT}, or null to inherit the global limit`);
    }
    n = Number(text);
  }
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_SITE_VERSION_LIMIT) {
    throw new HttpError(400, 'invalid_max_versions', `max_versions must be an integer between 1 and ${MAX_SITE_VERSION_LIMIT}, or null to inherit the global limit`);
  }
  return n;
}

function parseAuditTimeRange(params) {
  const parseBound = (raw, endOfDay) => {
    if (raw === null || raw === undefined) return null;
    const text = String(raw).trim();
    if (!text) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      const ms = Date.parse(`${text}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
      if (!Number.isFinite(ms)) throw new HttpError(400, 'invalid_time_range', 'from/to must be valid ISO timestamps or YYYY-MM-DD dates');
      return new Date(ms);
    }
    const ms = Date.parse(text);
    if (!Number.isFinite(ms)) {
      throw new HttpError(400, 'invalid_time_range', 'from/to must be valid ISO timestamps or YYYY-MM-DD dates');
    }
    return new Date(ms);
  };
  const from = parseBound(params.get('from'), false);
  const to = parseBound(params.get('to'), true);
  if (from && to && from.getTime() > to.getTime()) {
    throw new HttpError(400, 'invalid_time_range', 'from must be earlier than or equal to to');
  }
  return { from, to };
}

function parseWebhookSiteIdsInput(value) {
  try {
    return normalizeWebhookSiteIds(value);
  } catch (err) {
    if (err instanceof WebhookConfigError) throw new HttpError(400, err.code, err.message);
    throw err;
  }
}

function analyticsRange(rawDays, defaultDays = 7) {
  const raw = Number(rawDays || defaultDays);
  const days = Number.isFinite(raw) ? Math.min(Math.max(Math.floor(raw), 1), 90) : defaultDays;
  const today = new Date();
  const to = today.toISOString().slice(0, 10);
  const sinceDate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (days - 1)));
  return { days, since: sinceDate.toISOString().slice(0, 10), to, sinceDate };
}

function parseSiteRulePatch(body, patch) {
  for (const field of ['redirects', 'headers']) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    try {
      patch[field] = field === 'redirects' ? normalizeRedirects(body[field]) : normalizeHeaders(body[field]);
    } catch (err) {
      if (err instanceof SiteRuleError) throw new HttpError(400, err.code, err.message);
      throw err;
    }
  }
}

function parseWebhookUrl(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_url', 'url must be an http(s) URL');
  }
  const raw = value.trim();
  if (!raw || raw.length > 1000) {
    throw new HttpError(400, 'invalid_url', 'url must be an http(s) URL up to 1000 characters');
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, 'invalid_url', 'url must be an http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'invalid_url', 'url must use http or https');
  }
  return raw;
}

function parseWebhookDescription(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_description', 'description must be a string');
  return value.trim().slice(0, 200);
}

function parseWebhookEventsInput(value) {
  try {
    return normalizeWebhookEvents(value);
  } catch (err) {
    if (err instanceof WebhookConfigError) throw new HttpError(400, err.code, err.message);
    throw err;
  }
}

function trafficReferrer(refererHeader, hostHeader) {
  if (!refererHeader) return 'direct';
  try {
    const hostname = new URL(String(refererHeader)).hostname.toLowerCase();
    if (!hostname) return 'direct';
    const selfHost = String(hostHeader || '').split(':')[0].toLowerCase();
    if (selfHost && hostname === selfHost) return 'internal';
    return hostname.slice(0, 120);
  } catch {
    return 'direct';
  }
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function buildAnalyticsData(store, url) {
  const { days, since, to } = analyticsRange(url.searchParams.get('days'));
  const siteId = url.searchParams.get('site_id') || null;
  const shareId = url.searchParams.get('share_id') || null;
  const rawLimit = Number(url.searchParams.get('limit') || 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 100) : 10;
  const [viewRows, visitorRows, downloadRows, uniqueVisitors, topPaths, topReferrers] = await Promise.all([
    store.getDailyViews(since, siteId, shareId),
    store.getDailyVisitors(since, { siteId, shareId }),
    store.getDailyDownloads(since, siteId, shareId),
    store.getUniqueVisitors(since, { siteId, shareId }),
    store.getAnalyticsPaths(since, { siteId, shareId, limit }),
    store.getAnalyticsReferrers(since, { siteId, shareId, limit }),
  ]);
  const viewsByDay = new Map(viewRows.map((row) => [row.day, Number(row.views || 0)]));
  const visitorsByDay = new Map(visitorRows.map((row) => [row.day, Number(row.visitors || 0)]));
  const downloadsByDay = new Map(downloadRows.map((row) => [row.day, Number(row.downloads || 0)]));
  const startMs = Date.parse(`${since}T00:00:00Z`);
  const daily = [];
  for (let i = 0; i < days; i += 1) {
    const day = new Date(startMs + i * 86400000).toISOString().slice(0, 10);
    daily.push({
      day,
      views: viewsByDay.get(day) || 0,
      visitors: visitorsByDay.get(day) || 0,
      downloads: downloadsByDay.get(day) || 0,
    });
  }
  const totalViews = daily.reduce((sum, item) => sum + item.views, 0);
  const totalDownloads = daily.reduce((sum, item) => sum + item.downloads, 0);
  return {
    range: { from: since, to, days },
    siteId,
    shareId,
    limit,
    totals: { views: totalViews, uniqueVisitors: Number(uniqueVisitors || 0), downloads: totalDownloads },
    daily,
    topPaths,
    topReferrers,
  };
}

function buildAnalyticsCsv(data) {
  const period = `${data.range.from}..${data.range.to}`;
  const rows = [['section', 'period', 'dimension', 'value']];
  rows.push(['summary', period, 'views', data.totals.views]);
  rows.push(['summary', period, 'unique_visitors', data.totals.uniqueVisitors]);
  rows.push(['summary', period, 'downloads', data.totals.downloads || 0]);
  for (const day of data.daily) {
    rows.push(['daily', day.day, 'views', day.views]);
    rows.push(['daily', day.day, 'unique_visitors', day.visitors]);
    rows.push(['daily', day.day, 'downloads', day.downloads || 0]);
  }
  for (const row of data.topPaths) rows.push(['path', period, row.path, row.views]);
  for (const row of data.topReferrers) rows.push(['referrer', period, row.referrer, row.views]);
  return `${rows.map((row) => row.map(csvCell).join(',')).join('\n')}\n`;
}

function parsePagination(url, { defaultLimit = 50, maxLimit = 200 } = {}) {
  const rawLimit = Number(url.searchParams.get('limit') || defaultLimit);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), maxLimit) : defaultLimit;
  const rawOffset = Number(url.searchParams.get('offset') || 0);
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.floor(rawOffset), 0) : 0;
  return { limit, offset };
}

function siteVersionDir(sitesDir, siteId, version) {
  return path.join(sitesDir, siteId, 'versions', `v${Number(version)}`);
}

// v0.3+ sites store each release under sites/<id>/versions/v<N>; legacy sites
// (currentVersion === 0) still keep files flat under sites/<id>.
function siteContentDir(sitesDir, site) {
  const version = Number(site.currentVersion || 0);
  return version > 0 ? siteVersionDir(sitesDir, site.id, version) : path.join(sitesDir, site.id);
}

async function readTextBody(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'too_large', 'request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function serializeAuditRow(row) {
  return {
    id: Number(row.id),
    at: row.at ? new Date(row.at).toISOString() : null,
    action: row.action,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    detail: row.detail || {},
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

function limitReachedHtml() {
  return pageShell(
    '访问次数已达上限 · 410',
    '<h1 style="font-size:22px;margin:0 0 12px">访问次数已达上限</h1>' +
      '<p style="color:#4b5563">该分享链接已达到设定的最大访问次数。</p>' +
      '<p style="color:#6b7280;font-size:13px">This share has reached its maximum number of views.</p>',
  );
}

function suspendedHtml() {
  return pageShell(
    '站点已暂停访问 · 410',
    '<h1 style="font-size:22px;margin:0 0 12px">站点已暂停访问</h1>' +
      '<p style="color:#4b5563">该站点已被平台暂停对外访问。</p>' +
      '<p style="color:#6b7280;font-size:13px">This site has been suspended and is temporarily unavailable.</p>',
  );
}

function ipBlockedHtml() {
  return pageShell(
    '访问受限 · 403',
    '<h1 style="font-size:22px;margin:0 0 12px">访问受限</h1>' +
      '<p style="color:#4b5563">该分享链接配置了 IP 白名单，当前访问地址不在允许范围内。</p>' +
      '<p style="color:#6b7280;font-size:13px">This share only allows access from specific IP ranges.</p>',
  );
}

function pinnedVersionUnavailableHtml() {
  return pageShell(
    '固定版本不可用 · 410',
    '<h1 style="font-size:22px;margin:0 0 12px">固定版本不可用</h1>' +
      '<p style="color:#4b5563">该分享固定到的站点版本已不存在，请联系分享创建者重新指定版本。</p>' +
      '<p style="color:#6b7280;font-size:13px">The site version pinned by this share is no longer available.</p>',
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

function unlockHtml(token, error = '', bannerText = '', next = '') {
  const action = `/p/${encodeURIComponent(token)}/unlock`;
  const errorBlock = error
    ? `<p style="color:#b91c1c;font-size:13px;margin:0">${escapeHtml(error)}</p>`
    : '<p style="color:#6b7280;font-size:13px;margin:0">该分享已开启访问口令，请输入后继续访问。</p>';
  const nextField = next === 'download' ? '<input type="hidden" name="next" value="download">' : '';
  return injectBanner(pageShell(
    '需要访问口令 · Protected page',
    '<h1 style="font-size:22px;margin:0 0 12px">需要访问口令</h1>' +
      errorBlock +
      `<form method="post" action="${action}" style="display:flex;flex-direction:column;gap:12px;margin-top:20px">` +
      nextField +
      '<label style="font-size:13px;color:#374151">访问口令' +
      '<input name="code" type="password" required autofocus autocomplete="off" style="width:100%;padding:8px;border:1px solid #d1d5db;border-radius:6px;font-size:14px;box-sizing:border-box">' +
      '</label>' +
      '<button type="submit" style="padding:10px 16px;border:0;border-radius:6px;background:#111827;color:#fff;font-size:14px;cursor:pointer">解锁访问</button>' +
      '</form>' +
      '<p style="color:#9ca3af;font-size:12px;margin-top:18px">This shared page is protected by an access code.</p>',
  ), bannerText);
}

// ---------------------------------------------------------------------------

export function createApp({ store, config, logger = console, dnsResolver = dns, fetchImpl = globalThis.fetch, tlsProbe }) {
  const processStartedAt = Date.now();
  const requestMetrics = createRequestMetrics();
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
  const unlockLimiter = makeRateLimiter(
    config.unlockLimitPerWindow ?? 30,
    config.unlockWindowMs ?? 10 * 60 * 1000,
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

  async function assertOwnerQuota(owner, { additionalSites = 0, additionalBytes = 0, additionalShares = 0 } = {}) {
    const key = String(owner || '').trim();
    if (!key) return;
    const quota = await store.getOwnerQuota(key);
    if (!quota) return;
    const usage = await store.getOwnerUsage(key);
    if (quota.maxSites !== null && quota.maxSites !== undefined && usage.sites + additionalSites > Number(quota.maxSites)) {
      throw new HttpError(429, 'quota_exceeded', `owner site quota exceeded for ${key}`);
    }
    if (quota.maxTotalBytes !== null && quota.maxTotalBytes !== undefined
      && usage.bytes + additionalBytes > Number(quota.maxTotalBytes)) {
      throw new HttpError(429, 'quota_exceeded', `owner storage quota exceeded for ${key}`);
    }
    if (quota.maxShares !== null && quota.maxShares !== undefined && usage.activeShares + additionalShares > Number(quota.maxShares)) {
      throw new HttpError(429, 'quota_exceeded', `owner active share quota exceeded for ${key}`);
    }
  }

  function parseOwnerQuotaPatch(body) {
    const fields = [
      ['max_sites', 'maxSites', 1e9],
      ['max_total_bytes', 'maxTotalBytes', 1e15],
      ['max_shares', 'maxShares', 1e9],
    ];
    const out = {};
    for (const [apiKey, key, max] of fields) {
      if (!Object.prototype.hasOwnProperty.call(body, apiKey)) continue;
      const raw = body[apiKey];
      if (raw === null) {
        out[key] = null;
        continue;
      }
      const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
      if (!Number.isInteger(n) || n < 0 || n > max) {
        throw new HttpError(400, 'invalid_quota', `${apiKey} must be an integer between 0 and ${max}, or null`);
      }
      out[key] = n;
    }
    if (Object.keys(out).length === 0) {
      throw new HttpError(400, 'empty_update', 'provide at least one of max_sites, max_total_bytes, max_shares');
    }
    return out;
  }

  function validateQuotaOwner(raw) {
    const owner = String(raw || '').trim();
    if (!owner || owner.length > 120) {
      throw new HttpError(400, 'invalid_owner', 'owner must be 1-120 characters');
    }
    return owner;
  }

  function parseApiTokenInput(body, { scopesRequired = true } = {}) {
    let name = typeof body.name === 'string' ? body.name.trim() : '';
    if (scopesRequired || Object.prototype.hasOwnProperty.call(body, 'name')) {
      if (!name || name.length > 80) {
        throw new HttpError(400, 'invalid_name', 'name is required (1-80 chars)');
      }
    }
    let scopes = null;
    if (Object.prototype.hasOwnProperty.call(body, 'scopes')) {
      try {
        scopes = normalizeApiTokenScopes(body.scopes);
      } catch (err) {
        if (err instanceof ApiTokenError) throw new HttpError(400, err.code, err.message);
        throw err;
      }
    } else if (scopesRequired) {
      throw new HttpError(400, 'invalid_scopes', 'scopes is required');
    }
    let owner = '';
    if (Object.prototype.hasOwnProperty.call(body, 'owner') && body.owner !== null && body.owner !== '') {
      if (typeof body.owner !== 'string' || !body.owner.trim() || body.owner.trim().length > 120) {
        throw new HttpError(400, 'invalid_owner', 'owner must be 1-120 characters');
      }
      owner = body.owner.trim();
    }
    let expiresAt = null;
    if (Object.prototype.hasOwnProperty.call(body, 'ttl_hours') && body.ttl_hours !== null) {
      const raw = body.ttl_hours;
      const hours = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
      if (!Number.isFinite(hours) || hours <= 0 || hours > config.apiTokenMaxTtlHours) {
        throw new HttpError(400, 'invalid_ttl', `ttl_hours must be > 0 and <= ${config.apiTokenMaxTtlHours}`);
      }
      expiresAt = new Date(Date.now() + hours * 3600 * 1000);
    }
    return { name, owner, scopes, expiresAt };
  }

  async function authenticateAdmin(req, method, pathname) {
    const authHeader = req.headers.authorization;
    if (tokenMatches(authHeader, config.apiToken)) {
      return { root: true, id: 'root', name: 'root', owner: '', scopes: ['admin'] };
    }
    const raw = bearerToken(authHeader);
    if (!raw) throw new HttpError(401, 'unauthorized', 'missing or invalid bearer token');
    const tokenHash = crypto.createHash('sha256').update(raw).digest('hex');
    const row = await store.getApiTokenByHash(tokenHash);
    if (!row || row.revokedAt) throw new HttpError(401, 'unauthorized', 'missing or invalid bearer token');
    if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) {
      throw new HttpError(401, 'unauthorized', 'api token expired');
    }
    const required = requiredScopesFor(method, pathname);
    if (!hasApiScopes(row.scopes, required)) {
      throw new HttpError(403, 'forbidden', `api token lacks required scope: ${required.join(', ')}`);
    }
    await store.touchApiToken(row.id).catch(() => {});
    return { root: false, id: row.id, name: row.name, owner: row.owner || '', scopes: Array.isArray(row.scopes) ? row.scopes : [] };
  }

  // v0.18 custom-domain edge authorization endpoint. Called by the dedicated
  // custom-domain edge during on-demand TLS ask; authenticates with the shared
  // service token header and fails closed when it is not configured.
  async function handleEdgeAsk(req, res, method, url) {
    if (method !== 'GET') {
      return sendJson(res, 405, { allowed: false, reason: 'method_not_allowed' }, { Allow: 'GET' });
    }
    const rawDomain = url.searchParams.get('domain');
    const auditSubject = rawDomain === null ? '' : String(rawDomain).trim().slice(0, 253);
    const deny = async (status, reason, hostname = auditSubject) => {
      await audit('edge.ask', 'domain', hostname || '_', { hostname, allowed: false, reason });
      return sendJson(res, status, { allowed: false, reason });
    };
    const expected = String(config.edgeAskToken || '').trim();
    if (!expected) {
      return deny(503, 'edge_ask_unconfigured');
    }
    const headerToken = typeof req.headers['x-fd-pages-edge-token'] === 'string'
      ? req.headers['x-fd-pages-edge-token'].trim()
      : '';
    if (!headerToken) {
      return deny(req.headers.authorization ? 403 : 401, req.headers.authorization ? 'invalid_token' : 'missing_token');
    }
    if (!edgeTokenMatches(headerToken, expected)) {
      return deny(403, 'invalid_token');
    }
    const hostname = normalizeEdgeAskHostname(rawDomain);
    if (!hostname) {
      return deny(400, 'invalid_domain');
    }
    let platformHost = '';
    try { platformHost = new URL(config.publicBaseUrl).hostname.toLowerCase(); } catch { /* ignore */ }
    if (hostname === platformHost
      || config.reservedDomainSuffixes.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`))) {
      return deny(403, 'reserved_hostname', hostname);
    }
    const domain = await store.getSiteDomainByHostname(hostname).catch(() => null);
    if (!domain) return deny(403, 'domain_not_found', hostname);
    if (domain.status !== 'active' || !domain.verifiedAt) return deny(403, 'domain_not_verified', hostname);
    const site = await store.getSite(domain.siteId).catch(() => null);
    if (!site) return deny(403, 'domain_not_found', hostname);
    if (isSiteSuspended(site)) return deny(403, 'site_suspended', hostname);
    if (isSiteExpired(site)) return deny(403, 'site_expired', hostname);
    await audit('edge.ask', 'domain', hostname, { hostname, allowed: true, reason: 'ok' });
    return sendJson(res, 200, { allowed: true, domain: hostname, reason: 'ok' });
  }

  function activationResponseFromView(view, activated) {
    return {
      domainId: view.domainId || view.id,
      hostname: view.hostname,
      activationStatus: view.activationStatus,
      activationBlockers: view.activationBlockers,
      activationUpdatedAt: view.activationUpdatedAt,
      activated: Boolean(activated),
      tlsStatus: view.tlsStatus,
      tls: view.tls,
    };
  }

  async function performDomainActivation(site, domain) {
    const checkedAt = new Date();
    const nowMs = checkedAt.getTime();
    let activationStatus;
    let blockers;
    let tlsStatus;
    let summary;
    if (!site) {
      activationStatus = 'blocked';
      blockers = ['site_not_found'];
      tlsStatus = 'edge_activation_required';
      summary = { ok: false, checks: {}, blockers, checkedAt: checkedAt.toISOString() };
    } else if (isSiteSuspended(site)) {
      activationStatus = 'blocked';
      blockers = ['site_suspended'];
      tlsStatus = 'edge_activation_required';
      summary = { ok: false, checks: {}, blockers, checkedAt: checkedAt.toISOString() };
    } else if (isSiteExpired(site, nowMs)) {
      activationStatus = 'blocked';
      blockers = ['site_expired'];
      tlsStatus = 'edge_activation_required';
      summary = { ok: false, checks: {}, blockers, checkedAt: checkedAt.toISOString() };
    } else {
      const result = await runDomainActivationChecks({
        hostname: domain.hostname,
        cnameTarget: config.customDomainCnameTarget,
        expectedIps: Array.isArray(config.customDomainEdgeIps) ? config.customDomainEdgeIps : [],
        dnsResolver,
        tlsProbe,
        fetchImpl,
        timeoutMs: config.domainCheckTimeoutMs || 5000,
        nowMs: checkedAt.getTime(),
      });
      activationStatus = result.ok ? 'active' : 'blocked';
      blockers = result.ok ? [] : [...result.blockers];
      tlsStatus = result.ok ? 'active' : 'edge_activation_required';
      summary = {
        ok: result.ok,
        checks: result.checks,
        blockers,
        checkedAt: checkedAt.toISOString(),
      };
    }
    const saved = await store.recordSiteDomainActivation(domain.siteId, domain.id, {
      activationStatus,
      blockers,
      tlsStatus,
      checkedAt,
      summary,
    });
    if (!saved) return null;
    const row = saved.domain;
    const activated = activationStatus === 'active' && saved.previousTlsStatus !== 'active';
    await audit('site.domain.activate', 'site', row.siteId, {
      domainId: row.id,
      hostname: row.hostname,
      activated,
      activationStatus,
      tlsStatus,
      blockers,
    });
    const view = siteDomainView(config, row);
    if (activated) {
      await emitEvent('site.domain.activated', { siteId: row.siteId, domain: view });
    }
    return { row, view, activated };
  }

  async function runActivationInBackground(siteId, domainId) {
    try {
      const site = await store.getSite(siteId).catch(() => null);
      const domain = await store.getSiteDomain(siteId, domainId).catch(() => null);
      if (!domain) return;
      await performDomainActivation(site, domain);
    } catch (err) {
      logger.error?.(JSON.stringify({
        level: 'error',
        msg: 'domain activation failed',
        siteId,
        domainId,
        error: err?.message || String(err),
      }));
    }
  }

  const gc = createGcRunner({ store, config, sitesDir, tmpDir, logger, audit });
  const webhooks = createWebhookDispatcher({ store, config, logger });
  const schedules = createScheduleRunner({
    store,
    config,
    logger,
    audit,
    emitEvent: (event, data) => emitEvent(event, data),
    getVersionDir: (siteId, version) => siteVersionDir(sitesDir, siteId, version),
  });

  async function emitEvent(event, data) {
    try {
      await webhooks.emit(event, data);
    } catch (err) {
      logger.error?.(JSON.stringify({
        level: 'error',
        msg: 'webhook enqueue failed',
        event,
        error: err?.message || String(err),
      }));
    }
  }

  async function receiveUpload(req, { scan = true } = {}) {
    let contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const encoded = String(req.headers['x-fd-pages-encoding'] || '').trim().toLowerCase() === 'base64';
    let decodedLimit = null;
    if (encoded) {
      const originalType = String(req.headers['x-fd-pages-content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!originalType) {
        throw new HttpError(400, 'invalid_upload', 'X-FD-Pages-Content-Type is required for base64 uploads');
      }
      contentType = originalType;
      decodedLimit = Math.min(config.maxSiteBytes, config.base64UploadMaxBytes || (25 * 1024 * 1024));
    }
    const allowedZip = new Set(['application/zip', 'application/x-zip-compressed', 'application/octet-stream']);
    const isHtml = contentType === 'text/html';
    if (!isHtml && !allowedZip.has(contentType)) {
      throw new HttpError(
        415,
        'unsupported_media_type',
        'upload a zip archive (application/zip) or a single HTML document (text/html)',
      );
    }
    const ip = clientIp(req, config);
    if (!uploadLimiter(ip)) {
      throw new HttpError(429, 'rate_limited', 'too many uploads from this address, try again later');
    }

    const readToFile = async (filePath, maxBytes) => saveStreamToFile(req, filePath, maxBytes, { base64: encoded });
    const maybeScan = async (stageDir) => {
      if (!scan || config.scanMode === 'off') return null;
      return scanSiteDir(stageDir, config);
    };

    await ensureDirs();
    if (isHtml) {
      const tmpBase = path.join(tmpDir, `html-${crypto.randomBytes(8).toString('hex')}`);
      const stageDir = path.join(tmpBase, 'site');
      const indexFile = path.join(stageDir, 'index.html');
      try {
        await fsp.mkdir(stageDir, { recursive: true });
        const maxBytes = Math.min(config.maxSiteBytes, config.maxFileBytes, encoded ? decodedLimit : Infinity);
        const { size, sha256 } = await readToFile(indexFile, maxBytes);
        if (size === 0) throw new HttpError(400, 'empty_site', 'uploaded HTML document is empty');
        return {
          stageDir,
          sha256,
          fileCount: 1,
          totalBytes: size,
          scan: await maybeScan(stageDir),
          async cleanup() {
            await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
          },
        };
      } catch (err) {
        await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }

    const tmpZip = path.join(tmpDir, `upload-${crypto.randomBytes(8).toString('hex')}.zip`);
    let extracted = null;
    try {
      const maxZipBytes = encoded ? decodedLimit : config.maxSiteBytes;
      const { sha256 } = await readToFile(tmpZip, maxZipBytes);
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
      extracted = null;
      return {
        stageDir,
        sha256,
        fileCount,
        totalBytes,
        scan: await maybeScan(stageDir),
        async cleanup() {
          await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
          await fsp.unlink(tmpZip).catch(() => {});
        },
      };
    } catch (err) {
      if (extracted) await fsp.rm(extracted.tmpBase, { recursive: true, force: true }).catch(() => {});
      await fsp.unlink(tmpZip).catch(() => {});
      throw err;
    }
  }

  async function enforceUploadScan(upload, { siteId = null, action = 'upload', extra = {} } = {}) {
    const scan = upload.scan;
    if (!scan || scan.status !== 'flagged') return scan;
    if (config.scanMode === 'block') {
      await audit('site.scan_blocked', siteId ? 'site' : 'system', siteId || action, {
        action,
        findings: scan.findings.slice(0, 20),
        ...extra,
      });
      throw new HttpError(422, 'content_blocked', `content blocked by safety scan: ${summarizeScanFindings(scan.findings)}`);
    }
    return scan;
  }

  async function ingestSite(req, url) {
    const usageBefore = await store.getUsage();
    if (usageBefore.sites >= config.maxSites) {
      throw new HttpError(429, 'quota_exceeded', 'site count quota exceeded');
    }
    let name = String(url.searchParams.get('name') || 'untitled').trim().slice(0, 120);
    if (!name) name = 'untitled';
    const spa = ['1', 'true'].includes(String(url.searchParams.get('spa') || '').toLowerCase());
    const allowIndex = ['1', 'true', 'yes'].includes(String(url.searchParams.get('allow_index') || url.searchParams.get('allowIndex') || '').toLowerCase());
    const meta = parseSiteMeta(url.searchParams);
    await assertOwnerQuota(meta.owner, { additionalSites: 1 });
    const expiresAt = parseSiteExpiresAt(url.searchParams.get('expires_at'));
    const upload = await receiveUpload(req);
    const siteId = newSiteId();
    try {
      const scan = await enforceUploadScan(upload, { action: 'site.create', extra: { name } });
      const usageAfter = await store.getUsage();
      if (usageAfter.bytes + upload.totalBytes > config.maxTotalBytes) {
        throw new HttpError(429, 'quota_exceeded', 'site storage quota exceeded');
      }
      await assertOwnerQuota(meta.owner, { additionalBytes: upload.totalBytes });
      const finalDir = siteVersionDir(sitesDir, siteId, 1);
      await fsp.mkdir(path.dirname(finalDir), { recursive: true });
      await fsp.rename(upload.stageDir, finalDir);
      let row;
      try {
        row = await store.createSite({
          id: siteId,
          name,
          sha256: upload.sha256,
          fileCount: upload.fileCount,
          totalBytes: upload.totalBytes,
          spa,
          allowIndex,
          scanStatus: scan?.status || 'clean',
          scanFindings: scan?.findings || [],
          scannedAt: scan ? new Date() : null,
          currentVersion: 1,
          expiresAt,
          ...meta,
        });
        await store.createSiteVersion({
          id: newVersionId(),
          siteId,
          version: 1,
          sha256: upload.sha256,
          fileCount: upload.fileCount,
          totalBytes: upload.totalBytes,
          note: '',
          spa: Boolean(spa),
          scanStatus: scan?.status || 'clean',
          scanFindings: scan?.findings || [],
          scannedAt: scan ? new Date() : null,
        });
      } catch (err) {
        await store.deleteSite(siteId).catch(() => {});
        await fsp.rm(path.join(sitesDir, siteId), { recursive: true, force: true }).catch(() => {});
        throw err;
      }
      await audit('site.create', 'site', siteId, {
        name,
        fileCount: upload.fileCount,
        totalBytes: upload.totalBytes,
        spa,
        allowIndex,
        scanStatus: scan?.status || 'clean',
        currentVersion: 1,
        ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
        ...meta,
      });
      await emitEvent('site.created', { site: serializeSite(row) });
      return row;
    } finally {
      await upload.cleanup();
    }
  }

  async function pruneSiteVersions(siteId, currentVersion) {
    const siteRow = await store.getSite(siteId);
    const siteLimit = siteRow && siteRow.maxVersions !== null && siteRow.maxVersions !== undefined
      ? Number(siteRow.maxVersions)
      : NaN;
    const maxKeep = Math.max(1, Number.isFinite(siteLimit) && siteLimit > 0 ? siteLimit : (Number(config.maxSiteVersions) || 10));
    const versions = await store.listSiteVersions(siteId);
    const keep = new Set(versions.slice(0, maxKeep).map((v) => Number(v.version)));
    keep.add(Number(currentVersion));
    if (siteRow && siteRow.scheduledVersion !== null && siteRow.scheduledVersion !== undefined) {
      keep.add(Number(siteRow.scheduledVersion));
    }
    const shares = await store.listShares(siteId);
    for (const sh of shares) {
      if (shareIsActive(sh) && sh.pinnedVersion !== null && sh.pinnedVersion !== undefined) {
        keep.add(Number(sh.pinnedVersion));
      }
    }
    for (const v of versions) {
      const num = Number(v.version);
      if (keep.has(num)) continue;
      await store.deleteSiteVersion(siteId, num);
      await fsp.rm(siteVersionDir(sitesDir, siteId, num), { recursive: true, force: true }).catch(() => {});
      await audit('site.version.prune', 'site', siteId, { version: num });
    }
  }

  async function createVersionFromUpload(req, site, url, { auditExtra = {}, forceActivate = false, upload: providedUpload = null } = {}) {
    const note = String(url.searchParams.get('note') || '').trim().slice(0, 200);
    const rawSpa = url.searchParams.get('spa');
    const spaProvided = rawSpa !== null && rawSpa !== '';
    const spa = spaProvided ? ['1', 'true'].includes(rawSpa.toLowerCase()) : Boolean(site.spa);
    let activate = true;
    const rawActivate = url.searchParams.get('activate');
    if (!forceActivate && rawActivate !== null && rawActivate !== '') {
      const flag = rawActivate.toLowerCase();
      if (['0', 'false', 'no'].includes(flag)) activate = false;
      else if (!['1', 'true', 'yes'].includes(flag)) {
        throw new HttpError(400, 'invalid_activate', 'activate must be 1 or 0');
      }
    }
    const upload = providedUpload || await receiveUpload(req);
    let committedDir = null;
    let versionRow = null;
    let versionNumber = null;
    let cancelledSchedule = null;
    let uploadScan = null;
    try {
      uploadScan = await enforceUploadScan(upload, {
        siteId: site.id,
        action: 'site.version.create',
        extra: { note },
      });
      const usage = await store.getUsage();
      if (usage.bytes + upload.totalBytes > config.maxTotalBytes) {
        throw new HttpError(429, 'quota_exceeded', 'site storage quota exceeded');
      }
      await assertOwnerQuota(site.owner, { additionalBytes: upload.totalBytes });

      const siteRoot = path.join(sitesDir, site.id);
      let versions = await store.listSiteVersions(site.id);
      if (Number(site.currentVersion || 0) === 0) {
        // Migrate a legacy flat site directory into versions/v1 before adding
        // the first new release.
        if (!versions.some((v) => Number(v.version) === 1)) {
          const legacyRoot = siteRoot;
          let entries;
          try {
            entries = await fsp.readdir(legacyRoot, { withFileTypes: true });
          } catch (err) {
            if (err.code === 'ENOENT') {
              throw new HttpError(409, 'legacy_files_missing', 'legacy site files are missing');
            }
            throw err;
          }
          const versionsRoot = path.join(siteRoot, 'versions');
          const v1Dir = path.join(versionsRoot, 'v1');
          await fsp.mkdir(v1Dir, { recursive: true });
          const movedNames = [];
          let legacyVersionCreated = null;
          try {
            for (const entry of entries) {
              if (entry.name === 'versions') continue;
              await fsp.rename(path.join(legacyRoot, entry.name), path.join(v1Dir, entry.name));
              movedNames.push(entry.name);
            }
            const legacyVersion = await store.createSiteVersion({
              id: newVersionId(),
              siteId: site.id,
              version: 1,
              sha256: site.sha256,
              fileCount: site.fileCount,
              totalBytes: site.totalBytes,
              note: 'legacy',
              spa: Boolean(site.spa),
            });
            legacyVersionCreated = legacyVersion;
            site = await store.setSiteCurrentVersion(site.id, {
              version: 1,
              sha256: site.sha256,
              fileCount: site.fileCount,
              totalBytes: site.totalBytes,
            });
            if (!site) throw new HttpError(404, 'site_not_found', 'site not found');
            versions = [legacyVersion];
          } catch (err) {
            if (legacyVersionCreated) {
              await store.deleteSiteVersion(site.id, 1).catch(() => {});
            }
            for (const name of movedNames) {
              await fsp.rename(path.join(v1Dir, name), path.join(legacyRoot, name)).catch(() => {});
            }
            await fsp.rm(versionsRoot, { recursive: true, force: true }).catch(() => {});
            throw err;
          }
        }
      }

      const maxVersion = versions.reduce((m, v) => Math.max(m, Number(v.version)), 0);
      versionNumber = maxVersion + 1;
      const targetDir = siteVersionDir(sitesDir, site.id, versionNumber);
      await fsp.mkdir(path.dirname(targetDir), { recursive: true });
      await fsp.rename(upload.stageDir, targetDir);
      committedDir = targetDir;
      try {
        versionRow = await store.createSiteVersion({
          id: newVersionId(),
          siteId: site.id,
          version: versionNumber,
          sha256: upload.sha256,
          fileCount: upload.fileCount,
          totalBytes: upload.totalBytes,
          note,
          spa,
          scanStatus: uploadScan?.status || 'clean',
          scanFindings: uploadScan?.findings || [],
          scannedAt: uploadScan ? new Date() : null,
        });
        if (activate) {
          if (site.scheduledVersion !== null && site.scheduledVersion !== undefined) {
            cancelledSchedule = {
              version: Number(site.scheduledVersion),
              activateAt: site.scheduledActivateAt ? new Date(site.scheduledActivateAt).toISOString() : null,
              reason: 'new_version_activated',
            };
          }
          let updated = await store.setSiteCurrentVersion(site.id, {
            version: versionNumber,
            sha256: upload.sha256,
            fileCount: upload.fileCount,
            totalBytes: upload.totalBytes,
          });
          if (!updated) throw new HttpError(404, 'site_not_found', 'site not found');
          if (Boolean(updated.spa) !== spa) {
            updated = await store.updateSite(site.id, { spa });
          }
          updated = await store.updateSite(site.id, {
            scanStatus: uploadScan?.status || 'clean',
            scanFindings: uploadScan?.findings || [],
            scannedAt: uploadScan ? new Date() : null,
          }) || updated;
          if (cancelledSchedule) {
            updated = await store.updateSite(site.id, { scheduledVersion: null, scheduledActivateAt: null });
          }
          site = updated;
        }
      } catch (err) {
        if (versionRow) await store.deleteSiteVersion(site.id, versionNumber).catch(() => {});
        if (committedDir) await fsp.rm(committedDir, { recursive: true, force: true }).catch(() => {});
        committedDir = null;
        throw err;
      }

      try {
        await pruneSiteVersions(site.id, site.currentVersion);
      } catch (err) {
        logger.error?.(JSON.stringify({ level: 'error', msg: 'prune versions failed', siteId: site.id, error: err?.message || String(err) }));
      }
      await audit('site.version.create', 'site', site.id, {
        version: versionNumber,
        sha256: upload.sha256,
        fileCount: upload.fileCount,
        totalBytes: upload.totalBytes,
        note,
        spa,
        activated: activate,
        scanStatus: uploadScan?.status || 'clean',
        ...(cancelledSchedule ? { cancelledSchedule } : {}),
        ...auditExtra,
      });
      await emitEvent('site.version.created', {
        siteId: site.id,
        siteName: site.name,
        version: versionNumber,
        sha256: upload.sha256,
        fileCount: upload.fileCount,
        totalBytes: upload.totalBytes,
        note,
        spa,
        activated: activate,
        scanStatus: uploadScan?.status || 'clean',
        ...(cancelledSchedule ? { cancelledSchedule } : {}),
        ...auditExtra,
      });
      return { site, versionRow, versionNumber, activated: activate };
    } finally {
      await upload.cleanup();
    }
  }

  async function handleCreateVersion(req, res, siteId, url) {
    const site = await store.getSite(siteId);
    if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
    const result = await createVersionFromUpload(req, site, url);
    return sendJson(res, 201, {
      site: serializeSite(result.site),
      version: serializeSiteVersion(result.versionRow, result.site.currentVersion),
      activated: result.activated,
    });
  }

  async function measureDirectory(dir) {
    let fileCount = 0;
    let totalBytes = 0;
    async function visit(current) {
      const entries = await fsp.readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) await visit(full);
        else if (entry.isFile()) {
          const st = await fsp.stat(full);
          fileCount += 1;
          totalBytes += st.size;
        }
      }
    }
    await visit(dir);
    return { fileCount, totalBytes };
  }

  async function handleDeployGit(req, res, token, url) {
    const tokenHash = hashDeployToken(token);
    const tokenRow = await store.getDeployTokenByHash(tokenHash);
    const nowMs = Date.now();
    if (!tokenRow || tokenRow.revokedAt || (tokenRow.expiresAt && new Date(tokenRow.expiresAt).getTime() <= nowMs)) {
      throw new HttpError(401, 'invalid_deploy_token', 'invalid or expired deploy token');
    }
    const site = await store.getSite(tokenRow.siteId);
    if (!site) throw new HttpError(401, 'invalid_deploy_token', 'invalid or expired deploy token');
    if (isSiteExpired(site, nowMs)) throw new HttpError(410, 'site_expired', 'site has expired');
    if (isSiteSuspended(site)) throw new HttpError(410, 'site_suspended', 'site is suspended');

    const body = await readJsonBody(req, 32 * 1024);
    const provider = String(body.provider || 'github').trim().toLowerCase();
    if (!['github', 'gitee'].includes(provider)) {
      throw new HttpError(400, 'invalid_provider', 'provider must be github or gitee');
    }
    const repo = String(body.repo || '').trim();
    if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) || repo.includes('..')) {
      throw new HttpError(400, 'invalid_repo', 'repo must be owner/name');
    }
    const ref = String(body.ref || body.branch || 'main').trim();
    if (!/^[A-Za-z0-9._/-]{1,160}$/.test(ref) || ref.startsWith('/') || ref.endsWith('/') || ref.includes('..') || ref.includes('//')) {
      throw new HttpError(400, 'invalid_ref', 'ref must be a branch, tag, or commit');
    }
    const rawSubdir = typeof body.subdir === 'string' ? body.subdir.trim() : '';
    const subdir = rawSubdir.replace(/^\/+|\/+$/g, '');
    if (subdir.length > 200 || (subdir && subdir.split('/').some((seg) => !seg || seg === '.' || seg === '..'))) {
      throw new HttpError(400, 'invalid_subdir', 'subdir must be a safe relative directory path');
    }
    const deployUrl = new URL('http://git.local/deploy');
    for (const key of ['note', 'spa', 'activate']) {
      const q = url.searchParams.get(key);
      if (q !== null && q !== '') deployUrl.searchParams.set(key, q);
    }
    if (body.note !== undefined) deployUrl.searchParams.set('note', String(body.note ?? ''));
    if (body.spa !== undefined) {
      if (typeof body.spa !== 'boolean') throw new HttpError(400, 'invalid_spa', 'spa must be a boolean');
      deployUrl.searchParams.set('spa', body.spa ? '1' : '0');
    }
    if (body.activate !== undefined) {
      if (typeof body.activate !== 'boolean') throw new HttpError(400, 'invalid_activate', 'activate must be a boolean');
      deployUrl.searchParams.set('activate', body.activate ? '1' : '0');
    }

    const refPath = ref.split('/').map((part) => encodeURIComponent(part)).join('/');
    const archiveUrl = provider === 'github'
      ? `https://github.com/${repo}/archive/${refPath}.zip`
      : `https://gitee.com/${repo}/repository/archive/${refPath}.zip`;
    if (typeof fetchImpl !== 'function') throw new HttpError(500, 'git_fetch_unavailable', 'fetch is not available');
    await ensureDirs();
    const tmpZip = path.join(tmpDir, `git-${crypto.randomBytes(8).toString('hex')}.zip`);
    let extracted = null;
    let subTmpBase = null;
    let upload = null;
    try {
      let response;
      try {
        response = await fetchImpl(archiveUrl, {
          method: 'GET',
          redirect: 'follow',
          signal: AbortSignal.timeout(Number(config.gitFetchTimeoutMs) || 30000),
          headers: {
            'User-Agent': `fd-pages-git-deploy/${config.version}`,
            Accept: 'application/zip, application/octet-stream;q=0.9, */*;q=0.1',
          },
        });
      } catch (err) {
        throw new HttpError(502, 'git_fetch_failed', `could not fetch repository archive: ${err?.message || 'network error'}`);
      }
      if (!response || !response.ok) {
        throw new HttpError(502, 'git_fetch_failed', `repository archive fetch failed (${response?.status || 'no response'})`);
      }
      const hash = crypto.createHash('sha256');
      let size = 0;
      const handle = await fsp.open(tmpZip, 'w', 0o600);
      try {
        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = Buffer.from(value);
            size += chunk.length;
            if (size > config.maxSiteBytes) throw new HttpError(413, 'too_large', 'site bundle exceeds size limit');
            hash.update(chunk);
            await handle.write(chunk);
          }
        } else {
          const chunk = Buffer.from(await response.arrayBuffer());
          size = chunk.length;
          if (size > config.maxSiteBytes) throw new HttpError(413, 'too_large', 'site bundle exceeds size limit');
          hash.update(chunk);
          await handle.write(chunk);
        }
      } finally {
        await handle.close();
      }
      if (size === 0) throw new HttpError(502, 'git_fetch_failed', 'repository archive is empty');
      const sha256 = hash.digest('hex');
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
      let stageDir = extracted.stageDir;
      let cleanupBase = extracted.tmpBase;
      if (subdir) {
        const subPath = path.resolve(stageDir, ...subdir.split('/'));
        if (subPath !== stageDir && !subPath.startsWith(stageDir + path.sep)) {
          throw new HttpError(400, 'invalid_subdir', 'subdir escapes the repository archive');
        }
        let st;
        try {
          st = await fsp.stat(subPath);
        } catch {
          throw new HttpError(400, 'subdir_not_found', `subdir "${subdir}" was not found in the archive`);
        }
        if (!st.isDirectory()) throw new HttpError(400, 'subdir_not_found', `subdir "${subdir}" is not a directory`);
        subTmpBase = path.join(tmpDir, `git-sub-${crypto.randomBytes(8).toString('hex')}`);
        const newStage = path.join(subTmpBase, 'site');
        await fsp.mkdir(subTmpBase, { recursive: true });
        await fsp.rename(subPath, newStage);
        stageDir = newStage;
        cleanupBase = subTmpBase;
      }
      const measured = await measureDirectory(stageDir);
      if (measured.fileCount <= 0) throw new HttpError(400, 'empty_site', 'repository archive contains no files');
      if (measured.totalBytes > config.maxSiteBytes) throw new HttpError(413, 'too_large', 'site bundle exceeds size limit');
      const scan = config.scanMode === 'off' ? null : await scanSiteDir(stageDir, config);
      upload = {
        stageDir,
        sha256,
        fileCount: measured.fileCount,
        totalBytes: measured.totalBytes,
        scan,
        async cleanup() {
          const bases = new Set([cleanupBase, subTmpBase, extracted?.tmpBase].filter(Boolean));
          for (const base of bases) await fsp.rm(base, { recursive: true, force: true }).catch(() => {});
          await fsp.unlink(tmpZip).catch(() => {});
        },
      };
      const result = await createVersionFromUpload(null, site, deployUrl, {
        auditExtra: {
          via: 'deploy_token_git',
          deployTokenId: tokenRow.id,
          provider,
          repo,
          ref,
          subdir,
          archiveHost: new URL(archiveUrl).host,
        },
        upload,
      });
      upload = null;
      await store.touchDeployToken(tokenRow.id).catch(() => {});
      await audit('deploy_token.use', 'deploy_token', tokenRow.id, {
        siteId: site.id,
        version: result.versionNumber,
        sha256: result.versionRow.sha256,
        fileCount: result.versionRow.fileCount,
        totalBytes: result.versionRow.totalBytes,
        note: result.versionRow.note || '',
        activated: Boolean(result.activated),
        via: 'git',
        provider,
        repo,
        ref,
        subdir,
      });
      return sendJson(res, 201, {
        ok: true,
        site: serializeSite(result.site),
        version: serializeSiteVersion(result.versionRow, result.site.currentVersion),
        activated: Boolean(result.activated),
        source: { provider, repo, ref, subdir, archiveUrl },
      });
    } finally {
      if (upload) await upload.cleanup().catch(() => {});
      else {
        if (subTmpBase) await fsp.rm(subTmpBase, { recursive: true, force: true }).catch(() => {});
        if (extracted?.tmpBase) await fsp.rm(extracted.tmpBase, { recursive: true, force: true }).catch(() => {});
        await fsp.unlink(tmpZip).catch(() => {});
      }
    }
  }

  async function handleDeploy(req, res, token, url) {
    const tokenHash = hashDeployToken(token);
    const tokenRow = await store.getDeployTokenByHash(tokenHash);
    const nowMs = Date.now();
    if (!tokenRow || tokenRow.revokedAt || (tokenRow.expiresAt && new Date(tokenRow.expiresAt).getTime() <= nowMs)) {
      return sendError(res, 401, 'invalid_deploy_token', 'invalid or expired deploy token');
    }
    const site = await store.getSite(tokenRow.siteId);
    if (!site) return sendError(res, 401, 'invalid_deploy_token', 'invalid or expired deploy token');
    if (isSiteExpired(site, nowMs)) {
      return sendError(res, 410, 'site_expired', 'site has expired');
    }
    if (isSiteSuspended(site)) {
      return sendError(res, 410, 'site_suspended', 'site is suspended');
    }
    const result = await createVersionFromUpload(req, site, url, {
      auditExtra: { via: 'deploy_token', deployTokenId: tokenRow.id },
    });
    await store.touchDeployToken(tokenRow.id).catch(() => {});
    await audit('deploy_token.use', 'deploy_token', tokenRow.id, {
      siteId: site.id,
      version: result.versionNumber,
      sha256: result.versionRow.sha256,
      fileCount: result.versionRow.fileCount,
      totalBytes: result.versionRow.totalBytes,
      note: result.versionRow.note || '',
      activated: Boolean(result.activated),
    });
    return sendJson(res, 201, {
      ok: true,
      site: serializeSite(result.site),
      version: serializeSiteVersion(result.versionRow, result.site.currentVersion),
      activated: Boolean(result.activated),
    });
  }

  async function handleActivateVersion(req, res, siteId, version) {
    const site = await store.getSite(siteId);
    if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
    const row = await store.getSiteVersion(siteId, version);
    if (!row) return sendError(res, 404, 'version_not_found', 'site version not found');
    const dir = siteVersionDir(sitesDir, siteId, version);
    try {
      await fsp.stat(dir);
    } catch {
      throw new HttpError(409, 'version_files_missing', 'site version files are missing');
    }
    let updated = await store.setSiteCurrentVersion(siteId, {
      version: Number(version),
      sha256: row.sha256,
      fileCount: row.fileCount,
      totalBytes: row.totalBytes,
    });
    if (!updated) return sendError(res, 404, 'site_not_found', 'site not found');
    if (row.spa !== null && row.spa !== undefined && Boolean(updated.spa) !== Boolean(row.spa)) {
      updated = await store.updateSite(siteId, { spa: Boolean(row.spa) });
    }
    updated = await store.updateSite(siteId, {
      scanStatus: row.scanStatus || 'clean',
      scanFindings: row.scanFindings || [],
      scannedAt: row.scannedAt || null,
    }) || updated;
    let cancelledSchedule = null;
    if (site.scheduledVersion !== null && site.scheduledVersion !== undefined) {
      cancelledSchedule = {
        version: Number(site.scheduledVersion),
        activateAt: site.scheduledActivateAt ? new Date(site.scheduledActivateAt).toISOString() : null,
      };
      updated = await store.updateSite(siteId, { scheduledVersion: null, scheduledActivateAt: null });
    }
    await audit('site.version.activate', 'site', siteId, {
      version: Number(version),
      ...(cancelledSchedule ? { cancelledSchedule } : {}),
    });
    await emitEvent('site.version.activated', {
      siteId,
      siteName: updated.name,
      version: Number(version),
      sha256: row.sha256,
      fileCount: row.fileCount,
      totalBytes: row.totalBytes,
      spa: row.spa === null || row.spa === undefined ? Boolean(updated.spa) : Boolean(row.spa),
    });
    return sendJson(res, 200, { site: serializeSite(updated), version: serializeSiteVersion(row, updated.currentVersion) });
  }

  async function handleUpload(req, res, url) {
    const row = await ingestSite(req, url);
    return sendJson(res, 201, { site: serializeSite(row) });
  }

  async function handlePublish(req, res, url) {
    const ttlHours = validateTtl(url.searchParams.get('ttl_hours'), config);
    const label = String(url.searchParams.get('label') || '').trim().slice(0, 120);
    const accessCode = parseAccessCode(url.searchParams.get('access_code'));
    const accessCodeHash = accessCode ? hashAccessCode(accessCode) : '';
    const maxViews = parseMaxViews(url.searchParams.get('max_views'));
    const parsedPublishAllowDownload = parseAllowDownloadInput(url.searchParams.get('allow_download'));
    const allowDownload = parsedPublishAllowDownload === undefined ? false : parsedPublishAllowDownload;
    const parsedPublishMaxDownloads = parseMaxDownloads(url.searchParams.get('max_downloads'));
    const maxDownloads = parsedPublishMaxDownloads === undefined ? null : parsedPublishMaxDownloads;
    const title = parsePreviewText(url.searchParams.get('title'), 'title', 120);
    const description = parsePreviewText(url.searchParams.get('description'), 'description', 300);
    const slug = parseSlug(url.searchParams.get('slug'));
    await assertSlugAvailable(store, slug);
    const publishOwner = String(url.searchParams.get('owner') || '').trim().slice(0, 120);
    await assertOwnerQuota(publishOwner, { additionalSites: 1, additionalShares: 1 });
    const row = await ingestSite(req, url);
    let shareRow;
    try {
      shareRow = await store.createShare({
        id: newShareId(),
        siteId: row.id,
        token: newShareToken(),
        slug,
        label,
        title,
        description,
        accessCodeHash,
        maxViews,
        expiresAt: new Date(Date.now() + ttlHours * 3600 * 1000),
        allowDownload,
        maxDownloads,
      });
    } catch (err) {
      await store.deleteSite(row.id).catch(() => {});
      await fsp.rm(path.join(sitesDir, row.id), { recursive: true, force: true }).catch(() => {});
      if (err && err.code === 'slug_taken') {
        throw new HttpError(409, 'slug_taken', 'slug is already used by another share');
      }
      throw err;
    }
    await audit('share.create', 'share', shareRow.id, {
      siteId: row.id,
      ttlHours,
      label,
      slug,
      title,
      description,
      hasAccessCode: Boolean(accessCodeHash),
      maxViews,
      allowDownload,
      maxDownloads,
    });
    await emitEvent('share.created', {
      site: { id: row.id, name: row.name },
      share: shareView(config, shareRow),
    });
    return sendJson(res, 201, {
      site: serializeSite(row),
      share: shareView(config, shareRow),
    });
  }

  async function handleUnlock(req, res, ident) {
    const wantsJson = String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json');
    const queryNext = new URL(req.url || '/', 'http://localhost').searchParams.get('next');
    let next = queryNext === 'download' ? 'download' : '';
    const redirectAfterUnlock = () => (next === 'download' ? `/p/${ident}/download` : `/p/${ident}/`);
    const share = await findShareByIdentifier(store, ident);
    const now = Date.now();
    if (!share || !shareIsAccessible(share, now)) {
      if (wantsJson) return sendError(res, 404, 'share_not_found', 'share not found');
      return sendHtml(res, 404, notFoundHtml());
    }
    const unlockSite = await store.getSite(share.siteId);
    if (!unlockSite || isSiteExpired(unlockSite, now)) {
      if (wantsJson) return sendError(res, 404, 'share_not_found', 'share not found');
      return sendHtml(res, 404, notFoundHtml());
    }
    if (isSiteSuspended(unlockSite)) {
      if (wantsJson) return sendError(res, 410, 'site_suspended', 'site is suspended');
      return sendHtml(res, 410, suspendedHtml(), { 'Cache-Control': 'no-store' });
    }
    if (!clientIpAllowed(share.allowedCidrs, clientIp(req, config))) {
      if (wantsJson) return sendError(res, 403, 'ip_not_allowed', 'client IP is not allowed to access this share');
      return sendHtml(res, 403, ipBlockedHtml(), { 'Cache-Control': 'no-store' });
    }
    if (share.pinnedVersion !== null && share.pinnedVersion !== undefined) {
      const pinned = await store.getSiteVersion(share.siteId, Number(share.pinnedVersion));
      if (!pinned) {
        if (wantsJson) return sendError(res, 410, 'pinned_version_unavailable', 'pinned site version is no longer available');
        return sendHtml(res, 410, pinnedVersionUnavailableHtml(), { 'Cache-Control': 'no-store' });
      }
    }
    if (!share.accessCodeHash) {
      if (wantsJson) return sendJson(res, 200, { ok: true, unlocked: true, share: serializeShare(share, { includeToken: false }) });
      res.writeHead(303, { Location: redirectAfterUnlock(), 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
      return res.end();
    }
    const ip = clientIp(req, config);
    if (!unlockLimiter(ip)) {
      if (wantsJson) {
        return sendError(res, 429, 'rate_limited', 'too many unlock attempts from this address, try again later');
      }
      return sendHtml(res, 429, unlockHtml(ident, '尝试过于频繁，请稍后再试。', share.bannerText || '', next), {
        'Cache-Control': 'no-store',
        Vary: 'Cookie',
      });
    }
    let code = '';
    if (wantsJson) {
      let body = {};
      try {
        body = await readJsonBody(req, 4096);
      } catch (err) {
        if (err instanceof HttpError) return sendError(res, err.status, err.code, err.message);
        throw err;
      }
      code = typeof body.code === 'string' ? body.code.trim() : '';
      if (body.next === 'download') next = 'download';
    } else {
      let body = '';
      try {
        body = await readTextBody(req, 4096);
      } catch (err) {
        if (err instanceof HttpError) return sendError(res, err.status, err.code, err.message);
        throw err;
      }
      const form = new URLSearchParams(body);
      code = form.get('code') || '';
      if (form.get('next') === 'download') next = 'download';
    }
    if (!verifyAccessCode(code.trim(), share.accessCodeHash)) {
      if (wantsJson) return sendError(res, 401, 'invalid_access_code', 'invalid access code');
      return sendHtml(res, 401, unlockHtml(ident, '访问口令不正确。', share.bannerText || '', next), {
        'Cache-Control': 'no-store',
        Vary: 'Cookie',
      });
    }
    const cookie = unlockCookie(config.apiToken, share);
    const secure = String(config.publicBaseUrl).startsWith('https://') ? '; Secure' : '';
    const setCookie = `${cookie.name}=${encodeURIComponent(cookie.value)}; Path=/p/${ident}; HttpOnly; SameSite=Lax; Max-Age=43200${secure}`;
    if (wantsJson) {
      return sendJson(
        res,
        200,
        { ok: true, unlocked: true, share: serializeShare(share, { includeToken: false }) },
        { 'Set-Cookie': setCookie },
      );
    }
    res.writeHead(303, {
      Location: redirectAfterUnlock(),
      'Set-Cookie': setCookie,
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
    });
    return res.end();
  }

  async function handleLock(req, res, ident) {
    const wantsJson = String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json');
    const secure = String(config.publicBaseUrl).startsWith('https://') ? '; Secure' : '';
    const setCookie = `fd_pages_unlock=; Path=/p/${ident}; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
    if (wantsJson) {
      return sendJson(res, 200, { ok: true, locked: true }, { 'Set-Cookie': setCookie });
    }
    res.writeHead(303, {
      Location: `/p/${ident}/`,
      'Set-Cookie': setCookie,
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
    });
    return res.end();
  }

  async function handlePublic(req, res, method, pathname) {
    const rawRest = pathname.slice('/p/'.length);
    const slash = rawRest.indexOf('/');
    const ident = slash === -1 ? rawRest : rawRest.slice(0, slash);
    const tail = slash === -1 ? '' : rawRest.slice(slash + 1);
    if (!PUBLIC_ID_RE.test(ident)) return sendHtml(res, 404, notFoundHtml());
    if (tail === 'unlock' && method === 'POST') return handleUnlock(req, res, ident);
    if (tail === 'lock' && method === 'POST') return handleLock(req, res, ident);
    if (method !== 'GET' && method !== 'HEAD') {
      return sendError(res, 405, 'method_not_allowed', 'only GET and HEAD are supported', { Allow: 'GET, HEAD' });
    }

    const share = await findShareByIdentifier(store, ident);
    const now = Date.now();
    if (!share || !shareIsAccessible(share, now)) {
      return sendHtml(res, 404, notFoundHtml());
    }
    const site = await store.getSite(share.siteId);
    if (!site || isSiteExpired(site, now)) {
      return sendHtml(res, 404, notFoundHtml());
    }
    if (isSiteSuspended(site)) {
      return sendHtml(res, 410, suspendedHtml(), { 'Cache-Control': 'no-store' });
    }
    if (!clientIpAllowed(share.allowedCidrs, clientIp(req, config))) {
      return sendHtml(res, 403, ipBlockedHtml(), { 'Cache-Control': 'no-store' });
    }
    let pinnedRow = null;
    if (share.pinnedVersion !== null && share.pinnedVersion !== undefined) {
      pinnedRow = await store.getSiteVersion(site.id, Number(share.pinnedVersion));
      if (!pinnedRow) {
        return sendHtml(res, 410, pinnedVersionUnavailableHtml(), { 'Cache-Control': 'no-store' });
      }
    }
    if (tail === 'qr.svg' || tail === 'qr.png') {
      const qrUrl = new URL(req.url || pathname, 'http://localhost');
      const rawSize = qrUrl.searchParams.get('size');
      let size = 240;
      if (rawSize !== null && rawSize !== '') {
        if (!/^\d+$/.test(rawSize) || Number(rawSize) < 96 || Number(rawSize) > 1024) {
          throw new HttpError(400, 'invalid_size', 'size must be an integer between 96 and 1024');
        }
        size = Number(rawSize);
      }
      const canonical = shareUrl(config, share.token, share.slug);
      const isPng = tail === 'qr.png';
      const body = isPng
        ? await QRCode.toBuffer(canonical, {
            type: 'png',
            width: size,
            margin: 2,
            errorCorrectionLevel: 'M',
          })
        : Buffer.from(await QRCode.toString(canonical, {
            type: 'svg',
            width: size,
            margin: 2,
            errorCorrectionLevel: 'M',
          }));
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': isPng ? 'image/png' : 'image/svg+xml; charset=utf-8',
        'Content-Disposition': `inline; filename="${share.slug || share.id}-qr.${isPng ? 'png' : 'svg'}"`,
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      return res.end(method === 'HEAD' ? undefined : body);
    }
    const protectedShare = Boolean(share.accessCodeHash);
    if (protectedShare) {
      const cookies = parseCookies(req.headers.cookie);
      const expected = unlockCookie(config.apiToken, share).value;
      if (!safeEqual(cookies.fd_pages_unlock || '', expected)) {
        return sendHtml(res, 401, unlockHtml(ident, '', share.bannerText || '', tail === 'download' ? 'download' : ''), {
          'Cache-Control': 'no-store',
          Vary: 'Cookie',
        });
      }
    }
    const gateHeaders = protectedShare ? { Vary: 'Cookie', 'Cache-Control': 'no-store' } : {};
    if (tail === 'download') {
      if (!share.allowDownload) {
        return sendError(res, 403, 'download_disabled', 'package download is not enabled for this share', gateHeaders);
      }
      const maxDownloads = share.maxDownloads === null || share.maxDownloads === undefined ? null : Number(share.maxDownloads);
      const downloadLimitReached = () => {
        if (method === 'HEAD') {
          res.writeHead(410, {
            ...SECURITY_HEADERS,
            ...gateHeaders,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          return res.end();
        }
        return sendError(res, 410, 'download_limit_reached', 'download limit reached for this share', gateHeaders);
      };
      if (maxDownloads !== null && Number(share.downloadCount || 0) >= maxDownloads) {
        return downloadLimitReached();
      }
      const downloadDir = pinnedRow
        ? siteVersionDir(sitesDir, site.id, Number(share.pinnedVersion))
        : siteContentDir(sitesDir, site);
      try {
        const st = await fsp.stat(downloadDir);
        if (!st.isDirectory()) throw new Error('not a directory');
      } catch {
        return sendError(res, 404, 'site_files_missing', 'site files are missing', gateHeaders);
      }
      await fsp.mkdir(tmpDir, { recursive: true });
      const zipPath = path.join(tmpDir, `share-${share.id}-${crypto.randomBytes(6).toString('hex')}.zip`);
      try {
        await buildStoredZip(downloadDir, zipPath);
        const zipStat = await fsp.stat(zipPath);
        const zipVersion = pinnedRow ? Number(share.pinnedVersion) : Number(site.currentVersion || 0);
        const filename = `${sanitizeFilename(site.name || share.slug || site.id)}${zipVersion > 0 ? `-v${zipVersion}` : ''}.zip`;
        if (method === 'HEAD') {
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            ...gateHeaders,
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${filename}"`,
            'Content-Length': zipStat.size,
            'Cache-Control': 'no-store',
          });
          await fsp.rm(zipPath, { force: true }).catch(() => {});
          return res.end();
        }
        let recorded;
        try {
          recorded = await store.recordDownload(share.id);
        } catch (err) {
          logger.error?.(JSON.stringify({
            level: 'error',
            msg: 'download record failed',
            shareId: share.id,
            error: err?.message || String(err),
          }));
        }
        if (recorded === false) return downloadLimitReached();
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          ...gateHeaders,
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Content-Length': zipStat.size,
          'Cache-Control': 'no-store',
        });
        await pipeline(fs.createReadStream(zipPath), res);
      } finally {
        await fsp.rm(zipPath, { force: true }).catch(() => {});
      }
      return;
    }
    const preview = {
      title: share.title || '',
      description: share.description || '',
      url: shareUrl(config, share.token, share.slug),
    };

    const segments = parseSiteSegments(tail);
    if (!segments) return sendHtml(res, 404, notFoundHtml(), gateHeaders);

    const reqPath = segments.length ? `/${segments.join('/')}` : '/';
    const siteHeaders = resolveHeaderRules(site.headers || [], reqPath);
    const redirect = resolveRedirect(site.redirects || [], reqPath, {
      ident,
      search: new URL(req.url || pathname, 'http://localhost').search,
    });
    if (redirect) {
      res.writeHead(redirect.status, {
        Location: redirect.location,
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
        ...(protectedShare ? { Vary: 'Cookie' } : {}),
        ...siteHeaders,
      });
      return res.end();
    }

    const siteDir = pinnedRow
      ? siteVersionDir(sitesDir, site.id, Number(share.pinnedVersion))
      : siteContentDir(sitesDir, site);
    const effectiveSpa = pinnedRow && pinnedRow.spa !== null && pinnedRow.spa !== undefined
      ? Boolean(pinnedRow.spa)
      : Boolean(site.spa);
    let resolved = await resolveSiteFile(siteDir, segments);
    if (!resolved && effectiveSpa) {
      const last = segments[segments.length - 1] || '';
      if (!last.includes('.')) resolved = await resolveSiteFile(siteDir, ['index.html']);
    }
    if (!resolved) {
      let custom404 = null;
      try {
        const buf = await fsp.readFile(path.join(siteDir, '404.html'));
        custom404 = injectBadge(injectBanner(injectPreviewMeta(rewriteHtmlUrls(buf.toString('utf8'), ident), preview), share.bannerText), share.token);
      } catch { /* no custom 404 page */ }
      return sendHtml(res, 404, custom404 || notFoundHtml(), { ...gateHeaders, ...siteHeaders });
    }

    const contentType = contentTypeFor(resolved.filePath);
    const stat = resolved.stat;
    const etag = `"${crypto.createHash('sha1').update(`${stat.size}:${stat.mtimeMs}`).digest('base64url')}"`;
    const baseHeaders = {
      'Content-Type': contentType,
      'Cache-Control': protectedShare ? 'no-store' : 'no-cache',
      ETag: etag,
      ...(protectedShare ? { Vary: 'Cookie' } : {}),
      ...SECURITY_HEADERS,
      ...siteHeaders,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, baseHeaders);
      return res.end();
    }

    if (isHtmlType(contentType)) {
      const maxViews = share.maxViews === null || share.maxViews === undefined ? null : Number(share.maxViews);
      if (maxViews !== null && Number(share.viewCount || 0) >= maxViews) {
        return sendHtml(res, 410, limitReachedHtml(), { ...gateHeaders, ...siteHeaders });
      }
      const raw = await fsp.readFile(resolved.filePath);
      const html = injectBadge(injectBanner(injectPreviewMeta(rewriteHtmlUrls(raw.toString('utf8'), ident), preview), share.bannerText), share.token);
      const body = Buffer.from(html);
      if (method !== 'HEAD') {
        const recorded = await store.recordView(share.id).catch(() => false);
        if (!recorded) {
          const latest = await store.getShare(share.siteId, share.id);
          const latestNow = Date.now();
          if (!latest || !shareIsAccessible(latest, latestNow)) {
            return sendHtml(res, 404, notFoundHtml(), { ...gateHeaders, ...siteHeaders });
          }
          return sendHtml(res, 410, limitReachedHtml(), { ...gateHeaders, ...siteHeaders });
        }
        const referrer = trafficReferrer(req.headers.referer, req.headers.host);
        const visitorHash = crypto
          .createHmac('sha256', config.apiToken)
          .update(`${clientIp(req, config)}\n${req.headers['user-agent'] || ''}`)
          .digest('base64url')
          .slice(0, 32);
        try {
          await store.recordTraffic({ shareId: share.id, path: reqPath, referrer, visitorHash });
        } catch (err) {
          logger.error?.(JSON.stringify({
            level: 'error',
            msg: 'traffic record failed',
            shareId: share.id,
            error: err?.message || String(err),
          }));
        }
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Length': body.length });
      return res.end(method === 'HEAD' ? undefined : body);
    }
    if (contentType.startsWith('text/css')) {
      const raw = await fsp.readFile(resolved.filePath);
      const body = Buffer.from(rewriteCssUrls(raw.toString('utf8'), ident));
      res.writeHead(200, { ...baseHeaders, 'Content-Length': body.length });
      return res.end(method === 'HEAD' ? undefined : body);
    }
    const range = parseRangeHeader(req.headers.range, stat.size);
    if (range?.invalid) {
      res.writeHead(416, {
        ...baseHeaders,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes */${stat.size}`,
        'Content-Length': 0,
      });
      return res.end();
    }
    if (range) {
      const length = range.end - range.start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
        'Content-Length': length,
      });
      if (method === 'HEAD') return res.end();
      await pipeline(fs.createReadStream(resolved.filePath, { start: range.start, end: range.end }), res);
      return;
    }
    res.writeHead(200, { ...baseHeaders, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size });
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
      if (token.startsWith('site:')) {
        const reportedSite = await store.getSite(token.slice('site:'.length)).catch(() => null);
        siteId = reportedSite?.id || null;
      } else {
        let share = await store.getShareByToken(token).catch(() => null);
        if (!share && SLUG_RE.test(token)) share = await store.getShareBySlug(token).catch(() => null);
        siteId = share?.siteId || null;
      }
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
    await emitEvent('report.created', { report: serializeReport(row) });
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

  async function enforceOwnerBoundary(req, res, method, pathname, url, auth) {
    const owner = auth && !auth.root ? String(auth.owner || '') : '';
    if (!owner) return true;
    if (pathname === '/v1/meta' || pathname === '/v1/auth/whoami' || pathname === '/v1/sites/preflight') return true;
    if (/^\/v1\/(?:tokens|quotas|webhooks|audit|reports|gc)(?:\/|$)/.test(pathname)
      || pathname === '/v1/stats'
      || pathname === '/v1/domains') {
      sendError(res, 403, 'forbidden_owner_scope', 'this endpoint is not available to owner-scoped API tokens');
      return false;
    }
    if (pathname === '/v1/analytics/sites') {
      sendError(res, 403, 'forbidden_owner_scope', 'owner-scoped API tokens must query analytics with a site_id');
      return false;
    }
    if (pathname.startsWith('/v1/analytics/')) {
      const siteId = url.searchParams.get('site_id');
      if (!siteId) {
        sendError(res, 403, 'owner_scope_required', 'owner-scoped API tokens must pass site_id for analytics');
        return false;
      }
      const site = await store.getSite(siteId);
      if (!site || String(site.owner || '') !== owner) {
        sendError(res, 404, 'site_not_found', 'site not found');
        return false;
      }
    }
    if (['/v1/sites', '/v1/sites/export.csv', '/v1/sites/restore', '/v1/shares', '/v1/shares/export.csv', '/v1/publish'].includes(pathname)) {
      const requested = url.searchParams.get('owner');
      if (requested !== null && requested !== '' && requested !== owner) {
        sendError(res, 403, 'forbidden_owner', 'owner-scoped API token cannot act on another owner');
        return false;
      }
      const forceOwner = pathname === '/v1/publish'
        || (method === 'GET' && ['/v1/sites', '/v1/sites/export.csv', '/v1/shares', '/v1/shares/export.csv'].includes(pathname))
        || (pathname === '/v1/sites' && method === 'POST');
      if (forceOwner) url.searchParams.set('owner', owner);
    }
    const siteMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)(?:\/|$)/.exec(pathname);
    if (siteMatch && !['preflight', 'batch', 'export.csv', 'restore'].includes(siteMatch[1])) {
      const site = await store.getSite(siteMatch[1]);
      if (!site || String(site.owner || '') !== owner) {
        sendError(res, 404, 'site_not_found', 'site not found');
        return false;
      }
    }
    return true;
  }

  // v0.17: full-site backup package export (manifest.json + all retained versions).
  async function handleBackupExport(res, site) {
    const versionRows = (await store.listSiteVersions(site.id))
      .slice()
      .sort((a, b) => Number(a.version) - Number(b.version));
    const versionInputs = [];
    let currentVersion = Number(site.currentVersion || 0);
    if (versionRows.length === 0) {
      // Legacy flat site (currentVersion=0): normalize to version 1 in the backup.
      const dir = path.join(sitesDir, site.id);
      let stat = null;
      try { stat = await fsp.stat(dir); } catch { stat = null; }
      if (!stat || !stat.isDirectory()) {
        return sendError(res, 404, 'site_files_missing', 'site files are missing');
      }
      versionInputs.push({
        version: 1,
        note: 'legacy',
        spa: Boolean(site.spa),
        sha256: site.sha256 || null,
        createdAt: site.createdAt,
        dir,
        legacy: true,
      });
      currentVersion = 1;
    } else {
      if (!versionRows.some((row) => Number(row.version) === currentVersion)) {
        currentVersion = Number(versionRows[versionRows.length - 1].version);
      }
      for (const row of versionRows) {
        const dir = siteVersionDir(sitesDir, site.id, Number(row.version));
        let stat = null;
        try { stat = await fsp.stat(dir); } catch { stat = null; }
        if (!stat || !stat.isDirectory()) {
          return sendError(res, 404, 'site_files_missing', `site version v${row.version} files are missing`);
        }
        versionInputs.push({
          version: Number(row.version),
          note: row.note || '',
          spa: row.spa === null || row.spa === undefined ? null : Boolean(row.spa),
          sha256: row.sha256 || null,
          createdAt: row.createdAt,
          dir,
        });
      }
    }
    const built = [];
    for (const input of versionInputs) {
      const manifest = await buildSiteManifest(input.dir);
      built.push({ ...input, manifest });
    }
    const backupManifest = buildBackupManifest({
      site,
      versions: built,
      currentVersion,
      instance: config.publicBaseUrl,
    });
    await fsp.mkdir(tmpDir, { recursive: true });
    const zipPath = path.join(tmpDir, `backup-${site.id}-${crypto.randomBytes(6).toString('hex')}.zip`);
    try {
      await writeBackupZip({
        manifest: backupManifest,
        versionDirs: new Map(built.map((v) => [Number(v.version), v.dir])),
        zipPath,
      });
      const stat = await fsp.stat(zipPath);
      const filename = `${sanitizeFilename(site.name || site.id)}-backup.zip`;
      await audit('site.backup', 'site', site.id, {
        format: `fd-pages-site-backup@${backupManifest.manifestVersion}`,
        digest: backupManifest.digest,
        currentVersion: backupManifest.currentVersion,
        versionCount: backupManifest.versions.length,
        fileCount: backupManifest.fileCount,
        totalBytes: backupManifest.totalBytes,
        legacy: backupManifest.source.legacy,
      });
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
        'X-FD-Pages-Backup-Digest': backupManifest.digest,
      });
      try {
        await pipeline(fs.createReadStream(zipPath), res);
      } finally {
        await fsp.rm(zipPath, { force: true }).catch(() => {});
      }
    } catch (err) {
      await fsp.rm(zipPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  // v0.17: portable restore from a backup package into a brand new site id.
  async function handleSiteRestore(req, res, url, auth) {
    const hasName = url.searchParams.has('name');
    const rawName = hasName ? String(url.searchParams.get('name') || '').trim() : '';
    if (hasName && (!rawName || rawName.length > 120)) {
      throw new HttpError(400, 'invalid_name', 'name must be 1-120 characters');
    }
    const rawRename = url.searchParams.get('rename');
    let rename = false;
    if (rawRename !== null && rawRename !== '') {
      const flag = rawRename.toLowerCase();
      if (['1', 'true', 'yes'].includes(flag)) rename = true;
      else if (['0', 'false', 'no'].includes(flag)) rename = false;
      else throw new HttpError(400, 'invalid_rename', 'rename must be 1 or 0');
    }
    const rawOwner = url.searchParams.has('owner') ? String(url.searchParams.get('owner') || '').trim() : '';
    if (rawOwner.length > 120) throw new HttpError(400, 'invalid_owner', 'owner must be at most 120 characters');
    const scopedOwner = auth && !auth.root && auth.owner ? String(auth.owner) : '';
    if (scopedOwner && rawOwner && rawOwner !== scopedOwner) {
      return sendError(res, 403, 'forbidden_owner', 'owner-scoped API token cannot restore a site for another owner');
    }

    await fsp.mkdir(tmpDir, { recursive: true });
    const rand = crypto.randomBytes(6).toString('hex');
    const zipPath = path.join(tmpDir, `restore-${rand}.zip`);
    const workRoot = path.join(tmpDir, `restore-${rand}`);
    try {
      const encoded = String(req.headers['x-fd-pages-encoding'] || '').toLowerCase() === 'base64';
      await saveStreamToFile(req, zipPath, config.maxBackupBytes, { base64: encoded });

      let backup;
      try {
        backup = await readAndVerifyBackupZip(zipPath, {
          workRoot,
          limits: {
            maxManifestBytes: 4 * 1024 * 1024,
            maxFiles: MAX_SITE_VERSION_LIMIT * Math.max(1, Number(config.maxFiles) || 2000),
            maxFileBytes: config.maxFileBytes,
            maxTotalBytes: config.maxBackupBytes,
            maxVersions: MAX_SITE_VERSION_LIMIT,
          },
        });
      } catch (err) {
        if (err instanceof BackupError) throw new HttpError(err.status, err.code, err.message);
        throw err;
      }
      const { manifest } = backup;

      const manifestOwner = String(manifest.site.owner || '');
      if (scopedOwner && manifestOwner && manifestOwner !== scopedOwner) {
        return sendError(res, 403, 'forbidden_owner', 'owner-scoped API token cannot restore a site owned by another owner');
      }
      const effectiveOwner = scopedOwner || rawOwner || manifestOwner;

      const requestedName = rawName || manifest.site.name;
      const existingSites = await store.listSites();
      const existingNames = new Set(existingSites.map((s) => String(s.name || '').trim()));
      let targetName = requestedName;
      let renamed = false;
      if (existingNames.has(targetName)) {
        if (!rename) {
          return sendError(
            res,
            409,
            'site_name_conflict',
            `a site named "${targetName}" already exists; pass name=<new name> or rename=1 to restore under a different name`,
          );
        }
        targetName = nextRestoredName(targetName, existingNames);
        renamed = true;
      }

      const usage = await store.getUsage();
      if (usage.sites + 1 > config.maxSites) {
        throw new HttpError(429, 'quota_exceeded', `site quota exceeded (${config.maxSites})`);
      }
      if (usage.bytes + manifest.totalBytes > config.maxTotalBytes) {
        throw new HttpError(429, 'quota_exceeded', 'storage quota exceeded');
      }
      await assertOwnerQuota(effectiveOwner, { additionalSites: 1, additionalBytes: manifest.totalBytes });

      const scanResults = new Map();
      for (const version of backup.versions) {
        const scan = config.scanMode === 'off'
          ? { status: 'clean', findings: [] }
          : await scanSiteDir(version.dir, config);
        scanResults.set(version.version, scan);
        if (config.scanMode === 'block' && scan.status === 'flagged') {
          await audit('site.scan_blocked', 'system', 'site.restore', {
            action: 'site.restore',
            sourceSiteId: manifest.source.siteId,
            name: targetName,
            owner: effectiveOwner,
            version: version.version,
            findings: scan.findings.slice(0, 20),
          });
          throw new HttpError(422, 'content_blocked', `content blocked by safety scan: ${summarizeScanFindings(scan.findings)}`);
        }
      }

      const currentVersion = manifest.versions.find((v) => v.version === manifest.currentVersion);
      const currentScan = scanResults.get(currentVersion.version) || { status: 'clean', findings: [] };
      const newId = newSiteId();
      const siteDir = path.join(sitesDir, newId);
      const scannedAt = config.scanMode === 'off' ? null : new Date();
      const row = await store.createSite({
        id: newId,
        name: targetName,
        sha256: currentVersion.sha256,
        fileCount: currentVersion.fileCount,
        totalBytes: currentVersion.totalBytes,
        spa: Boolean(manifest.site.spa),
        currentVersion: currentVersion.version,
        maxVersions: manifest.site.maxVersions,
        owner: effectiveOwner,
        projectId: manifest.site.projectId,
        taskId: manifest.site.taskId,
        source: manifest.site.source,
        tags: manifest.site.tags,
        allowIndex: manifest.site.allowIndex,
        scanStatus: currentScan.status,
        scanFindings: currentScan.findings,
        scannedAt,
        expiresAt: manifest.site.expiresAt ? new Date(manifest.site.expiresAt) : null,
        redirects: manifest.site.redirects,
        headers: manifest.site.headers,
      });
      try {
        for (const version of backup.versions) {
          const destDir = siteVersionDir(sitesDir, newId, version.version);
          await fsp.mkdir(path.dirname(destDir), { recursive: true });
          await fsp.rename(version.dir, destDir);
          const scan = scanResults.get(version.version) || { status: 'clean', findings: [] };
          await store.createSiteVersion({
            id: newVersionId(),
            siteId: newId,
            version: version.version,
            sha256: version.sha256,
            fileCount: version.fileCount,
            totalBytes: version.totalBytes,
            note: version.note,
            spa: version.spa,
            scanStatus: scan.status,
            scanFindings: scan.findings,
            scannedAt,
          });
        }
      } catch (err) {
        await store.deleteSite(newId).catch(() => {});
        await fsp.rm(siteDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }

      const finalRow = (await store.getSite(newId)) || row;
      const restoredVersions = (await store.listSiteVersions(newId))
        .map((v) => serializeSiteVersion(v, manifest.currentVersion));
      await audit('site.restore', 'site', newId, {
        sourceSiteId: manifest.source.siteId,
        sourceInstance: manifest.source.instance,
        digest: manifest.digest,
        name: targetName,
        requestedName,
        renamed,
        owner: effectiveOwner,
        versionCount: manifest.versions.length,
        currentVersion: manifest.currentVersion,
        fileCount: manifest.fileCount,
        totalBytes: manifest.totalBytes,
        scanStatus: currentScan.status,
      });
      await emitEvent('site.created', { site: serializeSite(finalRow) });
      return sendJson(res, 201, {
        site: serializeSite(finalRow),
        restored: {
          sourceSiteId: manifest.source.siteId,
          sourceInstance: manifest.source.instance,
          digest: manifest.digest,
          currentVersion: manifest.currentVersion,
          versionCount: manifest.versions.length,
          fileCount: manifest.fileCount,
          totalBytes: manifest.totalBytes,
          renamed,
          requestedName,
          versions: restoredVersions,
        },
      });
    } finally {
      await fsp.rm(zipPath, { force: true }).catch(() => {});
      await fsp.rm(workRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function handleAdmin(req, res, method, pathname, url) {
    let auth;
    try {
      auth = await authenticateAdmin(req, method, pathname);
    } catch (err) {
      if (err instanceof HttpError && err.status === 401) {
        return sendError(res, 401, err.code, err.message, { 'WWW-Authenticate': 'Bearer' });
      }
      throw err;
    }
    req.fdPagesAuth = auth;
    if (!(await enforceOwnerBoundary(req, res, method, pathname, url, auth))) return;

    if (pathname === '/v1/auth/whoami' && method === 'GET') {
      return sendJson(res, 200, {
        auth: {
          root: Boolean(auth.root),
          id: auth.id,
          name: auth.name,
          owner: auth.owner || '',
          scopes: auth.scopes || [],
        },
      });
    }
    if (pathname === '/v1/meta' && method === 'GET') {
      return sendJson(res, 200, {
        name: 'fd-pages',
        version: config.version,
        publicBaseUrl: config.publicBaseUrl,
        capabilities: [
          'sites.versions',
          'sites.export',
          'sites.backup',
          'sites.restore',
          'shares.slug',
          'shares.qr',
          'shares.rotate_token',
          'shares.max_views',
          'shares.access_code',
          'shares.batch',
          'shares.analytics',
          'shares.search',
          'sites.clone',
          'sites.search',
          'sites.expire',
          'sites.batch',
          'sites.deploy_tokens',
          'sites.redirects',
          'sites.headers',
          'sites.preflight',
          'sites.version_diff',
          'shares.preview',
          'shares.qr_png',
          'analytics.traffic',
          'analytics.export',
          'sites.tags',
          'webhooks.events',
          'webhooks.deliveries',
          'audit.export',
          'api_tokens',
          'quotas.owner',
          'sites.export_csv',
          'sites.suspend',
          'sites.draft_versions',
          'sites.manifest',
          'sites.clone_version',
          'shares.pinned_version',
          'shares.ip_allowlist',
          'shares.batch_access',
          'shares.export_csv',
          'shares.schedule',
          'shares.review_banner',
          'shares.download',
          'shares.clone',
          'shares.max_downloads',
          'analytics.downloads',
          'sites.version_schedule',
          'sites.deploy_token_rotate',
          'sites.deploy_draft',
          'webhooks.site_filter',
          'sites.version_retention',
          'audit.time_range',
          'audit.pagination',
          'admin_console',
          'upload.html',
          'unlock.json',
          'range',
          'sites.custom_domains',
          'sites.domain_verify',
          'sites.domain_activation_check',
          'sites.domain_activate',
          'sites.allow_index',
          'content.safety_scan',
          'sites.rescan',
          'sites.git_deploy',
          'uploads.base64',
          'api_tokens.owner_scope',
          'auth.whoami',
        ],
        webhookEvents: WEBHOOK_EVENTS,
        limits: {
          maxSiteBytes: config.maxSiteBytes,
          maxFiles: config.maxFiles,
          maxFileBytes: config.maxFileBytes,
          maxTtlHours: config.maxTtlHours,
          maxShareMaxViews: MAX_SHARE_MAX_VIEWS,
          maxShareMaxDownloads: MAX_SHARE_MAX_DOWNLOADS,
          maxSiteVersions: config.maxSiteVersions,
          maxSites: config.maxSites,
          maxTotalBytes: config.maxTotalBytes,
          maxRedirects: MAX_REDIRECTS,
          maxHeaderRules: MAX_HEADER_RULES,
          analyticsRetentionDays: config.analyticsRetentionDays,
          maxTags: MAX_SITE_TAGS,
          maxAllowedCidrs: config.maxAllowedCidrs || MAX_ALLOWED_CIDRS,
          maxBannerTextLength: MAX_BANNER_TEXT_LENGTH,
          maxSiteVersionLimit: MAX_SITE_VERSION_LIMIT,
          maxWebhooks: config.maxWebhooks,
          maxWebhookEvents: MAX_WEBHOOK_EVENTS,
          maxWebhookSiteIds: MAX_WEBHOOK_SITE_IDS,
          webhookMaxAttempts: config.webhookMaxAttempts,
          webhookTimeoutMs: config.webhookTimeoutMs,
          webhookDeliveryRetentionDays: config.webhookDeliveryRetentionDays,
          maxApiTokens: config.maxApiTokens,
          apiTokenMaxTtlHours: config.apiTokenMaxTtlHours,
          maxSuspendReasonLength: MAX_SUSPEND_REASON,
          maxDomainsPerSite: config.maxDomainsPerSite,
          customDomainCnameTarget: config.customDomainCnameTarget,
          customDomainEdgeIps: Array.isArray(config.customDomainEdgeIps) ? [...config.customDomainEdgeIps] : [],
          domainCheckTimeoutMs: config.domainCheckTimeoutMs,
          scanMode: config.scanMode,
          scanMaxFiles: config.scanMaxFiles,
          scanMaxFileBytes: config.scanMaxFileBytes,
          base64UploadMaxBytes: config.base64UploadMaxBytes,
          maxBackupBytes: config.maxBackupBytes,
          gitFetchTimeoutMs: config.gitFetchTimeoutMs,
        },
      });
    }
    if (pathname === '/v1/tokens' && method === 'GET') {
      const rows = await store.listApiTokens();
      return sendJson(res, 200, {
        tokens: rows.map((row) => serializeApiToken(row)),
        total: rows.length,
        limits: { maxApiTokens: config.maxApiTokens, apiTokenMaxTtlHours: config.apiTokenMaxTtlHours },
      });
    }
    if (pathname === '/v1/tokens' && method === 'POST') {
      const body = await readJsonBody(req, 16 * 1024);
      const input = parseApiTokenInput(body);
      const existing = await store.listApiTokens();
      const nowMs = Date.now();
      const activeCount = existing.filter((row) => !row.revokedAt
        && (!row.expiresAt || new Date(row.expiresAt).getTime() > nowMs)).length;
      if (activeCount >= config.maxApiTokens) {
        throw new HttpError(429, 'token_limit', `active API token limit reached (${config.maxApiTokens})`);
      }
      const raw = newApiToken();
      const row = await store.createApiToken({
        id: newApiTokenId(),
        name: input.name,
        owner: input.owner || '',
        tokenHash: crypto.createHash('sha256').update(raw).digest('hex'),
        tokenHint: raw.slice(-6),
        scopes: input.scopes,
        expiresAt: input.expiresAt,
      });
      await audit('api_token.create', 'api_token', row.id, {
        name: row.name,
        owner: row.owner || '',
        scopes: row.scopes,
        hint: row.tokenHint,
        ...(row.expiresAt ? { expiresAt: new Date(row.expiresAt).toISOString() } : {}),
      });
      return sendJson(res, 201, { token: serializeApiToken(row, { includeToken: true, token: raw }) });
    }
    const tokenRotateMatch = /^\/v1\/tokens\/([A-Za-z0-9_]+)\/rotate$/.exec(pathname);
    if (tokenRotateMatch && method === 'POST') {
      const existing = await store.getApiToken(tokenRotateMatch[1]);
      if (!existing) return sendError(res, 404, 'token_not_found', 'api token not found');
      if (existing.revokedAt) return sendError(res, 409, 'token_revoked', 'revoked api token cannot be rotated');
      const raw = newApiToken();
      const row = await store.rotateApiToken(existing.id, {
        tokenHash: crypto.createHash('sha256').update(raw).digest('hex'),
        tokenHint: raw.slice(-6),
      });
      if (!row) return sendError(res, 404, 'token_not_found', 'api token not found');
      await audit('api_token.rotate', 'api_token', row.id, {
        name: row.name,
        scopes: row.scopes,
        hint: row.tokenHint,
      });
      return sendJson(res, 200, { token: serializeApiToken(row, { includeToken: true, token: raw }) });
    }
    const tokenMatch = /^\/v1\/tokens\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (tokenMatch && method === 'GET') {
      const row = await store.getApiToken(tokenMatch[1]);
      if (!row) return sendError(res, 404, 'token_not_found', 'api token not found');
      return sendJson(res, 200, { token: serializeApiToken(row) });
    }
    if (tokenMatch && method === 'DELETE') {
      const existing = await store.getApiToken(tokenMatch[1]);
      if (!existing) return sendError(res, 404, 'token_not_found', 'api token not found');
      if (existing.revokedAt) {
        return sendJson(res, 200, { ok: true, token: serializeApiToken(existing), alreadyRevoked: true });
      }
      const row = await store.revokeApiToken(existing.id);
      if (!row) return sendError(res, 404, 'token_not_found', 'api token not found');
      await audit('api_token.revoke', 'api_token', row.id, {
        name: row.name,
        scopes: row.scopes,
        hint: row.tokenHint,
      });
      return sendJson(res, 200, { ok: true, token: serializeApiToken(row), alreadyRevoked: false });
    }
    if (pathname === '/v1/quotas' && method === 'GET') {
      const rows = await store.listOwnerQuotas();
      const quotas = [];
      for (const row of rows) {
        quotas.push({
          ...serializeOwnerQuota(row),
          usage: await store.getOwnerUsage(row.owner),
        });
      }
      return sendJson(res, 200, {
        quotas,
        total: quotas.length,
        global: { maxSites: config.maxSites, maxTotalBytes: config.maxTotalBytes },
      });
    }
    const quotaMatch = /^\/v1\/quotas\/([^/]+)$/.exec(pathname);
    if (quotaMatch) {
      let owner;
      try {
        owner = validateQuotaOwner(decodeURIComponent(quotaMatch[1]));
      } catch (err) {
        if (err instanceof URIError) throw new HttpError(400, 'invalid_owner', 'owner must be valid UTF-8');
        throw err;
      }
      if (method === 'GET') {
        const row = await store.getOwnerQuota(owner);
        return sendJson(res, 200, {
          owner,
          quota: serializeOwnerQuota(row),
          usage: await store.getOwnerUsage(owner),
          global: { maxSites: config.maxSites, maxTotalBytes: config.maxTotalBytes },
        });
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req, 16 * 1024);
        const patch = parseOwnerQuotaPatch(body);
        const existing = await store.getOwnerQuota(owner);
        const merged = {
          maxSites: Object.prototype.hasOwnProperty.call(patch, 'maxSites')
            ? patch.maxSites
            : (existing ? existing.maxSites : null),
          maxTotalBytes: Object.prototype.hasOwnProperty.call(patch, 'maxTotalBytes')
            ? patch.maxTotalBytes
            : (existing ? existing.maxTotalBytes : null),
          maxShares: Object.prototype.hasOwnProperty.call(patch, 'maxShares')
            ? patch.maxShares
            : (existing ? existing.maxShares : null),
        };
        const row = await store.setOwnerQuota(owner, merged);
        await audit('owner_quota.set', 'owner_quota', owner, { ...merged, fields: Object.keys(patch) });
        return sendJson(res, 200, {
          quota: serializeOwnerQuota(row),
          usage: await store.getOwnerUsage(owner),
        });
      }
      if (method === 'DELETE') {
        const deleted = await store.deleteOwnerQuota(owner);
        if (deleted) await audit('owner_quota.delete', 'owner_quota', owner, {});
        return sendJson(res, 200, { ok: true, owner, deleted });
      }
    }
    if (pathname === '/v1/publish' && method === 'POST') return handlePublish(req, res, url);
    if (pathname === '/v1/sites/restore') {
      if (method !== 'POST') return sendError(res, 405, 'method_not_allowed', 'method not allowed');
      return handleSiteRestore(req, res, url, auth);
    }
    if (pathname === '/v1/sites' && method === 'POST') return handleUpload(req, res, url);
    if (pathname === '/v1/sites' && method === 'GET') {
      const rawSort = (url.searchParams.get('sort') || 'created').toLowerCase();
      if (!['created', 'name', 'bytes', 'files'].includes(rawSort)) {
        throw new HttpError(400, 'invalid_sort', 'sort must be one of created, name, bytes, files');
      }
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      let tag = null;
      try {
        tag = normalizeTagFilter(url.searchParams.get('tag'));
      } catch (err) {
        if (err instanceof SiteTagError) throw new HttpError(400, err.code, err.message);
        throw err;
      }
      const { limit, offset } = parsePagination(url);
      const suspendedFilter = parseSuspendedFilter(url.searchParams.get('suspended'));
      const filters = {
        owner: url.searchParams.get('owner') || '',
        projectId: url.searchParams.get('project_id') || '',
        taskId: url.searchParams.get('task_id') || '',
        source: url.searchParams.get('source') || '',
        q,
        tag: tag || '',
        suspended: suspendedFilter,
      };
      const sites = await store.listSites(filters);
      const createdAt = (s) => new Date(s.createdAt || 0).getTime();
      sites.sort((a, b) => {
        if (rawSort === 'name') return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
        if (rawSort === 'bytes') return (b.totalBytes - a.totalBytes) || createdAt(b) - createdAt(a) || b.id.localeCompare(a.id);
        if (rawSort === 'files') return (b.fileCount - a.fileCount) || createdAt(b) - createdAt(a) || b.id.localeCompare(a.id);
        return createdAt(b) - createdAt(a) || b.id.localeCompare(a.id);
      });
      const total = sites.length;
      const page = sites.slice(offset, offset + limit);
      const out = [];
      for (const s of page) {
        const shares = await store.listShares(s.id);
        out.push({
          ...serializeSite(s),
          shares: shares.filter((sh) => !sh.revokedAt).map((sh) => shareView(config, sh)),
        });
      }
      return sendJson(res, 200, {
        sites: out,
        total,
        limit,
        offset,
        sort: rawSort,
        q,
        tag,
        suspended: suspendedFilter === undefined ? null : (suspendedFilter ? '1' : '0'),
      });
    }
    if (pathname === '/v1/sites/export.csv' && method === 'GET') {
      const rawSort = (url.searchParams.get('sort') || 'created').toLowerCase();
      if (!['created', 'name', 'bytes', 'files'].includes(rawSort)) {
        throw new HttpError(400, 'invalid_sort', 'sort must be one of created, name, bytes, files');
      }
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      let tag = null;
      try {
        tag = normalizeTagFilter(url.searchParams.get('tag'));
      } catch (err) {
        if (err instanceof SiteTagError) throw new HttpError(400, err.code, err.message);
        throw err;
      }
      const suspendedFilter = parseSuspendedFilter(url.searchParams.get('suspended'));
      const filters = {
        owner: url.searchParams.get('owner') || '',
        projectId: url.searchParams.get('project_id') || '',
        taskId: url.searchParams.get('task_id') || '',
        source: url.searchParams.get('source') || '',
        q,
        tag: tag || '',
        suspended: suspendedFilter,
      };
      const sites = await store.listSites(filters);
      const createdAt = (s) => new Date(s.createdAt || 0).getTime();
      sites.sort((a, b) => {
        if (rawSort === 'name') return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
        if (rawSort === 'bytes') return (b.totalBytes - a.totalBytes) || createdAt(b) - createdAt(a) || b.id.localeCompare(a.id);
        if (rawSort === 'files') return (b.fileCount - a.fileCount) || createdAt(b) - createdAt(a) || b.id.localeCompare(a.id);
        return createdAt(b) - createdAt(a) || b.id.localeCompare(a.id);
      });
      const nowMs = Date.now();
      const lines = ['id,name,owner,project_id,task_id,source,tags,created_at,expires_at,expired,current_version,bytes,files,versions,shares,active_shares,suspended'];
      for (const site of sites) {
        const versions = await store.listSiteVersions(site.id);
        const shares = await store.listShares(site.id);
        const activeShares = shares.filter((sh) => !sh.revokedAt
          && (!sh.expiresAt || new Date(sh.expiresAt).getTime() > nowMs));
        lines.push([
          site.id,
          site.name || '',
          site.owner || '',
          site.projectId || '',
          site.taskId || '',
          site.source || '',
          (site.tags || []).join(';'),
          site.createdAt ? new Date(site.createdAt).toISOString() : '',
          site.expiresAt ? new Date(site.expiresAt).toISOString() : '',
          isSiteExpired(site, nowMs) ? 'true' : 'false',
          site.currentVersion,
          site.totalBytes,
          site.fileCount,
          versions.length,
          shares.length,
          activeShares.length,
          isSiteSuspended(site) ? 'true' : 'false',
        ].map(csvCell).join(','));
      }
      const body = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      const day = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="fd-pages-sites-${day}.csv"`,
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      return res.end(body);
    }
    if (pathname === '/v1/sites/preflight' && method === 'POST') {
      const strict = ['1', 'true'].includes(String(url.searchParams.get('strict') || '').toLowerCase());
      const upload = await receiveUpload(req);
      try {
        const report = await analyzeSiteDir(upload.stageDir, { strict });
        const securityScan = upload.scan || { status: 'clean', findings: [], scannedFiles: 0, scannedBytes: 0, truncated: false };
        const securityBlocked = strict && securityScan.status === 'flagged';
        const errors = [...report.errors];
        if (securityBlocked) {
          errors.push({
            code: 'content_blocked',
            file: securityScan.findings[0]?.file || '',
            message: `content blocked by safety scan: ${summarizeScanFindings(securityScan.findings)}`,
          });
        }
        const payload = {
          ...report,
          ok: Boolean(report.ok) && !securityBlocked,
          errors,
          securityScan,
          upload: {
            sha256: upload.sha256,
            fileCount: upload.fileCount,
            totalBytes: upload.totalBytes,
          },
        };
        await audit('site.preflight', 'system', 'preflight', {
          ok: payload.ok,
          strict,
          fileCount: upload.fileCount,
          totalBytes: upload.totalBytes,
          errors: payload.errors.length,
          warnings: payload.warnings.length,
          brokenLinks: payload.summary.brokenLinks,
          scanStatus: securityScan.status,
        });
        return sendJson(res, 200, payload);
      } finally {
        await upload.cleanup();
      }
    }
    if (pathname === '/v1/sites/batch' && method === 'POST') {
      const body = await readJsonBody(req, 16 * 1024);
      const action = body.action;
      if (!['delete', 'set_expires', 'clear_expires', 'set_tags', 'suspend', 'resume'].includes(action)) {
        throw new HttpError(400, 'invalid_action', 'action must be one of delete, set_expires, clear_expires, set_tags, suspend, resume');
      }
      const rawIds = body.site_ids;
      if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 100) {
        throw new HttpError(400, 'invalid_site_ids', 'site_ids must be an array of 1-100 site ids');
      }
      const ids = [];
      for (const raw of rawIds) {
        if (typeof raw !== 'string' || !/^[A-Za-z0-9_]{3,64}$/.test(raw.trim())) {
          throw new HttpError(400, 'invalid_site_ids', 'site_ids must contain valid site ids');
        }
        const id = raw.trim();
        if (!ids.includes(id)) ids.push(id);
      }
      const batchAuthOwner = req.fdPagesAuth && !req.fdPagesAuth.root ? String(req.fdPagesAuth.owner || '') : '';
      if (batchAuthOwner) {
        for (const siteId of ids) {
          const ownedSite = await store.getSite(siteId);
          if (!ownedSite || String(ownedSite.owner || '') !== batchAuthOwner) {
            return sendError(res, 404, 'site_not_found', 'site not found');
          }
        }
      }
      let expiresAt = null;
      let batchTags = null;
      let batchReasonInput;
      if (action === 'suspend' && Object.prototype.hasOwnProperty.call(body, 'reason')) {
        if (body.reason !== null && typeof body.reason !== 'string') {
          throw new HttpError(400, 'invalid_reason', 'reason must be a string');
        }
        batchReasonInput = (body.reason || '').trim().slice(0, MAX_SUSPEND_REASON);
      }
      if (action === 'set_expires') {
        if (!Object.prototype.hasOwnProperty.call(body, 'expires_at')) {
          throw new HttpError(400, 'invalid_expires_at', 'expires_at is required for set_expires');
        }
        expiresAt = parseSiteExpiresAt(body.expires_at);
        if (!expiresAt) {
          throw new HttpError(400, 'invalid_expires_at', 'expires_at is required for set_expires');
        }
      }
      if (action === 'set_tags') {
        if (!Object.prototype.hasOwnProperty.call(body, 'tags')) {
          throw new HttpError(400, 'invalid_tags', 'tags is required for set_tags');
        }
        try {
          batchTags = normalizeTags(body.tags);
        } catch (err) {
          if (err instanceof SiteTagError) throw new HttpError(400, err.code, err.message);
          throw err;
        }
      }
      const results = [];
      let succeeded = 0;
      let failed = 0;
      for (const siteId of ids) {
        const site = await store.getSite(siteId);
        if (!site) {
          results.push({ siteId, ok: false, code: 'site_not_found' });
          failed += 1;
          continue;
        }
        if (action === 'delete') {
          await store.deleteSite(site.id);
          await fsp.rm(path.join(sitesDir, site.id), { recursive: true, force: true }).catch(() => {});
          await audit('site.delete', 'site', site.id, { name: site.name, batch: true });
          await emitEvent('site.deleted', { site: serializeSite(site), batch: true });
          results.push({ siteId, ok: true });
          succeeded += 1;
          continue;
        }
        if (action === 'suspend') {
          const already = isSiteSuspended(site);
          const nextReason = batchReasonInput !== undefined
            ? batchReasonInput
            : (already ? (site.suspendReason || '') : '');
          if (already && nextReason === (site.suspendReason || '')) {
            results.push({ siteId, ok: true, site: serializeSite(site), alreadySuspended: true });
            succeeded += 1;
            continue;
          }
          const row = await store.updateSite(site.id, {
            suspendedAt: already ? site.suspendedAt : new Date(),
            suspendReason: nextReason,
          });
          if (!row) {
            results.push({ siteId, ok: false, code: 'site_not_found' });
            failed += 1;
            continue;
          }
          await audit('site.suspend', 'site', row.id, { reason: nextReason, batch: true, alreadySuspended: already });
          await emitEvent('site.suspended', { site: serializeSite(row), reason: nextReason, batch: true });
          results.push({ siteId, ok: true, site: serializeSite(row), alreadySuspended: already });
          succeeded += 1;
          continue;
        }
        if (action === 'resume') {
          if (!isSiteSuspended(site)) {
            results.push({ siteId, ok: true, site: serializeSite(site), alreadyActive: true });
            succeeded += 1;
            continue;
          }
          const row = await store.updateSite(site.id, { suspendedAt: null, suspendReason: '' });
          if (!row) {
            results.push({ siteId, ok: false, code: 'site_not_found' });
            failed += 1;
            continue;
          }
          await audit('site.resume', 'site', row.id, {
            previousReason: site.suspendReason || '',
            batch: true,
          });
          await emitEvent('site.resumed', { site: serializeSite(row), batch: true });
          results.push({ siteId, ok: true, site: serializeSite(row) });
          succeeded += 1;
          continue;
        }
        const patch = action === 'set_tags'
          ? { tags: batchTags }
          : { expiresAt: action === 'set_expires' ? expiresAt : null };
        const row = await store.updateSite(site.id, patch);
        if (!row) {
          results.push({ siteId, ok: false, code: 'site_not_found' });
          failed += 1;
          continue;
        }
        await audit('site.update', 'site', row.id, {
          fields: action === 'set_tags' ? ['tags'] : ['expiresAt'],
          ...(action === 'set_tags'
            ? { tags: batchTags }
            : { expiresAt: patch.expiresAt ? patch.expiresAt.toISOString() : null }),
          batch: true,
        });
        results.push({ siteId, ok: true, site: serializeSite(row) });
        succeeded += 1;
      }
      await audit('sites.batch', 'system', action, { action, total: ids.length, succeeded, failed });
      return sendJson(res, 200, { action, total: ids.length, succeeded, failed, results });
    }
    if (pathname === '/v1/shares/export.csv' && method === 'GET') {
      const rawStatus = url.searchParams.get('status');
      if (rawStatus && rawStatus !== 'all' && !SHARE_STATUSES.has(rawStatus)) {
        throw new HttpError(400, 'invalid_status', 'status must be one of active, scheduled, expired, revoked, all');
      }
      const status = rawStatus && rawStatus !== 'all' ? rawStatus : null;
      const rawLimit = Number(url.searchParams.get('limit') || 5000);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 10000) : 5000;
      const { rows } = await store.listAllShares({
        status,
        siteId: url.searchParams.get('site_id') || null,
        owner: url.searchParams.get('owner') || null,
        projectId: url.searchParams.get('project_id') || null,
        taskId: url.searchParams.get('task_id') || null,
        source: url.searchParams.get('source') || null,
        q: (url.searchParams.get('q') || '').trim().slice(0, 100) || null,
        limit,
        offset: 0,
      });
      const nowMs = Date.now();
      const lines = ['id,site_id,site_name,owner,project_id,task_id,source,slug,label,title,status,url,created_at,expires_at,revoked_at,view_count,max_views,has_access_code,allowed_cidrs,pinned_version,starts_at,banner_text,allow_download,download_count,max_downloads,remaining_downloads'];
      for (const row of rows) {
        const derivedStatus = shareStateOf(row, nowMs);
        const active = derivedStatus === 'active';
        lines.push([
          row.id,
          row.siteId,
          row.siteName || '',
          row.siteOwner || '',
          row.siteProjectId || '',
          row.siteTaskId || '',
          row.siteSource || '',
          row.slug || '',
          row.label || '',
          row.title || '',
          derivedStatus,
          active ? shareUrl(config, row.token, row.slug) : '',
          row.createdAt ? new Date(row.createdAt).toISOString() : '',
          row.expiresAt ? new Date(row.expiresAt).toISOString() : '',
          row.revokedAt ? new Date(row.revokedAt).toISOString() : '',
          Number(row.viewCount || 0),
          row.maxViews === null || row.maxViews === undefined ? '' : Number(row.maxViews),
          row.accessCodeHash ? 'true' : 'false',
          Array.isArray(row.allowedCidrs) ? row.allowedCidrs.join(';') : '',
          row.pinnedVersion === null || row.pinnedVersion === undefined ? '' : Number(row.pinnedVersion),
          row.startsAt ? new Date(row.startsAt).toISOString() : '',
          row.bannerText || '',
          row.allowDownload ? 'true' : 'false',
          Number(row.downloadCount || 0),
          row.maxDownloads === null || row.maxDownloads === undefined ? '' : Number(row.maxDownloads),
          row.maxDownloads === null || row.maxDownloads === undefined
            ? ''
            : Math.max(0, Number(row.maxDownloads) - Number(row.downloadCount || 0)),
        ].map(csvCell).join(','));
      }
      const body = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      const day = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="fd-pages-shares-${day}.csv"`,
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      return res.end(body);
    }
    if (pathname === '/v1/shares' && method === 'GET') {
      const rawStatus = url.searchParams.get('status');
      if (rawStatus && rawStatus !== 'all' && !SHARE_STATUSES.has(rawStatus)) {
        throw new HttpError(400, 'invalid_status', 'status must be one of active, scheduled, expired, revoked, all');
      }
      const status = rawStatus && rawStatus !== 'all' ? rawStatus : null;
      const { limit, offset } = parsePagination(url);
      const { rows, total } = await store.listAllShares({
        status,
        siteId: url.searchParams.get('site_id') || null,
        owner: url.searchParams.get('owner') || null,
        projectId: url.searchParams.get('project_id') || null,
        taskId: url.searchParams.get('task_id') || null,
        source: url.searchParams.get('source') || null,
        q: (url.searchParams.get('q') || '').trim().slice(0, 100) || null,
        limit,
        offset,
      });
      const shares = rows.map((row) => ({
        ...shareView(config, row),
        site: {
          id: row.siteId,
          name: row.siteName,
          owner: row.siteOwner || '',
          projectId: row.siteProjectId || '',
          taskId: row.siteTaskId || '',
          source: row.siteSource || '',
        },
      }));
      return sendJson(res, 200, { shares, total, limit, offset });
    }
    if (pathname === '/v1/shares/batch' && method === 'POST') {
      const body = await readJsonBody(req, 16 * 1024);
      const action = body.action;
      if (action !== 'revoke' && action !== 'renew' && action !== 'set_access') {
        throw new HttpError(400, 'invalid_action', 'action must be one of revoke, renew, set_access');
      }
      const rawIds = body.share_ids;
      if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 100) {
        throw new HttpError(400, 'invalid_share_ids', 'share_ids must be an array of 1-100 share ids');
      }
      const ids = [];
      for (const raw of rawIds) {
        if (typeof raw !== 'string' || !/^[A-Za-z0-9_]{3,64}$/.test(raw.trim())) {
          throw new HttpError(400, 'invalid_share_ids', 'share_ids must contain valid share ids');
        }
        const id = raw.trim();
        if (!ids.includes(id)) ids.push(id);
      }
      const shareBatchAuthOwner = req.fdPagesAuth && !req.fdPagesAuth.root ? String(req.fdPagesAuth.owner || '') : '';
      if (shareBatchAuthOwner) {
        for (const shareId of ids) {
          const shareRow = await store.getShareById(shareId);
          const shareSite = shareRow ? await store.getSite(shareRow.siteId) : null;
          if (!shareRow || !shareSite || String(shareSite.owner || '') !== shareBatchAuthOwner) {
            return sendError(res, 404, 'share_not_found', 'share not found');
          }
        }
      }
      let ttlHours = null;
      if (action === 'renew') {
        if (body.ttl_hours === undefined || body.ttl_hours === null || body.ttl_hours === '') {
          throw new HttpError(400, 'invalid_ttl', `ttl_hours is required (1-${config.maxTtlHours})`);
        }
        ttlHours = validateTtl(body.ttl_hours, config);
      }
      const hasAllowed = Object.prototype.hasOwnProperty.call(body, 'allowed_cidrs');
      const hasPinnedField = Object.prototype.hasOwnProperty.call(body, 'pinned_version');
      const hasVersionAlias = Object.prototype.hasOwnProperty.call(body, 'version');
      const hasPinned = hasPinnedField || hasVersionAlias;
      const hasStartsField = Object.prototype.hasOwnProperty.call(body, 'starts_at');
      const hasStartsAlias = Object.prototype.hasOwnProperty.call(body, 'startsAt');
      const hasStarts = hasStartsField || hasStartsAlias;
      const hasBannerField = Object.prototype.hasOwnProperty.call(body, 'banner_text');
      const hasBannerAlias = Object.prototype.hasOwnProperty.call(body, 'bannerText');
      const hasBanner = hasBannerField || hasBannerAlias;
      const hasDownloadField = Object.prototype.hasOwnProperty.call(body, 'allow_download');
      const hasDownloadAlias = Object.prototype.hasOwnProperty.call(body, 'allowDownload');
      const hasAllowDownload = hasDownloadField || hasDownloadAlias;
      const hasMaxDownloadsField = Object.prototype.hasOwnProperty.call(body, 'max_downloads');
      const hasMaxDownloadsAlias = Object.prototype.hasOwnProperty.call(body, 'maxDownloads');
      const hasMaxDownloads = hasMaxDownloadsField || hasMaxDownloadsAlias;
      let batchAllowedCidrs;
      let batchPinnedVersion;
      let batchStartsAt;
      let batchBannerText;
      let batchAllowDownload;
      let batchMaxDownloads;
      if (action === 'set_access') {
        if (!hasAllowed && !hasPinned && !hasStarts && !hasBanner && !hasAllowDownload && !hasMaxDownloads) {
          throw new HttpError(400, 'empty_update', 'set_access requires allowed_cidrs, pinned_version, starts_at, banner_text, allow_download and/or max_downloads');
        }
        if (hasAllowed) batchAllowedCidrs = parseAllowedCidrsInput(body.allowed_cidrs, config);
        if (hasPinned) batchPinnedVersion = parsePinnedVersionInput(hasPinnedField ? body.pinned_version : body.version);
        if (hasStarts) batchStartsAt = parseStartsAtInput(hasStartsField ? body.starts_at : body.startsAt);
        if (hasBanner) {
          const rawBanner = hasBannerField ? body.banner_text : body.bannerText;
          const parsedBanner = parseBannerTextInput(rawBanner);
          batchBannerText = parsedBanner === undefined ? '' : parsedBanner;
        }
        if (hasAllowDownload) {
          const rawAllow = hasDownloadField ? body.allow_download : body.allowDownload;
          const parsedAllow = parseAllowDownloadInput(rawAllow);
          batchAllowDownload = parsedAllow === undefined ? false : parsedAllow;
        }
        if (hasMaxDownloads) {
          const rawMaxDownloads = hasMaxDownloadsField ? body.max_downloads : body.maxDownloads;
          const parsedMaxDownloads = parseMaxDownloads(rawMaxDownloads);
          batchMaxDownloads = parsedMaxDownloads === undefined ? null : parsedMaxDownloads;
        }
      }
      const results = [];
      let succeeded = 0;
      let failed = 0;
      for (const shareId of ids) {
        const share = await store.getShareById(shareId);
        if (!share) {
          results.push({ shareId, ok: false, code: 'share_not_found' });
          failed += 1;
          continue;
        }
        if (action === 'revoke') {
          if (share.revokedAt) {
            results.push({ shareId, ok: false, code: 'already_revoked' });
            failed += 1;
            continue;
          }
          const row = await store.revokeShare(share.siteId, share.id);
          if (!row) {
            results.push({ shareId, ok: false, code: 'share_not_found' });
            failed += 1;
            continue;
          }
          await audit('share.revoke', 'share', row.id, { siteId: row.siteId, batch: true });
          await emitEvent('share.revoked', { share: shareView(config, row), batch: true });
          results.push({ shareId, ok: true });
          succeeded += 1;
          continue;
        }
        if (share.revokedAt) {
          results.push({ shareId, ok: false, code: 'share_revoked' });
          failed += 1;
          continue;
        }
        if (action === 'renew') {
          const nextExpiresAt = new Date(Date.now() + ttlHours * 3600 * 1000);
          if (share.startsAt && new Date(share.startsAt).getTime() >= nextExpiresAt.getTime()) {
            results.push({ shareId, ok: false, code: 'starts_at_after_expiry' });
            failed += 1;
            continue;
          }
          const row = await store.updateShare(share.siteId, share.id, {
            expiresAt: nextExpiresAt,
          });
          if (!row) {
            results.push({ shareId, ok: false, code: 'share_not_found' });
            failed += 1;
            continue;
          }
          await audit('share.update', 'share', row.id, {
            siteId: row.siteId,
            fields: ['expiresAt'],
            ttlHours,
            batch: true,
          });
          await emitEvent('share.updated', {
            share: shareView(config, row),
            fields: ['expiresAt'],
            ttlHours,
            batch: true,
          });
          results.push({ shareId, ok: true, share: shareView(config, row) });
          succeeded += 1;
          continue;
        }
        const patch = {};
        const fields = [];
        if (hasAllowed) {
          patch.allowedCidrs = batchAllowedCidrs;
          fields.push('allowedCidrs');
        }
        if (hasPinned) {
          if (batchPinnedVersion !== null) {
            const versionRow = await store.getSiteVersion(share.siteId, batchPinnedVersion);
            if (!versionRow) {
              results.push({ shareId, ok: false, code: 'version_not_found' });
              failed += 1;
              continue;
            }
          }
          patch.pinnedVersion = batchPinnedVersion;
          fields.push('pinnedVersion');
        }
        if (hasStarts) {
          const effectiveStarts = batchStartsAt;
          if (effectiveStarts && share.expiresAt && new Date(effectiveStarts).getTime() >= new Date(share.expiresAt).getTime()) {
            results.push({ shareId, ok: false, code: 'starts_at_after_expiry' });
            failed += 1;
            continue;
          }
          patch.startsAt = batchStartsAt;
          fields.push('startsAt');
        }
        if (hasBanner) {
          patch.bannerText = batchBannerText;
          fields.push('bannerText');
        }
        if (hasAllowDownload) {
          patch.allowDownload = batchAllowDownload;
          fields.push('allowDownload');
        }
        if (hasMaxDownloads) {
          patch.maxDownloads = batchMaxDownloads;
          fields.push('maxDownloads');
        }
        const row = await store.updateShare(share.siteId, share.id, patch);
        if (!row) {
          results.push({ shareId, ok: false, code: 'share_not_found' });
          failed += 1;
          continue;
        }
        await audit('share.update', 'share', row.id, {
          siteId: row.siteId,
          fields,
          batch: true,
          ...(hasAllowed ? { allowedCidrs: row.allowedCidrs || [] } : {}),
          ...(hasPinned ? { pinnedVersion: row.pinnedVersion ?? null } : {}),
          ...(hasStarts ? { startsAt: row.startsAt ? new Date(row.startsAt).toISOString() : null } : {}),
          ...(hasBanner ? { bannerText: row.bannerText || '' } : {}),
          ...(hasAllowDownload ? { allowDownload: Boolean(row.allowDownload) } : {}),
          ...(hasMaxDownloads ? { maxDownloads: row.maxDownloads === null || row.maxDownloads === undefined ? null : Number(row.maxDownloads) } : {}),
        });
        await emitEvent('share.updated', {
          share: shareView(config, row),
          fields,
          batch: true,
        });
        results.push({ shareId, ok: true, share: shareView(config, row) });
        succeeded += 1;
      }
      await audit('shares.batch', 'system', action, { action, total: ids.length, succeeded, failed });
      return sendJson(res, 200, { action, total: ids.length, succeeded, failed, results });
    }
    if (pathname === '/v1/stats' && method === 'GET') {
      const stats = await store.getStats();
      return sendJson(res, 200, {
        sites: stats.sites,
        bytes: stats.bytes,
        versions: stats.versions,
        viewsToday: stats.viewsToday,
        limits: {
          sites: config.maxSites,
          bytes: config.maxTotalBytes,
          uploadLimitPerWindow: config.uploadLimitPerWindow,
          uploadWindowMs: config.uploadWindowMs,
          maxSiteVersions: config.maxSiteVersions,
        },
        shares: { total: stats.shares, active: stats.activeShares, downloads: stats.downloads || 0 },
        reports: { total: stats.reports, open: stats.openReports },
        gc: {
          intervalMs: config.gcIntervalMs,
          shareRetentionHours: config.gcShareRetentionHours,
          orphanSiteRetentionHours: config.gcOrphanSiteRetentionHours,
          expiredSiteRetentionHours: config.gcExpiredSiteRetentionHours,
          tmpRetentionHours: config.gcTmpRetentionHours,
          analyticsRetentionDays: config.analyticsRetentionDays,
          webhookDeliveryRetentionDays: config.webhookDeliveryRetentionDays,
        },
      });
    }
    if (pathname === '/v1/analytics/views' && method === 'GET') {
      const { days, since, to, sinceDate } = analyticsRange(url.searchParams.get('days'));
      const siteId = url.searchParams.get('site_id') || null;
      const rows = await store.getDailyViews(since, siteId);
      const byDay = new Map(rows.map((r) => [r.day, Number(r.views || 0)]));
      const series = [];
      for (let i = 0; i < days; i += 1) {
        const d = new Date(sinceDate.getTime() + i * 86400000).toISOString().slice(0, 10);
        series.push({ day: d, views: byDay.get(d) || 0 });
      }
      return sendJson(res, 200, {
        range: { from: since, to, days },
        siteId,
        days: series,
        totalViews: series.reduce((sum, item) => sum + item.views, 0),
      });
    }
    if (pathname === '/v1/analytics/sites' && method === 'GET') {
      const { days, since, to } = analyticsRange(url.searchParams.get('days'));
      const rawLimit = Number(url.searchParams.get('limit') || 20);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 100) : 20;
      const sites = await store.getSiteDailyViews(since, limit);
      return sendJson(res, 200, {
        range: { from: since, to, days },
        sites,
      });
    }
    if (pathname === '/v1/analytics/shares' && method === 'GET') {
      const { days, since, to } = analyticsRange(url.searchParams.get('days'));
      const rawLimit = Number(url.searchParams.get('limit') || 20);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 100) : 20;
      const siteId = url.searchParams.get('site_id') || null;
      const shares = await store.getShareDailyViews(since, { siteId, limit });
      return sendJson(res, 200, {
        range: { from: since, to, days },
        siteId,
        shares,
      });
    }
    if (pathname === '/v1/analytics/overview' && method === 'GET') {
      const data = await buildAnalyticsData(store, url);
      return sendJson(res, 200, data);
    }
    if (pathname === '/v1/analytics/export' && method === 'GET') {
      const format = String(url.searchParams.get('format') || 'csv').toLowerCase();
      if (format !== 'csv') throw new HttpError(400, 'invalid_format', 'format must be csv');
      const data = await buildAnalyticsData(store, url);
      const body = Buffer.from(buildAnalyticsCsv(data), 'utf8');
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="fd-pages-analytics-${data.range.from}-${data.range.to}.csv"`,
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      return res.end(body);
    }
    if (pathname === '/v1/audit' && method === 'GET') {
      const limitRaw = Number(url.searchParams.get('limit') || 100);
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 500) : 100;
      const offsetRaw = Number(url.searchParams.get('offset') || 0);
      const offset = Number.isFinite(offsetRaw) ? Math.max(Math.floor(offsetRaw), 0) : 0;
      const action = url.searchParams.get('action') || null;
      const subjectId = url.searchParams.get('subject_id') || null;
      const { from, to } = parseAuditTimeRange(url.searchParams);
      const [rows, total] = await Promise.all([
        store.listAudit({ limit, action, subjectId, from, to, offset }),
        store.countAudit({ action, subjectId, from, to }),
      ]);
      return sendJson(res, 200, {
        events: rows.map(serializeAuditRow),
        total,
        limit,
        offset,
        from: from ? from.toISOString() : null,
        to: to ? to.toISOString() : null,
      });
    }
    if (pathname === '/v1/audit/export' && method === 'GET') {
      const format = String(url.searchParams.get('format') || 'csv').toLowerCase();
      if (format !== 'csv') throw new HttpError(400, 'invalid_format', 'format must be csv');
      const limitRaw = Number(url.searchParams.get('limit') || 5000);
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 10000) : 5000;
      const offsetRaw = Number(url.searchParams.get('offset') || 0);
      const offset = Number.isFinite(offsetRaw) ? Math.max(Math.floor(offsetRaw), 0) : 0;
      const action = url.searchParams.get('action') || null;
      const subjectId = url.searchParams.get('subject_id') || null;
      const { from, to } = parseAuditTimeRange(url.searchParams);
      const [rows, total] = await Promise.all([
        store.listAudit({ limit, action, subjectId, from, to, offset, maxLimit: 10000 }),
        store.countAudit({ action, subjectId, from, to }),
      ]);
      const lines = ['id,at,action,subject_type,subject_id,detail'];
      for (const row of rows) {
        const at = row.at ? new Date(row.at).toISOString() : '';
        lines.push([
          row.id,
          at,
          row.action,
          row.subjectType,
          row.subjectId,
          JSON.stringify(row.detail ?? {}),
        ].map(csvCell).join(','));
      }
      const body = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      const day = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="fd-pages-audit-${day}.csv"`,
        'Content-Length': body.length,
        'X-Total-Count': String(total),
        'Cache-Control': 'no-store',
      });
      return res.end(body);
    }
    if (pathname === '/v1/webhooks' && method === 'GET') {
      const rows = await store.listWebhooks();
      return sendJson(res, 200, { webhooks: rows.map((row) => serializeWebhook(row)), total: rows.length });
    }
    if (pathname === '/v1/webhooks' && method === 'POST') {
      const body = await readJsonBody(req, 16 * 1024);
      const urlValue = parseWebhookUrl(body.url);
      const description = parseWebhookDescription(body.description);
      const events = parseWebhookEventsInput(body.events);
      const rawSiteIds = Object.prototype.hasOwnProperty.call(body, 'site_ids') ? body.site_ids : body.siteIds;
      const siteIds = parseWebhookSiteIdsInput(rawSiteIds) || [];
      let enabled = true;
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'invalid_enabled', 'enabled must be a boolean');
        enabled = body.enabled;
      }
      let secret = newWebhookSecret();
      if (body.secret !== undefined && body.secret !== null && body.secret !== '') {
        if (typeof body.secret !== 'string' || body.secret.trim().length < 8 || body.secret.trim().length > 128) {
          throw new HttpError(400, 'invalid_secret', 'secret must be a string between 8 and 128 characters');
        }
        secret = body.secret.trim();
      }
      const existing = await store.listWebhooks();
      if (existing.length >= config.maxWebhooks) {
        throw new HttpError(429, 'quota_exceeded', 'webhook count quota exceeded');
      }
      const row = await store.createWebhook({
        id: newWebhookId(),
        url: urlValue,
        description,
        events,
        secret,
        enabled,
        siteIds,
      });
      await audit('webhook.create', 'webhook', row.id, { url: urlValue, description, events, enabled, siteIds });
      return sendJson(res, 201, { webhook: serializeWebhook(row, { includeSecret: true }) });
    }
    const webhookTestMatch = /^\/v1\/webhooks\/([A-Za-z0-9_]+)\/test$/.exec(pathname);
    if (webhookTestMatch && method === 'POST') {
      const webhook = await store.getWebhook(webhookTestMatch[1]);
      if (!webhook) return sendError(res, 404, 'webhook_not_found', 'webhook not found');
      if (!webhook.enabled) return sendError(res, 409, 'webhook_disabled', 'webhook is disabled');
      const delivery = await webhooks.enqueueTest(webhook);
      await audit('webhook.test', 'webhook', webhook.id, { deliveryId: delivery.id });
      return sendJson(res, 202, { ok: true, delivery: serializeWebhookDelivery(delivery) });
    }
    const webhookRotateMatch = /^\/v1\/webhooks\/([A-Za-z0-9_]+)\/rotate-secret$/.exec(pathname);
    if (webhookRotateMatch && method === 'POST') {
      const existing = await store.getWebhook(webhookRotateMatch[1]);
      if (!existing) return sendError(res, 404, 'webhook_not_found', 'webhook not found');
      const secret = newWebhookSecret();
      const row = await store.updateWebhook(existing.id, { secret });
      await audit('webhook.rotate_secret', 'webhook', existing.id, {});
      return sendJson(res, 200, { webhook: serializeWebhook(row, { includeSecret: true }) });
    }
    const webhookDeliveriesMatch = /^\/v1\/webhooks\/([A-Za-z0-9_]+)\/deliveries$/.exec(pathname);
    if (webhookDeliveriesMatch && method === 'GET') {
      const webhook = await store.getWebhook(webhookDeliveriesMatch[1]);
      if (!webhook) return sendError(res, 404, 'webhook_not_found', 'webhook not found');
      const rawLimit = Number(url.searchParams.get('limit') || 50);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 200) : 50;
      const rows = await store.listWebhookDeliveries(webhook.id, { limit });
      return sendJson(res, 200, {
        webhook: serializeWebhook(webhook),
        deliveries: rows.map(serializeWebhookDelivery),
      });
    }
    const webhookRetryMatch = /^\/v1\/webhooks\/([A-Za-z0-9_]+)\/deliveries\/([A-Za-z0-9_]+)\/retry$/.exec(pathname);
    if (webhookRetryMatch && method === 'POST') {
      const webhook = await store.getWebhook(webhookRetryMatch[1]);
      if (!webhook) return sendError(res, 404, 'webhook_not_found', 'webhook not found');
      const delivery = await store.getWebhookDelivery(webhookRetryMatch[2]);
      if (!delivery || delivery.webhookId !== webhook.id) {
        return sendError(res, 404, 'delivery_not_found', 'webhook delivery not found');
      }
      if (delivery.status === 'success') {
        return sendError(res, 409, 'delivery_already_succeeded', 'delivery already succeeded');
      }
      if (!webhook.enabled) return sendError(res, 409, 'webhook_disabled', 'webhook is disabled');
      const updated = await store.updateWebhookDelivery(delivery.id, {
        status: 'pending',
        attempts: 0,
        lastStatusCode: null,
        lastError: '',
        nextAttemptAt: new Date(),
        deliveredAt: null,
      });
      await audit('webhook.delivery.retry', 'webhook', webhook.id, { deliveryId: delivery.id });
      webhooks.kick();
      return sendJson(res, 200, { ok: true, delivery: serializeWebhookDelivery(updated) });
    }
    const webhookMatch = /^\/v1\/webhooks\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (webhookMatch && method === 'GET') {
      const webhook = await store.getWebhook(webhookMatch[1]);
      if (!webhook) return sendError(res, 404, 'webhook_not_found', 'webhook not found');
      const deliveries = await store.listWebhookDeliveries(webhook.id, { limit: 20 });
      return sendJson(res, 200, {
        webhook: serializeWebhook(webhook),
        deliveries: deliveries.map(serializeWebhookDelivery),
      });
    }
    if (webhookMatch && method === 'PATCH') {
      const existing = await store.getWebhook(webhookMatch[1]);
      if (!existing) return sendError(res, 404, 'webhook_not_found', 'webhook not found');
      const body = await readJsonBody(req, 16 * 1024);
      const patch = {};
      if (Object.prototype.hasOwnProperty.call(body, 'url')) patch.url = parseWebhookUrl(body.url);
      if (Object.prototype.hasOwnProperty.call(body, 'description')) patch.description = parseWebhookDescription(body.description);
      if (Object.prototype.hasOwnProperty.call(body, 'events')) patch.events = parseWebhookEventsInput(body.events);
      if (Object.prototype.hasOwnProperty.call(body, 'site_ids') || Object.prototype.hasOwnProperty.call(body, 'siteIds')) {
        const rawSiteIds = Object.prototype.hasOwnProperty.call(body, 'site_ids') ? body.site_ids : body.siteIds;
        patch.siteIds = parseWebhookSiteIdsInput(rawSiteIds) || [];
      }
      if (Object.prototype.hasOwnProperty.call(body, 'enabled')) {
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'invalid_enabled', 'enabled must be a boolean');
        patch.enabled = body.enabled;
      }
      if (Object.keys(patch).length === 0) {
        throw new HttpError(400, 'empty_update', 'provide at least one of url, description, events, enabled, site_ids');
      }
      const row = await store.updateWebhook(existing.id, patch);
      await audit('webhook.update', 'webhook', existing.id, {
        fields: Object.keys(patch),
        ...(patch.url !== undefined ? { url: patch.url } : {}),
        ...(patch.events !== undefined ? { events: patch.events } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.siteIds !== undefined ? { siteIds: patch.siteIds } : {}),
      });
      return sendJson(res, 200, { webhook: serializeWebhook(row) });
    }
    if (webhookMatch && method === 'DELETE') {
      const deleted = await store.deleteWebhook(webhookMatch[1]);
      if (!deleted) return sendError(res, 404, 'webhook_not_found', 'webhook not found');
      await audit('webhook.delete', 'webhook', deleted.id, { url: deleted.url });
      return sendJson(res, 200, { ok: true, id: deleted.id });
    }
    if (pathname === '/v1/gc' && method === 'POST') {
      const result = await gc.runOnce();
      await audit('admin.gc', 'system', 'gc', result);
      return sendJson(res, 200, { ok: true, result });
    }

    const deployTokensMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/deploy-tokens$/.exec(pathname);
    if (deployTokensMatch && method === 'POST') {
      const site = await store.getSite(deployTokensMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      if (isSiteSuspended(site)) return sendError(res, 409, 'site_suspended', 'site is suspended');
      const body = await readJsonBody(req, 4096);
      let label = '';
      if (body.label !== undefined && body.label !== null) {
        if (typeof body.label !== 'string') throw new HttpError(400, 'invalid_label', 'label must be a string');
        label = body.label.trim().slice(0, 120);
      }
      let expiresAt = null;
      if (body.ttl_hours !== undefined && body.ttl_hours !== null && body.ttl_hours !== '') {
        const ttlHours = validateTtl(body.ttl_hours, config);
        expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000);
      }
      const plain = newDeployToken();
      const row = await store.createDeployToken({
        id: newDeployTokenId(),
        siteId: site.id,
        tokenHash: hashDeployToken(plain),
        tokenHint: plain.slice(-6),
        label,
        expiresAt,
      });
      await audit('deploy_token.create', 'deploy_token', row.id, {
        siteId: site.id,
        label,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        hint: row.tokenHint,
      });
      return sendJson(res, 201, { deployToken: deployTokenView(config, row, { token: plain }) });
    }
    if (deployTokensMatch && method === 'GET') {
      const site = await store.getSite(deployTokensMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const rows = await store.listDeployTokens(site.id);
      return sendJson(res, 200, { deployTokens: rows.map((row) => deployTokenView(config, row)) });
    }
    const deployTokenMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/deploy-tokens\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (deployTokenMatch && method === 'DELETE') {
      const existing = await store.getDeployToken(deployTokenMatch[1], deployTokenMatch[2]);
      if (!existing) return sendError(res, 404, 'deploy_token_not_found', 'deploy token not found');
      if (existing.revokedAt) {
        return sendJson(res, 200, { ok: true, deployToken: deployTokenView(config, existing), alreadyRevoked: true });
      }
      const row = await store.revokeDeployToken(deployTokenMatch[1], deployTokenMatch[2]);
      if (!row) return sendError(res, 404, 'deploy_token_not_found', 'deploy token not found');
      await audit('deploy_token.revoke', 'deploy_token', row.id, { siteId: row.siteId, hint: row.tokenHint });
      return sendJson(res, 200, { ok: true, deployToken: deployTokenView(config, row) });
    }
    const rotateDeployTokenMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/deploy-tokens\/([A-Za-z0-9_]+)\/rotate$/.exec(pathname);
    if (rotateDeployTokenMatch && method === 'POST') {
      const existing = await store.getDeployToken(rotateDeployTokenMatch[1], rotateDeployTokenMatch[2]);
      if (!existing) return sendError(res, 404, 'deploy_token_not_found', 'deploy token not found');
      if (existing.revokedAt) return sendError(res, 409, 'deploy_token_revoked', 'revoked deploy token cannot be rotated');
      const plain = newDeployToken();
      let row;
      try {
        row = await store.rotateDeployToken(existing.siteId, existing.id, {
          tokenHash: hashDeployToken(plain),
          tokenHint: plain.slice(-6),
        });
      } catch (err) {
        if (err && err.code === 'token_taken') {
          return sendError(res, 409, 'token_taken', 'deploy token already exists');
        }
        throw err;
      }
      if (!row) return sendError(res, 409, 'deploy_token_revoked', 'revoked deploy token cannot be rotated');
      await audit('deploy_token.rotate', 'deploy_token', row.id, {
        siteId: row.siteId,
        previousHint: existing.tokenHint,
        hint: row.tokenHint,
      });
      return sendJson(res, 200, { ok: true, deployToken: deployTokenView(config, row, { token: plain }) });
    }

    const cloneMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/clone$/.exec(pathname);
    if (cloneMatch && method === 'POST') {
      const source = await store.getSite(cloneMatch[1]);
      if (!source) return sendError(res, 404, 'site_not_found', 'site not found');
      if (isSiteSuspended(source)) return sendError(res, 409, 'site_suspended', 'site is suspended');
      const body = await readJsonBody(req, 4096);
      let name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
      if (!name) name = `${source.name} copy`.slice(0, 120);
      let sourceVersion = Number(source.currentVersion || 0);
      let versionRow = null;
      const rawVersion = url.searchParams.get('version') !== null && url.searchParams.get('version') !== ''
        ? url.searchParams.get('version')
        : (body.version !== undefined && body.version !== null && body.version !== '' ? String(body.version) : null);
      if (rawVersion !== null) {
        if (!/^\d+$/.test(rawVersion) || Number(rawVersion) <= 0) {
          throw new HttpError(400, 'invalid_version', 'version must be a positive integer');
        }
        sourceVersion = Number(rawVersion);
        versionRow = await store.getSiteVersion(source.id, sourceVersion);
        if (!versionRow) return sendError(res, 404, 'version_not_found', 'site version not found');
      }
      const sourceSha = versionRow ? versionRow.sha256 : source.sha256;
      const sourceFileCount = versionRow ? Number(versionRow.fileCount) : Number(source.fileCount || 0);
      const sourceTotalBytes = versionRow ? Number(versionRow.totalBytes) : Number(source.totalBytes || 0);
      const usage = await store.getUsage();
      if (usage.sites >= config.maxSites) {
        throw new HttpError(429, 'quota_exceeded', 'site count quota exceeded');
      }
      if (usage.bytes + sourceTotalBytes > config.maxTotalBytes) {
        throw new HttpError(429, 'quota_exceeded', 'site storage quota exceeded');
      }
      await assertOwnerQuota(source.owner, {
        additionalSites: 1,
        additionalBytes: sourceTotalBytes,
      });
      const sourceDir = versionRow
        ? siteVersionDir(sitesDir, source.id, sourceVersion)
        : siteContentDir(sitesDir, source);
      try {
        const st = await fsp.stat(sourceDir);
        if (!st.isDirectory()) throw new Error('not a directory');
      } catch {
        return sendError(res, 409, 'site_files_missing', 'source site files are missing');
      }
      const newId = newSiteId();
      const finalDir = siteVersionDir(sitesDir, newId, 1);
      let row = null;
      try {
        await fsp.mkdir(path.dirname(finalDir), { recursive: true });
        await fsp.cp(sourceDir, finalDir, { recursive: true });
        row = await store.createSite({
          id: newId,
          name,
          sha256: sourceSha,
          fileCount: sourceFileCount,
          totalBytes: sourceTotalBytes,
          spa: Boolean(source.spa),
          currentVersion: 1,
          maxVersions: source.maxVersions ?? null,
          owner: source.owner || '',
          projectId: source.projectId || '',
          taskId: source.taskId || '',
          source: source.source || '',
          expiresAt: source.expiresAt || null,
          redirects: source.redirects || [],
          headers: source.headers || [],
          tags: source.tags || [],
        });
        await store.createSiteVersion({
          id: newVersionId(),
          siteId: newId,
          version: 1,
          sha256: sourceSha,
          fileCount: sourceFileCount,
          totalBytes: sourceTotalBytes,
          note: `cloned from ${source.id}@v${sourceVersion}`,
          spa: Boolean(source.spa),
        });
      } catch (err) {
        if (row) await store.deleteSite(newId).catch(() => {});
        await fsp.rm(path.join(sitesDir, newId), { recursive: true, force: true }).catch(() => {});
        throw err;
      }
      await audit('site.clone', 'site', newId, {
        sourceSiteId: source.id,
        sourceVersion,
        name,
        fileCount: sourceFileCount,
        totalBytes: sourceTotalBytes,
      });
      return sendJson(res, 201, {
        site: serializeSite(row),
        source: { siteId: source.id, version: sourceVersion },
      });
    }

    const manifestMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/manifest$/.exec(pathname);
    if (manifestMatch && method === 'GET') {
      const site = await store.getSite(manifestMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      let version = Number(site.currentVersion || 0);
      if (url.searchParams.has('version')) {
        const raw = url.searchParams.get('version') || '';
        if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
          throw new HttpError(400, 'invalid_version', 'version must be a positive integer');
        }
        version = Number(raw);
        const row = await store.getSiteVersion(site.id, version);
        if (!row) return sendError(res, 404, 'version_not_found', 'site version not found');
      } else if (version > 0) {
        const row = await store.getSiteVersion(site.id, version);
        if (!row) return sendError(res, 404, 'version_not_found', 'site version not found');
      }
      const sourceDir = version > 0
        ? siteVersionDir(sitesDir, site.id, version)
        : path.join(sitesDir, site.id);
      try {
        const st = await fsp.stat(sourceDir);
        if (!st.isDirectory()) throw new Error('not a directory');
      } catch {
        return sendError(res, 404, 'site_files_missing', 'site files are missing');
      }
      const manifest = await buildSiteManifest(sourceDir);
      return sendJson(res, 200, {
        manifestVersion: 1,
        siteId: site.id,
        version,
        currentVersion: Number(site.currentVersion || 0),
        suspended: isSiteSuspended(site),
        ...manifest,
      });
    }

    const backupMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/backup$/.exec(pathname);
    if (backupMatch && method === 'GET') {
      const site = await store.getSite(backupMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      return handleBackupExport(res, site);
    }

    const exportMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/export$/.exec(pathname);
    if (exportMatch && method === 'GET') {
      const site = await store.getSite(exportMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      let version = Number(site.currentVersion || 0);
      if (url.searchParams.has('version')) {
        const raw = url.searchParams.get('version') || '';
        if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
          throw new HttpError(400, 'invalid_version', 'version must be a positive integer');
        }
        const v = Number(raw);
        const row = await store.getSiteVersion(site.id, v);
        if (!row) return sendError(res, 404, 'version_not_found', 'site version not found');
        version = v;
      }
      const sourceDir = version > 0
        ? siteVersionDir(sitesDir, site.id, version)
        : path.join(sitesDir, site.id);
      try {
        const st = await fsp.stat(sourceDir);
        if (!st.isDirectory()) throw new Error('not a directory');
      } catch {
        return sendError(res, 404, 'site_files_missing', 'site files are missing');
      }
      await fsp.mkdir(tmpDir, { recursive: true });
      const zipPath = path.join(tmpDir, `export-${site.id}-${crypto.randomBytes(6).toString('hex')}.zip`);
      const built = await buildStoredZip(sourceDir, zipPath);
      let stat;
      try {
        stat = await fsp.stat(zipPath);
      } catch (err) {
        await fsp.rm(zipPath, { force: true }).catch(() => {});
        throw err;
      }
      const baseName = sanitizeFilename(site.name || site.id);
      const filename = `${baseName}${version > 0 ? `-v${version}` : ''}.zip`;
      await audit('site.export', 'site', site.id, {
        version,
        fileCount: built.fileCount,
        bytes: built.totalBytes,
      });
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
      });
      try {
        await pipeline(fs.createReadStream(zipPath), res);
      } finally {
        await fsp.rm(zipPath, { force: true }).catch(() => {});
      }
      return;
    }

    if (pathname === '/v1/domains' && method === 'GET') {
      const rows = await store.listAllSiteDomains();
      const domains = [];
      for (const row of rows) {
        const site = await store.getSite(row.siteId);
        domains.push({ ...siteDomainView(config, row), siteName: site?.name || '' });
      }
      return sendJson(res, 200, { domains, total: domains.length });
    }
    const siteDomainsMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/domains$/.exec(pathname);
    if (siteDomainsMatch && method === 'GET') {
      const site = await store.getSite(siteDomainsMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const rows = await store.listSiteDomains(site.id);
      return sendJson(res, 200, { domains: rows.map((row) => siteDomainView(config, row)), total: rows.length });
    }
    if (siteDomainsMatch && method === 'POST') {
      const site = await store.getSite(siteDomainsMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const body = await readJsonBody(req, 16 * 1024);
      const hostname = normalizeHostnameInput(body.hostname);
      if (!hostname) return sendError(res, 400, 'invalid_hostname', 'hostname must be a valid DNS hostname without scheme or path');
      const platformHost = (() => { try { return new URL(config.publicBaseUrl).hostname.toLowerCase(); } catch { return ''; } })();
      if (hostname === platformHost || config.reservedDomainSuffixes.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`))) {
        return sendError(res, 400, 'reserved_hostname', 'hostname belongs to a reserved platform domain');
      }
      const existingDomains = await store.listSiteDomains(site.id);
      if (existingDomains.length >= config.maxDomainsPerSite) {
        return sendError(res, 429, 'domain_limit', `custom domain limit reached (${config.maxDomainsPerSite})`);
      }
      const taken = await store.getSiteDomainByHostname(hostname);
      if (taken) return sendError(res, 409, 'domain_taken', 'hostname is already bound to another site');
      let row;
      try {
        row = await store.createSiteDomain({
          id: newSiteDomainId(),
          siteId: site.id,
          hostname,
          verificationToken: crypto.randomBytes(16).toString('hex'),
        });
      } catch (err) {
        if (err && err.code === 'domain_taken') {
          return sendError(res, 409, 'domain_taken', 'hostname is already bound to another site');
        }
        throw err;
      }
      await audit('site.domain.create', 'site', site.id, { domainId: row.id, hostname: row.hostname });
      await emitEvent('site.domain.created', { siteId: site.id, domain: siteDomainView(config, row) });
      return sendJson(res, 201, { domain: siteDomainView(config, row) });
    }
    const siteDomainVerifyMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/domains\/([A-Za-z0-9_]+)\/verify$/.exec(pathname);
    if (siteDomainVerifyMatch && method === 'POST') {
      const site = await store.getSite(siteDomainVerifyMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const domain = await store.getSiteDomain(site.id, siteDomainVerifyMatch[2]);
      if (!domain) return sendError(res, 404, 'domain_not_found', 'custom domain not found');
      if (domain.status === 'active' && domain.verifiedAt) {
        return sendJson(res, 200, { verified: true, domain: siteDomainView(config, domain) });
      }
      const txtName = `_fd-pages-verify.${domain.hostname}`;
      const expected = `fd-pages-verify=${domain.verificationToken}`;
      let records = [];
      try {
        const raw = await dnsResolver.resolveTxt(txtName);
        records = (Array.isArray(raw) ? raw : []).map((parts) => (Array.isArray(parts) ? parts.join('') : String(parts)).trim());
      } catch {
        records = [];
      }
      if (!records.includes(expected)) {
        await store.touchSiteDomainCheck(site.id, domain.id).catch(() => {});
        return sendError(
          res,
          409,
          'domain_not_verified',
          `TXT record ${txtName} must contain ${expected}`,
        );
      }
      const row = await store.markSiteDomainVerified(site.id, domain.id);
      if (!row) return sendError(res, 404, 'domain_not_found', 'custom domain not found');
      await audit('site.domain.verify', 'site', site.id, { domainId: row.id, hostname: row.hostname, txtName });
      await emitEvent('site.domain.verified', { siteId: site.id, domain: siteDomainView(config, row) });
      return sendJson(res, 200, { verified: true, domain: siteDomainView(config, row) });
    }
    const siteDomainCheckMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/domains\/([A-Za-z0-9_]+)\/check$/.exec(pathname);
    if (siteDomainCheckMatch && method === 'POST') {
      const site = await store.getSite(siteDomainCheckMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const domain = await store.getSiteDomain(site.id, siteDomainCheckMatch[2]);
      if (!domain) return sendError(res, 404, 'domain_not_found', 'custom domain not found');
      if (domain.status !== 'active' || !domain.verifiedAt) {
        return sendError(res, 409, 'domain_not_verified', 'verify domain ownership via TXT before running the activation check');
      }
      const checkedAt = new Date();
      const result = await runDomainActivationChecks({
        hostname: domain.hostname,
        cnameTarget: config.customDomainCnameTarget,
        expectedIps: Array.isArray(config.customDomainEdgeIps) ? config.customDomainEdgeIps : [],
        dnsResolver,
        tlsProbe,
        fetchImpl,
        timeoutMs: config.domainCheckTimeoutMs || 5000,
        nowMs: checkedAt.getTime(),
      });
      const tlsStatus = result.ok ? 'active' : 'edge_activation_required';
      const summary = {
        ok: result.ok,
        checks: result.checks,
        blockers: result.blockers,
        checkedAt: checkedAt.toISOString(),
      };
      const saved = await store.recordSiteDomainCheck(site.id, domain.id, { tlsStatus, checkedAt, summary });
      if (!saved) return sendError(res, 404, 'domain_not_found', 'custom domain not found');
      const row = saved.domain;
      const activated = result.ok && saved.previousTlsStatus !== 'active';
      await audit('site.domain.check', 'site', site.id, {
        domainId: row.id,
        hostname: row.hostname,
        ok: result.ok,
        tlsStatus,
        blockers: result.blockers,
        activated,
      });
      const view = siteDomainView(config, row);
      if (activated) {
        await emitEvent('site.domain.activated', { siteId: site.id, domain: view });
      }
      return sendJson(res, 200, {
        ok: result.ok,
        tlsStatus,
        activated,
        checkedAt: checkedAt.toISOString(),
        blockers: result.blockers,
        checks: result.checks,
        activationStatus: view.activationStatus,
        activationBlockers: view.activationBlockers,
        activationUpdatedAt: view.activationUpdatedAt,
        tls: view.tls,
        domain: view,
      });
    }
    const siteDomainActivateMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/domains\/([A-Za-z0-9_]+)\/activate$/.exec(pathname);
    if (siteDomainActivateMatch && method === 'POST') {
      const site = await store.getSite(siteDomainActivateMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const domain = await store.getSiteDomain(site.id, siteDomainActivateMatch[2]);
      if (!domain) return sendError(res, 404, 'domain_not_found', 'custom domain not found');
      if (domain.status !== 'active' || !domain.verifiedAt) {
        return sendError(res, 409, 'domain_not_verified', 'verify domain ownership via TXT before activating the domain');
      }
      if (activationStatusOf(domain) === 'active') {
        const outcome = await performDomainActivation(site, domain);
        if (!outcome) return sendError(res, 404, 'domain_not_found', 'custom domain not found');
        return sendJson(res, 200, activationResponseFromView(outcome.view, false));
      }
      const provisioning = await store.beginSiteDomainActivation(site.id, domain.id, { updatedAt: new Date() });
      if (!provisioning) return sendError(res, 404, 'domain_not_found', 'custom domain not found');
      const pView = siteDomainView(config, provisioning);
      setImmediate(() => { runActivationInBackground(site.id, domain.id); });
      return sendJson(res, 202, activationResponseFromView(pView, false));
    }
    const siteDomainMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/domains\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (siteDomainMatch && method === 'GET') {
      const site = await store.getSite(siteDomainMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const row = await store.getSiteDomain(site.id, siteDomainMatch[2]);
      if (!row) return sendError(res, 404, 'domain_not_found', 'custom domain not found');
      return sendJson(res, 200, { domain: siteDomainView(config, row) });
    }
    if (siteDomainMatch && method === 'DELETE') {
      const site = await store.getSite(siteDomainMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const row = await store.deleteSiteDomain(site.id, siteDomainMatch[2]);
      if (!row) return sendError(res, 404, 'domain_not_found', 'custom domain not found');
      await audit('site.domain.delete', 'site', site.id, { domainId: row.id, hostname: row.hostname });
      await emitEvent('site.domain.deleted', { siteId: site.id, domain: serializeSiteDomain(row) });
      return sendJson(res, 200, { ok: true, domain: serializeSiteDomain(row) });
    }
    const siteScanMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/(?:scan|rescan)$/.exec(pathname);
    if (siteScanMatch && method === 'POST') {
      const site = await store.getSite(siteScanMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const dir = Number(site.currentVersion || 0) > 0
        ? siteVersionDir(sitesDir, site.id, site.currentVersion)
        : path.join(sitesDir, site.id);
      let stat;
      try {
        stat = await fsp.stat(dir);
      } catch {
        return sendError(res, 409, 'site_files_missing', 'site files are missing');
      }
      if (!stat.isDirectory()) return sendError(res, 409, 'site_files_missing', 'site files are missing');
      const scan = await scanSiteDir(dir, config);
      const row = await store.updateSite(site.id, {
        scanStatus: scan.status,
        scanFindings: scan.findings,
        scannedAt: new Date(),
      });
      if (!row) return sendError(res, 404, 'site_not_found', 'site not found');
      await audit('site.scan', 'site', site.id, { status: scan.status, findings: scan.findings.slice(0, 20), version: site.currentVersion });
      return sendJson(res, 200, { site: serializeSite(row), scan });
    }

    const siteMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (siteMatch && method === 'GET') {
      const site = await store.getSite(siteMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const shares = await store.listShares(site.id);
      const versions = await store.listSiteVersions(site.id);
      const domains = await store.listSiteDomains(site.id);
      return sendJson(res, 200, {
        site: serializeSite(site),
        shares: shares.map((sh) => shareView(config, sh)),
        versions: versions.map((v) => serializeSiteVersion(v, site.currentVersion)),
        domains: domains.map((d) => siteDomainView(config, d)),
      });
    }
    if (siteMatch && method === 'PATCH') {
      const existing = await store.getSite(siteMatch[1]);
      if (!existing) return sendError(res, 404, 'site_not_found', 'site not found');
      const body = await readJsonBody(req, 64 * 1024);
      const patch = {};
      let suspendAction = null;
      let noop = false;
      if (Object.prototype.hasOwnProperty.call(body, 'name')) {
        const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
        if (!name) throw new HttpError(400, 'invalid_name', 'name is required (1-120 chars)');
        patch.name = name;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'spa')) {
        if (typeof body.spa !== 'boolean') throw new HttpError(400, 'invalid_spa', 'spa must be a boolean');
        patch.spa = body.spa;
      }
      for (const key of ['allow_index', 'allowIndex']) {
        if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
        if (typeof body[key] !== 'boolean') throw new HttpError(400, 'invalid_allow_index', 'allow_index must be a boolean');
        patch.allowIndex = body[key];
        break;
      }
      for (const [keys, field] of [
        [['owner'], 'owner'],
        [['projectId', 'project_id'], 'projectId'],
        [['taskId', 'task_id'], 'taskId'],
        [['source'], 'source'],
      ]) {
        for (const key of keys) {
          if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
          if (typeof body[key] !== 'string') {
            throw new HttpError(400, 'invalid_field', `${key} must be a string`);
          }
          patch[field] = body[key].trim().slice(0, 120);
          break;
        }
      }
      for (const key of ['expires_at', 'expiresAt']) {
        if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
        patch.expiresAt = parseSiteExpiresAt(body[key]);
        break;
      }
      for (const key of ['max_versions', 'maxVersions']) {
        if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
        patch.maxVersions = parseMaxVersionsInput(body[key]);
        break;
      }
      let reasonInput;
      if (Object.prototype.hasOwnProperty.call(body, 'suspend_reason')) {
        if (body.suspend_reason !== null && typeof body.suspend_reason !== 'string') {
          throw new HttpError(400, 'invalid_suspend_reason', 'suspend_reason must be a string or null');
        }
        reasonInput = (body.suspend_reason || '').trim().slice(0, MAX_SUSPEND_REASON);
      }
      if (Object.prototype.hasOwnProperty.call(body, 'suspended')) {
        if (typeof body.suspended !== 'boolean') {
          throw new HttpError(400, 'invalid_suspended', 'suspended must be a boolean');
        }
        if (body.suspended) {
          if (isSiteSuspended(existing)) {
            if (reasonInput !== undefined) patch.suspendReason = reasonInput;
            else noop = true;
          } else {
            patch.suspendedAt = new Date();
            patch.suspendReason = reasonInput !== undefined ? reasonInput : '';
            suspendAction = 'suspend';
          }
        } else if (isSiteSuspended(existing)) {
          patch.suspendedAt = null;
          patch.suspendReason = '';
          suspendAction = 'resume';
        } else {
          noop = true;
        }
      } else if (reasonInput !== undefined) {
        if (!isSiteSuspended(existing)) {
          throw new HttpError(409, 'site_not_suspended', 'suspend_reason requires a suspended site');
        }
        patch.suspendReason = reasonInput;
      }
      parseSiteRulePatch(body, patch);
      if (Object.prototype.hasOwnProperty.call(body, 'tags')) {
        try {
          patch.tags = normalizeTags(body.tags);
        } catch (err) {
          if (err instanceof SiteTagError) throw new HttpError(400, err.code, err.message);
          throw err;
        }
      }
      if (Object.keys(patch).length === 0) {
        if (noop) return sendJson(res, 200, { site: serializeSite(existing) });
        throw new HttpError(
          400,
          'empty_update',
          'provide at least one of name, spa, allow_index, owner, projectId, taskId, source, tags, expires_at, max_versions, redirects, headers, suspended, suspend_reason',
        );
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'owner')) {
        const patchAuthOwner = req.fdPagesAuth && !req.fdPagesAuth.root ? String(req.fdPagesAuth.owner || '') : '';
        if (patchAuthOwner && patch.owner !== patchAuthOwner) {
          return sendError(res, 403, 'forbidden_owner', 'owner-scoped API token cannot transfer a site to another owner');
        }
        if ((existing.owner || '') !== patch.owner && patch.owner) {
          const siteShares = await store.listShares(existing.id);
          const nowMs = Date.now();
          const activeShareCount = siteShares.filter((sh) => !sh.revokedAt
            && (!sh.expiresAt || new Date(sh.expiresAt).getTime() > nowMs)).length;
          await assertOwnerQuota(patch.owner, {
            additionalSites: 1,
            additionalBytes: Number(existing.totalBytes || 0),
            additionalShares: activeShareCount,
          });
        }
      }
      const row = await store.updateSite(siteMatch[1], patch);
      if (!row) return sendError(res, 404, 'site_not_found', 'site not found');
      if (Object.prototype.hasOwnProperty.call(patch, 'maxVersions')) {
        try {
          await pruneSiteVersions(row.id, row.currentVersion);
        } catch (err) {
          logger.error?.(JSON.stringify({ level: 'error', msg: 'prune versions failed', siteId: row.id, error: err?.message || String(err) }));
        }
      }
      if (suspendAction === 'suspend') {
        await audit('site.suspend', 'site', row.id, { reason: row.suspendReason || '', batch: false });
        await emitEvent('site.suspended', { site: serializeSite(row), reason: row.suspendReason || '', batch: false });
      } else if (suspendAction === 'resume') {
        await audit('site.resume', 'site', row.id, {
          previousReason: existing.suspendReason || '',
          previousSuspendedAt: existing.suspendedAt ? new Date(existing.suspendedAt).toISOString() : null,
          batch: false,
        });
        await emitEvent('site.resumed', { site: serializeSite(row), batch: false });
      } else {
        const auditDetail = { ...patch };
        if (patch.expiresAt !== undefined) {
          auditDetail.expiresAt = patch.expiresAt ? new Date(patch.expiresAt).toISOString() : null;
        }
        await audit('site.update', 'site', row.id, auditDetail);
      }
      return sendJson(res, 200, { site: serializeSite(row) });
    }
    if (siteMatch && method === 'DELETE') {
      const site = await store.getSite(siteMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      await store.deleteSite(site.id);
      await fsp.rm(path.join(sitesDir, site.id), { recursive: true, force: true }).catch(() => {});
      await audit('site.delete', 'site', site.id, { name: site.name });
      await emitEvent('site.deleted', { site: serializeSite(site) });
      return sendJson(res, 200, { ok: true, id: site.id });
    }

    const versionsMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/versions$/.exec(pathname);
    if (versionsMatch && method === 'GET') {
      const site = await store.getSite(versionsMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const versions = await store.listSiteVersions(site.id);
      return sendJson(res, 200, {
        currentVersion: Number(site.currentVersion || 0),
        versions: versions.map((v) => serializeSiteVersion(v, site.currentVersion)),
      });
    }
    if (versionsMatch && method === 'POST') {
      return handleCreateVersion(req, res, versionsMatch[1], url);
    }

    const activateVersionMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/versions\/(\d+)\/activate$/.exec(pathname);
    if (activateVersionMatch && method === 'POST') {
      return handleActivateVersion(req, res, activateVersionMatch[1], Number(activateVersionMatch[2]));
    }
    const scheduleVersionMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/versions\/(\d+)\/schedule$/.exec(pathname);
    if (scheduleVersionMatch && method === 'POST') {
      const site = await store.getSite(scheduleVersionMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const version = Number(scheduleVersionMatch[2]);
      if (Number(site.currentVersion || 0) === version) {
        throw new HttpError(400, 'version_already_current', 'version is already the active site version');
      }
      const row = await store.getSiteVersion(site.id, version);
      if (!row) return sendError(res, 404, 'version_not_found', 'site version not found');
      const dir = siteVersionDir(sitesDir, site.id, version);
      try {
        const st = await fsp.stat(dir);
        if (!st.isDirectory()) throw new Error('not a directory');
      } catch {
        throw new HttpError(409, 'version_files_missing', 'site version files are missing');
      }
      const body = await readJsonBody(req, 8 * 1024);
      const rawActivateAt = Object.prototype.hasOwnProperty.call(body, 'activate_at') ? body.activate_at : body.activateAt;
      const activateAt = parseActivateAtInput(rawActivateAt);
      if (activateAt.getTime() <= Date.now()) {
        throw new HttpError(400, 'activate_at_in_past', 'activate_at must be in the future');
      }
      if (site.expiresAt && activateAt.getTime() >= new Date(site.expiresAt).getTime()) {
        throw new HttpError(400, 'activate_at_after_site_expiry', 'activate_at must be before the site expires');
      }
      const previous = site.scheduledVersion !== null && site.scheduledVersion !== undefined
        ? {
          version: Number(site.scheduledVersion),
          activateAt: site.scheduledActivateAt ? new Date(site.scheduledActivateAt).toISOString() : null,
        }
        : null;
      const updated = await store.scheduleVersionActivation(site.id, { version, activateAt });
      if (!updated) return sendError(res, 404, 'site_not_found', 'site not found');
      const activateIso = activateAt.toISOString();
      await audit('site.version.schedule', 'site', site.id, {
        version,
        activateAt: activateIso,
        replacedSchedule: previous,
      });
      return sendJson(res, 200, {
        ok: true,
        site: serializeSite(updated),
        schedule: { version, activateAt: activateIso },
      });
    }
    const scheduleCancelMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/schedule$/.exec(pathname);
    if (scheduleCancelMatch && method === 'DELETE') {
      const site = await store.getSite(scheduleCancelMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const hadSchedule = site.scheduledVersion !== null && site.scheduledVersion !== undefined;
      let updated = site;
      if (hadSchedule) {
        const cancelled = await store.cancelScheduledActivation(site.id);
        if (cancelled) {
          updated = cancelled;
          await audit('site.version.schedule_cancel', 'site', site.id, {
            version: Number(site.scheduledVersion),
            activateAt: site.scheduledActivateAt ? new Date(site.scheduledActivateAt).toISOString() : null,
            reason: 'manual',
          });
        }
      }
      return sendJson(res, 200, {
        ok: true,
        cancelled: Boolean(hadSchedule && updated !== site),
        site: serializeSite(updated),
      });
    }

    const diffMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/diff$/.exec(pathname);
    if (diffMatch && method === 'GET') {
      const site = await store.getSite(diffMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const parseVersionParam = (key) => {
        const raw = url.searchParams.get(key);
        if (!raw || !/^\d+$/.test(raw) || Number(raw) <= 0) {
          throw new HttpError(400, 'invalid_version', `${key} must be a positive integer`);
        }
        return Number(raw);
      };
      const from = parseVersionParam('from');
      const to = parseVersionParam('to');
      const fromRow = await store.getSiteVersion(site.id, from);
      if (!fromRow) return sendError(res, 404, 'version_not_found', 'site version not found');
      const toRow = await store.getSiteVersion(site.id, to);
      if (!toRow) return sendError(res, 404, 'version_not_found', 'site version not found');
      const fromDir = siteVersionDir(sitesDir, site.id, from);
      const toDir = siteVersionDir(sitesDir, site.id, to);
      try {
        const [fromStat, toStat] = await Promise.all([fsp.stat(fromDir), fsp.stat(toDir)]);
        if (!fromStat.isDirectory() || !toStat.isDirectory()) throw new Error('not a directory');
      } catch {
        return sendError(res, 404, 'site_files_missing', 'site version files are missing');
      }
      const diff = await diffVersionDirs(fromDir, toDir);
      return sendJson(res, 200, {
        siteId: site.id,
        from: serializeSiteVersion(fromRow, site.currentVersion),
        to: serializeSiteVersion(toRow, site.currentVersion),
        ...diff,
      });
    }
    const versionMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/versions\/(\d+)$/.exec(pathname);
    if (versionMatch && method === 'DELETE') {
      const site = await store.getSite(versionMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const version = Number(versionMatch[2]);
      if (Number(site.currentVersion || 0) === version) {
        throw new HttpError(409, 'cannot_delete_current_version', 'cannot delete the active site version');
      }
      const row = await store.getSiteVersion(site.id, version);
      if (!row) return sendError(res, 404, 'version_not_found', 'site version not found');
      const pinnedShares = (await store.listShares(site.id)).filter(
        (sh) => shareIsActive(sh) && Number(sh.pinnedVersion) === version,
      );
      if (pinnedShares.length > 0) {
        throw new HttpError(409, 'version_pinned_by_share', `version is pinned by ${pinnedShares.length} active share(s)`);
      }
      if (site.scheduledVersion !== null && site.scheduledVersion !== undefined && Number(site.scheduledVersion) === version) {
        await store.updateSite(site.id, { scheduledVersion: null, scheduledActivateAt: null });
        await audit('site.version.schedule_cancel', 'site', site.id, {
          version,
          activateAt: site.scheduledActivateAt ? new Date(site.scheduledActivateAt).toISOString() : null,
          reason: 'version_deleted',
        });
      }
      await store.deleteSiteVersion(site.id, version);
      await fsp.rm(siteVersionDir(sitesDir, site.id, version), { recursive: true, force: true }).catch(() => {});
      await audit('site.version.delete', 'site', site.id, { version });
      return sendJson(res, 200, { ok: true, version });
    }

    const sharesMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/shares$/.exec(pathname);
    if (sharesMatch && method === 'POST') {
      const site = await store.getSite(sharesMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const body = await readJsonBody(req, 8 * 1024);
      const ttlHours = validateTtl(body.ttl_hours, config);
      const label = typeof body.label === 'string' ? body.label.trim().slice(0, 120) : '';
      const title = parsePreviewText(body.title, 'title', 120);
      const description = parsePreviewText(body.description, 'description', 300);
      const accessCode = body.access_code === undefined ? '' : parseAccessCode(body.access_code);
      const accessCodeHash = accessCode ? hashAccessCode(accessCode) : '';
      const maxViews = parseMaxViews(body.max_views);
      const slug = parseSlug(body.slug);
      const rawPinned = Object.prototype.hasOwnProperty.call(body, 'pinned_version')
        ? body.pinned_version
        : body.version;
      let pinnedVersion = parsePinnedVersionInput(rawPinned);
      if (pinnedVersion === undefined) pinnedVersion = null;
      if (pinnedVersion !== null) {
        const versionRow = await store.getSiteVersion(site.id, pinnedVersion);
        if (!versionRow) return sendError(res, 404, 'version_not_found', 'site version not found');
      }
      const allowedCidrs = Object.prototype.hasOwnProperty.call(body, 'allowed_cidrs')
        ? parseAllowedCidrsInput(body.allowed_cidrs, config)
        : [];
      const rawStarts = Object.prototype.hasOwnProperty.call(body, 'starts_at')
        ? body.starts_at
        : (Object.prototype.hasOwnProperty.call(body, 'startsAt') ? body.startsAt : undefined);
      const parsedStarts = parseStartsAtInput(rawStarts);
      const startsAt = parsedStarts === undefined ? null : parsedStarts;
      const rawBanner = Object.prototype.hasOwnProperty.call(body, 'banner_text')
        ? body.banner_text
        : (Object.prototype.hasOwnProperty.call(body, 'bannerText') ? body.bannerText : undefined);
      const parsedBanner = parseBannerTextInput(rawBanner);
      const bannerText = parsedBanner === undefined ? '' : parsedBanner;
      const rawAllowDownload = Object.prototype.hasOwnProperty.call(body, 'allow_download')
        ? body.allow_download
        : (Object.prototype.hasOwnProperty.call(body, 'allowDownload') ? body.allowDownload : undefined);
      const parsedAllowDownload = parseAllowDownloadInput(rawAllowDownload);
      const allowDownload = parsedAllowDownload === undefined ? false : parsedAllowDownload;
      const rawMaxDownloads = Object.prototype.hasOwnProperty.call(body, 'max_downloads')
        ? body.max_downloads
        : (Object.prototype.hasOwnProperty.call(body, 'maxDownloads') ? body.maxDownloads : undefined);
      const parsedMaxDownloads = parseMaxDownloads(rawMaxDownloads);
      const maxDownloads = parsedMaxDownloads === undefined ? null : parsedMaxDownloads;
      const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000);
      assertStartsBeforeExpiry(startsAt, expiresAt);
      await assertSlugAvailable(store, slug);
      await assertOwnerQuota(site.owner, { additionalShares: 1 });
      let row;
      try {
        row = await store.createShare({
          id: newShareId(),
          siteId: site.id,
          token: newShareToken(),
          slug,
          label,
          title,
          description,
          accessCodeHash,
          maxViews,
          expiresAt,
          allowedCidrs,
          pinnedVersion,
          startsAt,
          bannerText,
          allowDownload,
          maxDownloads,
        });
      } catch (err) {
        rethrowSlugConflict(err);
      }
      await audit('share.create', 'share', row.id, {
        siteId: site.id,
        ttlHours,
        label,
        title,
        description,
        slug,
        hasAccessCode: Boolean(accessCodeHash),
        maxViews,
        allowedCidrs,
        pinnedVersion,
        startsAt: startsAt ? startsAt.toISOString() : null,
        bannerText,
        allowDownload,
        maxDownloads,
      });
      await emitEvent('share.created', {
        site: { id: site.id, name: site.name },
        share: shareView(config, row),
      });
      return sendJson(res, 201, { share: shareView(config, row) });
    }

    const shareCloneMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/shares\/([A-Za-z0-9_]+)\/clone$/.exec(pathname);
    if (shareCloneMatch && method === 'POST') {
      const site = await store.getSite(shareCloneMatch[1]);
      if (!site) return sendError(res, 404, 'site_not_found', 'site not found');
      const existing = await store.getShare(site.id, shareCloneMatch[2]);
      if (!existing) return sendError(res, 404, 'share_not_found', 'share not found');
      if (existing.revokedAt) return sendError(res, 409, 'share_revoked', 'revoked share cannot be cloned');
      const body = await readJsonBody(req, 8 * 1024);
      let label = existing.label ? `${existing.label} 副本`.slice(0, 120) : '';
      if (Object.prototype.hasOwnProperty.call(body, 'label')) {
        if (typeof body.label !== 'string') throw new HttpError(400, 'invalid_label', 'label must be a string');
        label = body.label.trim().slice(0, 120);
      }
      let slug = null;
      if (Object.prototype.hasOwnProperty.call(body, 'slug')) slug = parseSlug(body.slug);
      const now = Date.now();
      let ttlHours;
      if (Object.prototype.hasOwnProperty.call(body, 'ttl_hours')) {
        ttlHours = validateTtl(body.ttl_hours, config);
      } else {
        const sourceExpiry = existing.expiresAt ? new Date(existing.expiresAt).getTime() : null;
        if (sourceExpiry && sourceExpiry > now) {
          ttlHours = Math.min(config.maxTtlHours, Math.max(1, Math.ceil((sourceExpiry - now) / 3600000)));
        } else if (existing.startsAt && new Date(existing.startsAt).getTime() > now) {
          const needed = Math.ceil((new Date(existing.startsAt).getTime() - now) / 3600000) + 1;
          ttlHours = Math.min(config.maxTtlHours, Math.max(config.defaultTtlHours, needed));
        } else {
          ttlHours = config.defaultTtlHours;
        }
      }
      const expiresAt = new Date(now + ttlHours * 3600 * 1000);
      assertStartsBeforeExpiry(existing.startsAt, expiresAt);
      if (existing.pinnedVersion !== null && existing.pinnedVersion !== undefined) {
        const versionRow = await store.getSiteVersion(site.id, Number(existing.pinnedVersion));
        if (!versionRow) return sendError(res, 404, 'version_not_found', 'pinned site version not found');
      }
      await assertSlugAvailable(store, slug);
      await assertOwnerQuota(site.owner, { additionalShares: 1 });
      let row;
      try {
        row = await store.createShare({
          id: newShareId(),
          siteId: site.id,
          token: newShareToken(),
          slug,
          label,
          title: existing.title || '',
          description: existing.description || '',
          accessCodeHash: existing.accessCodeHash || '',
          maxViews: existing.maxViews === null || existing.maxViews === undefined ? null : Number(existing.maxViews),
          expiresAt,
          allowedCidrs: Array.isArray(existing.allowedCidrs) ? existing.allowedCidrs : [],
          pinnedVersion: existing.pinnedVersion === null || existing.pinnedVersion === undefined ? null : Number(existing.pinnedVersion),
          startsAt: existing.startsAt || null,
          bannerText: existing.bannerText || '',
          allowDownload: Boolean(existing.allowDownload),
          maxDownloads: existing.maxDownloads === null || existing.maxDownloads === undefined ? null : Number(existing.maxDownloads),
        });
      } catch (err) {
        rethrowSlugConflict(err);
      }
      await audit('share.clone', 'share', row.id, {
        siteId: site.id,
        sourceShareId: existing.id,
        ttlHours,
        label,
        slug,
        hasAccessCode: Boolean(row.accessCodeHash),
        maxViews: row.maxViews === null || row.maxViews === undefined ? null : Number(row.maxViews),
        allowedCidrs: row.allowedCidrs || [],
        pinnedVersion: row.pinnedVersion === null || row.pinnedVersion === undefined ? null : Number(row.pinnedVersion),
        startsAt: row.startsAt ? new Date(row.startsAt).toISOString() : null,
        bannerText: row.bannerText || '',
        allowDownload: Boolean(row.allowDownload),
        maxDownloads: row.maxDownloads === null || row.maxDownloads === undefined ? null : Number(row.maxDownloads),
      });
      await emitEvent('share.created', {
        site: { id: site.id, name: site.name },
        share: shareView(config, row),
        clonedFrom: existing.id,
      });
      return sendJson(res, 201, { share: shareView(config, row) });
    }

    const rotateTokenMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/shares\/([A-Za-z0-9_]+)\/rotate-token$/.exec(pathname);
    if (rotateTokenMatch && method === 'POST') {
      const existing = await store.getShareById(rotateTokenMatch[2]);
      if (!existing || existing.siteId !== rotateTokenMatch[1]) {
        return sendError(res, 404, 'share_not_found', 'share not found');
      }
      if (existing.revokedAt) return sendError(res, 409, 'share_revoked', 'revoked share cannot be rotated');
      let row;
      try {
        row = await store.updateShare(existing.siteId, existing.id, { token: newShareToken() });
      } catch (err) {
        if (err && err.code === 'token_taken') {
          throw new HttpError(409, 'token_taken', 'generated token collided, retry the request');
        }
        throw err;
      }
      if (!row) return sendError(res, 404, 'share_not_found', 'share not found');
      await audit('share.rotate_token', 'share', row.id, {
        siteId: row.siteId,
        slug: row.slug || null,
        hadSlug: Boolean(row.slug),
      });
      return sendJson(res, 200, { share: shareView(config, row) });
    }

    const shareMatch = /^\/v1\/sites\/([A-Za-z0-9_]+)\/shares\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (shareMatch && method === 'PATCH') {
      const existing = await store.getShare(shareMatch[1], shareMatch[2]);
      if (!existing) return sendError(res, 404, 'share_not_found', 'share not found');
      if (existing.revokedAt) return sendError(res, 409, 'share_revoked', 'revoked share cannot be modified');
      const body = await readJsonBody(req, 8 * 1024);
      const patch = {};
      if (Object.prototype.hasOwnProperty.call(body, 'ttl_hours')) {
        const ttlHours = validateTtl(body.ttl_hours, config);
        patch.expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000);
      }
      if (Object.prototype.hasOwnProperty.call(body, 'label')) {
        if (typeof body.label !== 'string') throw new HttpError(400, 'invalid_label', 'label must be a string');
        patch.label = body.label.trim().slice(0, 120);
      }
      if (Object.prototype.hasOwnProperty.call(body, 'title')) {
        patch.title = parsePreviewText(body.title, 'title', 120);
      }
      if (Object.prototype.hasOwnProperty.call(body, 'description')) {
        patch.description = parsePreviewText(body.description, 'description', 300);
      }
      if (Object.prototype.hasOwnProperty.call(body, 'access_code')) {
        const accessCode = parseAccessCode(body.access_code);
        patch.accessCodeHash = accessCode ? hashAccessCode(accessCode) : '';
      }
      if (Object.prototype.hasOwnProperty.call(body, 'max_views')) {
        patch.maxViews = parseMaxViews(body.max_views);
      }
      if (Object.prototype.hasOwnProperty.call(body, 'slug')) {
        patch.slug = parseSlug(body.slug);
        if (patch.slug !== (existing.slug || null)) {
          await assertSlugAvailable(store, patch.slug, existing.id);
        }
      }
      const hasPinnedField = Object.prototype.hasOwnProperty.call(body, 'pinned_version');
      const hasVersionAlias = Object.prototype.hasOwnProperty.call(body, 'version');
      if (hasPinnedField || hasVersionAlias) {
        const rawPinned = hasPinnedField ? body.pinned_version : body.version;
        const parsedPinned = parsePinnedVersionInput(rawPinned);
        const pinnedVersion = parsedPinned === undefined ? null : parsedPinned;
        if (pinnedVersion !== null) {
          const versionRow = await store.getSiteVersion(existing.siteId, pinnedVersion);
          if (!versionRow) return sendError(res, 404, 'version_not_found', 'site version not found');
        }
        patch.pinnedVersion = pinnedVersion;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'allowed_cidrs')) {
        patch.allowedCidrs = parseAllowedCidrsInput(body.allowed_cidrs, config);
      }
      if (Object.prototype.hasOwnProperty.call(body, 'starts_at') || Object.prototype.hasOwnProperty.call(body, 'startsAt')) {
        const rawStarts = Object.prototype.hasOwnProperty.call(body, 'starts_at') ? body.starts_at : body.startsAt;
        patch.startsAt = parseStartsAtInput(rawStarts);
      }
      if (Object.prototype.hasOwnProperty.call(body, 'banner_text') || Object.prototype.hasOwnProperty.call(body, 'bannerText')) {
        const rawBanner = Object.prototype.hasOwnProperty.call(body, 'banner_text') ? body.banner_text : body.bannerText;
        patch.bannerText = parseBannerTextInput(rawBanner);
      }
      if (Object.prototype.hasOwnProperty.call(body, 'allow_download') || Object.prototype.hasOwnProperty.call(body, 'allowDownload')) {
        const rawAllow = Object.prototype.hasOwnProperty.call(body, 'allow_download') ? body.allow_download : body.allowDownload;
        patch.allowDownload = parseAllowDownloadInput(rawAllow);
      }
      if (Object.prototype.hasOwnProperty.call(body, 'max_downloads') || Object.prototype.hasOwnProperty.call(body, 'maxDownloads')) {
        const rawMaxDownloads = Object.prototype.hasOwnProperty.call(body, 'max_downloads') ? body.max_downloads : body.maxDownloads;
        patch.maxDownloads = parseMaxDownloads(rawMaxDownloads);
      }
      if (Object.keys(patch).length === 0) {
        throw new HttpError(400, 'empty_update', 'provide at least one of ttl_hours, label, title, description, access_code, max_views, slug, allowed_cidrs, pinned_version, starts_at, banner_text, allow_download, max_downloads');
      }
      const effectiveStartsAt = Object.prototype.hasOwnProperty.call(patch, 'startsAt') ? patch.startsAt : existing.startsAt;
      const effectiveExpiresAt = Object.prototype.hasOwnProperty.call(patch, 'expiresAt') ? patch.expiresAt : existing.expiresAt;
      assertStartsBeforeExpiry(effectiveStartsAt, effectiveExpiresAt);
      let row;
      try {
        row = await store.updateShare(shareMatch[1], shareMatch[2], patch);
      } catch (err) {
        rethrowSlugConflict(err);
      }
      if (!row) return sendError(res, 409, 'share_not_found', 'share was revoked or removed');
      const updatedFields = Object.keys(patch).filter((k) => k !== 'accessCodeHash');
      await audit('share.update', 'share', row.id, {
        siteId: row.siteId,
        fields: updatedFields,
        slug: row.slug || null,
        hasAccessCode: Boolean(row.accessCodeHash),
        maxViews: row.maxViews === null || row.maxViews === undefined ? null : Number(row.maxViews),
        allowedCidrs: row.allowedCidrs || [],
        pinnedVersion: row.pinnedVersion === null || row.pinnedVersion === undefined ? null : Number(row.pinnedVersion),
        startsAt: row.startsAt ? new Date(row.startsAt).toISOString() : null,
        bannerText: row.bannerText || '',
        allowDownload: Boolean(row.allowDownload),
        maxDownloads: row.maxDownloads === null || row.maxDownloads === undefined ? null : Number(row.maxDownloads),
      });
      await emitEvent('share.updated', {
        share: shareView(config, row),
        fields: updatedFields,
      });
      return sendJson(res, 200, { share: shareView(config, row) });
    }
    if (shareMatch && method === 'DELETE') {
      const row = await store.revokeShare(shareMatch[1], shareMatch[2]);
      if (!row) return sendError(res, 404, 'share_not_found', 'active share not found');
      await audit('share.revoke', 'share', row.id, { siteId: row.siteId });
      await emitEvent('share.revoked', { share: shareView(config, row) });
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
      if (scope !== 'share' && scope !== 'site' && scope !== 'suspend') {
        throw new HttpError(400, 'invalid_scope', 'scope must be share, site or suspend');
      }
      let linkedShare = report.token ? await store.getShareByToken(report.token) : null;
      if (!linkedShare && report.token && SLUG_RE.test(report.token)) {
        linkedShare = await store.getShareBySlug(report.token);
      }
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
          await emitEvent('share.revoked', {
            share: shareView(config, revokedRow),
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
      } else if (scope === 'suspend') {
        const siteId = report.siteId || linkedShare?.siteId || null;
        if (!siteId) throw new HttpError(409, 'no_target', 'report is not linked to a site');
        const site = await store.getSite(siteId);
        if (!site) throw new HttpError(409, 'no_target', 'linked site no longer exists');
        const alreadySuspended = isSiteSuspended(site);
        const suspendedRow = alreadySuspended
          ? site
          : await store.updateSite(site.id, {
            suspendedAt: new Date(),
            suspendReason: 'report_takedown',
          });
        if (!alreadySuspended) {
          await audit('site.suspend', 'site', site.id, {
            reason: 'report_takedown',
            reportId: report.id,
            batch: false,
          });
          await emitEvent('site.suspended', {
            site: serializeSite(suspendedRow),
            reason: 'report_takedown',
            reportId: report.id,
            batch: false,
          });
        }
        target = {
          scope: 'suspend',
          siteId: site.id,
          suspended: true,
          alreadySuspended,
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
        await emitEvent('site.deleted', {
          site: serializeSite(site),
          reportId: report.id,
          reason: 'report_takedown',
        });
        target = { scope: 'site', siteId: site.id, deleted: true };
      }
      const updated = await store.updateReportStatus(report.id, 'actioned');
      await audit('report.takedown', 'report', report.id, { scope, ...target });
      await emitEvent('report.takedown', {
        reportId: report.id,
        scope,
        target,
        report: serializeReport(updated),
      });
      notifyAlert(
        'report.takedown',
        { reportId: report.id, siteId: target.siteId || null, scope },
        `已处置举报 ${report.id}（范围：${scope}，站点：${target.siteId || '-'}）`,
      );
      return sendJson(res, 200, { ok: true, report: serializeReport(updated), target });
    }

    return sendError(res, 404, 'not_found', 'unknown API route');
  }

  async function handleCustomDomain(req, res, method, pathname, domain) {
    const site = await store.getSite(domain.siteId);
    const now = Date.now();
    const edgeMarker = { 'X-FD-Pages-Edge': 'custom-domain' };
    if (!site || isSiteExpired(site, now)) return sendHtml(res, 404, notFoundHtml(), { ...edgeMarker, 'Cache-Control': 'no-store' });
    if (isSiteSuspended(site)) return sendHtml(res, 410, suspendedHtml(), { ...edgeMarker, 'Cache-Control': 'no-store' });
    const allowIndex = Boolean(site.allowIndex);
    const securityHeaders = { ...SECURITY_HEADERS };
    if (allowIndex) delete securityHeaders['X-Robots-Tag'];
    const siteHeaders = resolveHeaderRules(site.headers || [], pathname);
    const baseHeaders = { ...edgeMarker, ...securityHeaders, ...siteHeaders };
    const siteDir = siteContentDir(sitesDir, site);

    if (pathname === '/robots.txt') {
      let ownRobots = null;
      if (allowIndex) {
        try {
          ownRobots = await fsp.readFile(path.join(siteDir, 'robots.txt'));
        } catch { /* generate default allow */ }
      }
      const body = Buffer.from(ownRobots || (allowIndex ? 'User-agent: *\nAllow: /\n' : 'User-agent: *\nDisallow: /\n'));
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-cache',
      });
      return res.end(method === 'HEAD' ? undefined : body);
    }

    const segments = parseSiteSegments(pathname.slice(1));
    if (!segments) return sendHtml(res, 404, notFoundHtml(), baseHeaders);
    const reqPath = segments.length ? `/${segments.join('/')}` : '/';
    const redirect = resolveRedirect(site.redirects || [], reqPath, {
      ident: '',
      search: new URL(req.url || pathname, 'http://localhost').search,
      rootRelative: true,
    });
    if (redirect) {
      res.writeHead(redirect.status, {
        Location: redirect.location,
        'Cache-Control': 'no-store',
        ...baseHeaders,
      });
      return res.end();
    }

    const effectiveSpa = Boolean(site.spa);
    let resolved = await resolveSiteFile(siteDir, segments);
    if (!resolved && effectiveSpa) {
      const last = segments[segments.length - 1] || '';
      if (!last.includes('.')) resolved = await resolveSiteFile(siteDir, ['index.html']);
    }
    const reportUrl = `${config.publicBaseUrl}/report`;
    if (!resolved) {
      let custom404 = null;
      try {
        const buf = await fsp.readFile(path.join(siteDir, '404.html'));
        custom404 = injectBadge(buf.toString('utf8'), `site:${site.id}`, { reportUrl });
      } catch { /* no custom 404 page */ }
      return sendHtml(res, 404, custom404 || notFoundHtml(), baseHeaders);
    }

    const contentType = contentTypeFor(resolved.filePath);
    const stat = resolved.stat;
    const etag = `"${crypto.createHash('sha1').update(`${stat.size}:${stat.mtimeMs}`).digest('base64url')}"`;
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      ETag: etag,
      ...baseHeaders,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (isHtmlType(contentType)) {
      const raw = await fsp.readFile(resolved.filePath);
      const html = injectBadge(raw.toString('utf8'), `site:${site.id}`, { reportUrl });
      const body = Buffer.from(html);
      res.writeHead(200, { ...headers, 'Content-Length': body.length });
      return res.end(method === 'HEAD' ? undefined : body);
    }
    const range = parseRangeHeader(req.headers.range, stat.size);
    if (range?.invalid) {
      res.writeHead(416, {
        ...headers,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes */${stat.size}`,
        'Content-Length': 0,
      });
      return res.end();
    }
    if (range) {
      const length = range.end - range.start + 1;
      res.writeHead(206, {
        ...headers,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
        'Content-Length': length,
      });
      if (method === 'HEAD') return res.end();
      await pipeline(fs.createReadStream(resolved.filePath, { start: range.start, end: range.end }), res);
      return;
    }
    res.writeHead(200, { ...headers, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size });
    if (method === 'HEAD') return res.end();
    await pipeline(fs.createReadStream(resolved.filePath), res);
  }

  async function handler(req, res) {
    const started = Date.now();
    let pathname = '/';
    let routeGroup = 'other';
    try {
      const method = (req.method || 'GET').toUpperCase();
      let url;
      try {
        url = new URL(req.url || '/', 'http://fd-pages.internal');
      } catch {
        return sendError(res, 400, 'bad_request', 'malformed URL');
      }
      pathname = url.pathname;

      const requestHost = hostnameFromHostHeader(req.headers.host);
      if (requestHost && !net.isIP(requestHost) && requestHost !== 'localhost') {
        let platformHost = '';
        try { platformHost = new URL(config.publicBaseUrl).hostname.toLowerCase(); } catch { /* ignore */ }
        if (requestHost !== platformHost) {
          const domain = await store.getActiveSiteDomainByHostname(requestHost).catch(() => null);
          if (domain) {
            routeGroup = 'custom_domain';
            if (method !== 'GET' && method !== 'HEAD') {
              return sendError(res, 405, 'method_not_allowed', 'only GET and HEAD are supported', { Allow: 'GET, HEAD' });
            }
            return await handleCustomDomain(req, res, method, pathname, domain);
          }
          // v0.18: an arbitrary Host that is neither the platform hostname nor
          // an active custom domain (deleted/revoked/unbound) must never fall
          // through to platform routes/homepage.
          routeGroup = 'custom_domain';
          return sendHtml(res, 404, notFoundHtml(), {
            'X-FD-Pages-Edge': 'custom-domain',
            'Cache-Control': 'no-store',
          });
        }
      }

      routeGroup = routeGroupFor(pathname);
      if (pathname === '/v1/edge/ask') return await handleEdgeAsk(req, res, method, url);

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
      if ((pathname === '/admin' || pathname === '/admin/') && method === 'GET') {
        const html = adminConsoleHtml({ version: config.version, publicBaseUrl: config.publicBaseUrl });
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
        });
        return res.end(html);
      }
      if ((pathname === '/' || pathname === '/index.html') && method === 'GET') {
        return sendHtml(res, 200, rootHtml(config.version));
      }
      if (pathname === '/report' && method === 'GET') {
        return sendHtml(res, 200, reportHtml(url.searchParams.get('token') || ''));
      }
      if (pathname === '/metrics' && method === 'GET') {
        const stats = await store.getStats();
        const uptimeSeconds = Math.max(0, Math.floor((Date.now() - processStartedAt) / 1000));
        let fsFreeBytes = -1;
        let fsTotalBytes = -1;
        try {
          const fsStat = await fsp.statfs(dataDir);
          const blockSize = Number(fsStat.bsize);
          fsFreeBytes = Number(fsStat.bfree) * blockSize;
          fsTotalBytes = Number(fsStat.blocks) * blockSize;
        } catch { /* filesystem stats are best-effort */ }
        return sendText(
          res,
          200,
          metricsText(stats, gc.getStatus(), uptimeSeconds, {
            storageQuotaBytes: config.maxTotalBytes,
            fsFreeBytes,
            fsTotalBytes,
            requestMetrics,
          }),
          'text/plain; version=0.0.4; charset=utf-8',
          { 'Cache-Control': 'no-store' },
        );
      }
      if (pathname.startsWith('/p/')) return await handlePublic(req, res, method, pathname);

      const deployGitMatch = /^\/deploy\/([A-Za-z0-9_-]{8,128})\/git$/.exec(pathname);
      if (deployGitMatch) {
        if (method !== 'POST') {
          return sendError(res, 405, 'method_not_allowed', 'only POST is supported', { Allow: 'POST' });
        }
        return await handleDeployGit(req, res, deployGitMatch[1], url);
      }
      const deployMatch = /^\/deploy\/([A-Za-z0-9_-]{8,128})$/.exec(pathname);
      if (deployMatch) {
        if (method !== 'POST') {
          return sendError(res, 405, 'method_not_allowed', 'only POST is supported', { Allow: 'POST' });
        }
        return await handleDeploy(req, res, deployMatch[1], url);
      }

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
      requestMetrics.observe(routeGroup, res.statusCode, Date.now() - started);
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

  return { handler, gc, webhooks, schedules };
}