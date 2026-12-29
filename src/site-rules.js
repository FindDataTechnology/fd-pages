// Site-level routing and response rules. Rules are stored on the site row and
// applied by the public serving route under /p/<token>/.

export const MAX_REDIRECTS = 100;
export const MAX_HEADER_RULES = 20;
export const MAX_HEADERS_PER_RULE = 20;
export const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);

export const ALLOWED_HEADERS = new Map([
  ['content-security-policy', 'Content-Security-Policy'],
  ['x-frame-options', 'X-Frame-Options'],
  ['referrer-policy', 'Referrer-Policy'],
  ['permissions-policy', 'Permissions-Policy'],
  ['cross-origin-opener-policy', 'Cross-Origin-Opener-Policy'],
  ['cross-origin-resource-policy', 'Cross-Origin-Resource-Policy'],
  ['cross-origin-embedder-policy', 'Cross-Origin-Embedder-Policy'],
]);

export class SiteRuleError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SiteRuleError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new SiteRuleError(code, message);
}

function stripTrailingSlash(value) {
  if (value === '/') return '/';
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

export function normalizeRequestPath(pathname) {
  const raw = String(pathname || '/');
  if (!raw.startsWith('/')) return '/';
  return stripTrailingSlash(raw) || '/';
}

function normalizePattern(raw, code, field) {
  if (typeof raw !== 'string') fail(code, `${field} must be a string`);
  const p = raw.trim();
  if (!p || p.length > 500) fail(code, `${field} must be 1-500 characters`);
  if (!p.startsWith('/')) fail(code, `${field} must start with /`);
  if (/[\x00-\x1f\x7f\s\\?#]/.test(p)) {
    fail(code, `${field} must not contain whitespace, control characters, ?, # or \\`);
  }
  if (p.includes('//')) fail(code, `${field} must not contain //`);
  if (p === '/') return '/';
  if (p.endsWith('/*')) {
    const base = p.slice(0, -2);
    if (base.includes('*')) fail(code, `${field} only supports a trailing /* wildcard`);
    if (!base) return '/*';
    return `${stripTrailingSlash(base)}/*`;
  }
  if (p.includes('*')) fail(code, `${field} only supports a trailing /* wildcard`);
  return stripTrailingSlash(p);
}

function normalizeDestination(raw, from) {
  if (typeof raw !== 'string') fail('invalid_redirects', 'redirects[].to must be a string');
  const to = raw.trim();
  if (!to || to.length > 1000) fail('invalid_redirects', 'redirects[].to must be 1-1000 characters');
  if (/[\x00-\x1f\x7f\s]/.test(to)) {
    fail('invalid_redirects', 'redirects[].to must not contain whitespace or control characters');
  }
  if (to.includes(':splat') && !from.endsWith('/*')) {
    fail('invalid_redirects', ':splat is only allowed when the redirect source ends with /*');
  }
  if (to.startsWith('/')) {
    if (to.startsWith('//')) fail('invalid_redirects', 'redirects[].to must not be protocol-relative');
    if (to.includes('\\')) fail('invalid_redirects', 'redirects[].to must not contain \\');
    return to;
  }
  if (!/^https?:\/\//i.test(to)) {
    fail('invalid_redirects', 'redirects[].to must start with / or http(s)://');
  }
  try {
    const parsed = new URL(to);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      fail('invalid_redirects', 'redirects[].to must use http or https');
    }
  } catch (err) {
    if (err instanceof SiteRuleError) throw err;
    fail('invalid_redirects', 'redirects[].to must be a valid URL');
  }
  return to;
}

export function normalizeRedirects(input) {
  if (!Array.isArray(input)) fail('invalid_redirects', 'redirects must be an array');
  if (input.length > MAX_REDIRECTS) {
    fail('invalid_redirects', `redirects can contain at most ${MAX_REDIRECTS} rules`);
  }
  const seen = new Set();
  return input.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail('invalid_redirects', `redirects[${index}] must be an object`);
    }
    const from = normalizePattern(item.from, 'invalid_redirects', `redirects[${index}].from`);
    if (seen.has(from)) fail('invalid_redirects', `duplicate redirect source: ${from}`);
    seen.add(from);
    const to = normalizeDestination(item.to, from);
    let status = 302;
    if (item.status !== undefined && item.status !== null) {
      if (!Number.isInteger(item.status) || !REDIRECT_STATUSES.has(item.status)) {
        fail('invalid_redirects', 'redirects[].status must be one of 301, 302, 307, 308');
      }
      status = item.status;
    }
    return { from, to, status };
  });
}

export function normalizeHeaders(input) {
  if (!Array.isArray(input)) fail('invalid_headers', 'headers must be an array');
  if (input.length > MAX_HEADER_RULES) {
    fail('invalid_headers', `headers can contain at most ${MAX_HEADER_RULES} rules`);
  }
  return input.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail('invalid_headers', `headers[${index}] must be an object`);
    }
    const source = normalizePattern(item.source, 'invalid_headers', `headers[${index}].source`);
    const rawHeaders = item.headers;
    if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
      fail('invalid_headers', `headers[${index}].headers must be an object`);
    }
    const keys = Object.keys(rawHeaders);
    if (keys.length === 0 || keys.length > MAX_HEADERS_PER_RULE) {
      fail('invalid_headers', `headers[${index}].headers must contain 1-${MAX_HEADERS_PER_RULE} entries`);
    }
    const out = {};
    const seen = new Set();
    for (const key of keys) {
      const lower = key.trim().toLowerCase();
      const canonical = ALLOWED_HEADERS.get(lower);
      if (!canonical) {
        fail('invalid_headers', `header ${key} is not allowed; allowed: ${[...ALLOWED_HEADERS.values()].join(', ')}`);
      }
      if (seen.has(lower)) fail('invalid_headers', `duplicate header: ${key}`);
      seen.add(lower);
      const value = rawHeaders[key];
      if (typeof value !== 'string') fail('invalid_headers', `header ${key} value must be a string`);
      const cleaned = value.trim();
      if (!cleaned || cleaned.length > 2000 || /[\r\n\0]/.test(cleaned)) {
        fail('invalid_headers', `header ${key} value must be 1-2000 characters without CR/LF`);
      }
      out[canonical] = cleaned;
    }
    return { source, headers: out };
  });
}

function matchPattern(pattern, requestPath) {
  if (pattern === requestPath) return { wildcard: false, splat: '' };
  if (pattern.endsWith('/*')) {
    const base = pattern.slice(0, -2);
    if (!base) return { wildcard: true, splat: requestPath === '/' ? '' : requestPath.slice(1) };
    if (requestPath === base) return { wildcard: true, splat: '' };
    if (requestPath.startsWith(`${base}/`)) {
      return { wildcard: true, splat: requestPath.slice(base.length + 1) };
    }
  }
  return null;
}

function replaceSplat(target, splat) {
  if (!target.includes(':splat')) return target;
  const encoded = String(splat || '')
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return target.split(':splat').join(encoded);
}

export function resolveRedirect(rules, requestPath, { ident, search = '', rootRelative = false } = {}) {
  const pathValue = normalizeRequestPath(requestPath);
  for (const rule of rules || []) {
    const match = matchPattern(rule.from, pathValue);
    if (!match) continue;
    let destination = rule.to;
    if (match.wildcard) destination = replaceSplat(destination, match.splat);
    let location = destination;
    if (location.startsWith('/') && !rootRelative) {
      location = `/p/${ident}${location === '/' ? '/' : location}`;
    }
    if (search && !location.includes('?')) location += search;
    return { status: rule.status || 302, location };
  }
  return null;
}

export function resolveHeaderRules(rules, requestPath) {
  const pathValue = normalizeRequestPath(requestPath);
  const out = {};
  for (const rule of rules || []) {
    if (!matchPattern(rule.source, pathValue)) continue;
    Object.assign(out, rule.headers || {});
  }
  return out;
}