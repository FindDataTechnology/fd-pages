// Scoped administrative API tokens. The single PAGES_API_TOKEN remains the
// root credential; database-backed tokens carry explicit least-privilege scopes.
export const API_TOKEN_SCOPES = [
  'sites:read',
  'sites:write',
  'shares:read',
  'shares:write',
  'analytics:read',
  'audit:read',
  'reports:manage',
  'webhooks:manage',
  'admin',
];

export class ApiTokenError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function normalizeApiTokenScopes(input) {
  let list = [];
  if (Array.isArray(input)) list = input.map((s) => String(s).trim());
  else if (typeof input === 'string') list = input.split(',').map((s) => s.trim());
  const seen = new Set();
  for (const raw of list) {
    if (!raw) continue;
    const scope = raw.toLowerCase();
    if (!API_TOKEN_SCOPES.includes(scope)) {
      throw new ApiTokenError('invalid_scopes', `unknown scope: ${raw}`);
    }
    seen.add(scope);
  }
  if (seen.size === 0) {
    throw new ApiTokenError('invalid_scopes', 'scopes must contain at least one valid scope');
  }
  if (seen.has('admin')) return ['admin'];
  return [...seen];
}

// Central route -> required scope map. `admin` tokens/root credentials bypass
// this check. Unknown admin routes fail closed with the admin scope.
export function requiredScopesFor(method, pathname) {
  const m = String(method || 'GET').toUpperCase();
  if (pathname === '/v1/meta' || pathname === '/v1/stats' || pathname === '/v1/auth/whoami') return [];
  if (pathname === '/v1/tokens' || pathname.startsWith('/v1/tokens/')) return ['admin'];
  if (pathname === '/v1/quotas' || pathname.startsWith('/v1/quotas/')) return ['admin'];
  if (pathname === '/v1/gc') return ['admin'];
  if (pathname === '/v1/webhooks' || pathname.startsWith('/v1/webhooks/')) return ['webhooks:manage'];
  if (pathname === '/v1/audit' || pathname === '/v1/audit/export') return ['audit:read'];
  if (pathname.startsWith('/v1/analytics/')) return ['analytics:read'];
  if (pathname === '/v1/reports' || pathname.startsWith('/v1/reports/')) return ['reports:manage'];
  if (pathname === '/v1/publish') return ['sites:write', 'shares:write'];
  if (pathname === '/v1/sites') return m === 'GET' ? ['sites:read'] : ['sites:write'];
  if (pathname === '/v1/sites/preflight') return ['sites:read'];
  if (pathname === '/v1/sites/batch') return ['sites:write'];
  if (pathname === '/v1/sites/export.csv') return ['sites:read'];
  if (pathname === '/v1/sites/restore') return ['sites:write'];
  if (pathname === '/v1/shares') return ['shares:read'];
  if (pathname === '/v1/shares/export.csv') return ['shares:read'];
  if (pathname === '/v1/shares/batch') return ['shares:write'];
  const sitePart = /^\/v1\/sites\/([A-Za-z0-9_]+)(?:\/|$)/.exec(pathname);
  if (sitePart) {
    const rest = pathname.slice(`/v1/sites/${sitePart[1]}`.length);
    if (rest === '' || rest === '/') return m === 'GET' ? ['sites:read'] : ['sites:write'];
    if (rest === '/clone') return ['sites:write'];
    if (rest === '/export' || rest === '/backup' || rest === '/diff' || rest === '/manifest' || rest === '/versions' || /^\/versions\/\d+$/.test(rest)) {
      return m === 'GET' ? ['sites:read'] : ['sites:write'];
    }
    if (rest.startsWith('/deploy-tokens')) return ['sites:write'];
    if (rest === '/domains' || /^\/domains\/[A-Za-z0-9_]+(?:\/(?:verify|check|activate))?$/.test(rest)) {
      if (m === 'GET') return ['sites:read'];
      return ['sites:write'];
    }
    if (rest === '/scan' || rest === '/rescan') return ['sites:write'];
    if (rest.startsWith('/versions/')) {
      return m === 'GET' ? ['sites:read'] : ['sites:write'];
    }
    if (rest === '/shares' || rest.startsWith('/shares/')) {
      if (m === 'GET') return ['sites:read', 'shares:read'];
      return ['shares:write'];
    }
  }
  return ['admin'];
}

export function hasApiScopes(granted, required) {
  const scopes = Array.isArray(granted) ? granted : [];
  if (scopes.includes('admin')) return true;
  return (required || []).every((need) => scopes.includes(need));
}