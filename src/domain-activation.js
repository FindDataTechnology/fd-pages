import tls from 'node:tls';

export const ACTIVATION_CHECK_NAMES = ['dnsA', 'dnsCname', 'httpsCertificate', 'httpsHost'];

export const TLS_CERT_ERROR_REASONS = {
  CERT_HAS_EXPIRED: 'certificate_expired',
  CERT_NOT_YET_VALID: 'certificate_not_yet_valid',
  ERR_TLS_CERT_ALTNAME_INVALID: 'certificate_hostname_mismatch',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'certificate_invalid',
  SELF_SIGNED_CERT_IN_CHAIN: 'certificate_invalid',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'certificate_invalid',
  UNABLE_TO_GET_ISSUER_CERT: 'certificate_invalid',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'certificate_invalid',
  ERR_TLS_CERT_UNTRUSTED: 'certificate_invalid',
};

const MAX_RECORDS = 16;
const MAX_DETAIL = 400;

function clip(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL - 1)}…` : text;
}

function trimHostname(value) {
  return String(value || '').trim().toLowerCase().replace(/\.+$/, '');
}

function uniqueList(items) {
  const out = [];
  for (const item of items) {
    const text = String(item ?? '').trim();
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= MAX_RECORDS) break;
  }
  return out;
}

function isNoRecordError(err) {
  const code = String(err?.code || '').toUpperCase();
  return ['ENODATA', 'ENOTFOUND', 'NODATA', 'NOTFOUND'].includes(code);
}

function errorSummary(err) {
  const code = err?.code ? `${err.code}: ` : '';
  return clip(`${code}${err?.message || String(err)}`);
}

async function withTimeout(promise, ms, onTimeout) {
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        try {
          const value = onTimeout();
          if (value instanceof Error) reject(value);
          else resolve(value);
        } catch (err) {
          reject(err);
        }
      }, ms);
      timer.unref?.();
      Promise.resolve(promise).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
  }
}

export function dnsNameMatchesCertificate(pattern, hostname) {
  const name = trimHostname(pattern);
  const host = trimHostname(hostname);
  if (!name || !host) return false;
  if (name === host) return true;
  if (!name.startsWith('*.')) return false;
  const suffix = name.slice(1); // ".example.com"
  if (!host.endsWith(suffix)) return false;
  const label = host.slice(0, host.length - suffix.length);
  return label.length > 0 && !label.includes('.');
}

export function certCoversHostname(cert, hostname) {
  const patterns = [];
  const san = cert?.subjectaltname || cert?.subjectAltName || '';
  for (const part of String(san).split(',')) {
    const trimmed = part.trim();
    if (/^DNS:/i.test(trimmed)) patterns.push(trimmed.slice(4).trim());
  }
  const cn = cert?.subject?.CN;
  if (Array.isArray(cn)) patterns.push(...cn);
  else if (cn) patterns.push(cn);
  return patterns.some((pattern) => dnsNameMatchesCertificate(pattern, hostname));
}

function certName(cert) {
  const cn = cert?.subject?.CN;
  if (Array.isArray(cn) ? cn.length > 0 : cn) {
    return Array.isArray(cn) ? String(cn[0]) : String(cn);
  }
  return cert?.subject?.O ? String(cert.subject.O) : '';
}

function certIssuer(cert) {
  const cn = cert?.issuer?.CN;
  const org = cert?.issuer?.O;
  const value = (Array.isArray(cn) ? cn[0] : cn) || (Array.isArray(org) ? org[0] : org) || '';
  return String(value);
}

async function checkDnsA({ hostname, cnameTarget, expectedIps, dnsResolver, timeoutMs }) {
  let expected = expectedIps;
  if (!expected || expected.length === 0) {
    try {
      const resolved = await withTimeout(
        Promise.resolve().then(() => dnsResolver.resolve4(cnameTarget)),
        timeoutMs,
        () => {
          const err = new Error(`timed out resolving platform target ${cnameTarget}`);
          err.code = 'ETIMEOUT';
          throw err;
        },
      );
      expected = uniqueList(Array.isArray(resolved) ? resolved : []);
    } catch (err) {
      return {
        ok: false,
        reason: 'platform_target_unresolved',
        detail: clip(`cannot resolve platform entry ${cnameTarget} A records: ${errorSummary(err)}`),
        expected: [],
      };
    }
  } else {
    expected = uniqueList(expected);
  }
  if (expected.length === 0) {
    return {
      ok: false,
      reason: 'platform_target_unresolved',
      detail: clip(`platform entry ${cnameTarget} has no A records; cannot verify ${hostname} points at the platform`),
      expected: [],
    };
  }
  let records;
  try {
    const resolved = await withTimeout(
      Promise.resolve().then(() => dnsResolver.resolve4(hostname)),
      timeoutMs,
      () => {
        const err = new Error(`timed out resolving ${hostname} A records`);
        err.code = 'ETIMEOUT';
        throw err;
      },
    );
    records = uniqueList(Array.isArray(resolved) ? resolved : []);
  } catch (err) {
    if (isNoRecordError(err)) {
      return {
        ok: false,
        reason: 'dns_a_missing',
        detail: clip(`no A record found for ${hostname}`),
        records: [],
        expected,
      };
    }
    return {
      ok: false,
      reason: 'dns_lookup_failed',
      detail: clip(`A lookup for ${hostname} failed: ${errorSummary(err)}`),
      records: [],
      expected,
    };
  }
  if (records.length === 0) {
    return {
      ok: false,
      reason: 'dns_a_missing',
      detail: clip(`no A record found for ${hostname}`),
      records: [],
      expected,
    };
  }
  const expectedSet = new Set(expected);
  const foreign = records.filter((ip) => !expectedSet.has(ip));
  if (foreign.length > 0) {
    return {
      ok: false,
      reason: 'dns_a_mismatch',
      detail: clip(`${hostname} A records [${records.join(', ')}] do not match platform entry addresses [${expected.join(', ')}]`),
      records,
      expected,
    };
  }
  return {
    ok: true,
    reason: 'ok',
    detail: clip(`${hostname} A records [${records.join(', ')}] point at platform entry ${cnameTarget}`),
    records,
    expected,
  };
}

async function checkDnsCname({ hostname, cnameTarget, dnsA, dnsResolver, timeoutMs }) {
  let records;
  try {
    const resolved = await withTimeout(
      Promise.resolve().then(() => dnsResolver.resolveCname(hostname)),
      timeoutMs,
      () => {
        const err = new Error(`timed out resolving ${hostname} CNAME`);
        err.code = 'ETIMEOUT';
        throw err;
      },
    );
    records = uniqueList((Array.isArray(resolved) ? resolved : []).map((name) => trimHostname(name)));
  } catch (err) {
    if (isNoRecordError(err)) {
      if (dnsA.ok) {
        return {
          ok: true,
          reason: 'a_record_direct',
          detail: clip(`no CNAME for ${hostname}; A records point directly at platform entry ${cnameTarget}`),
          records: [],
          target: cnameTarget,
        };
      }
      return {
        ok: false,
        reason: 'dns_cname_missing',
        detail: clip(`no CNAME record found for ${hostname} pointing at ${cnameTarget}`),
        records: [],
        target: cnameTarget,
      };
    }
    return {
      ok: false,
      reason: 'dns_lookup_failed',
      detail: clip(`CNAME lookup for ${hostname} failed: ${errorSummary(err)}`),
      records: [],
      target: cnameTarget,
    };
  }
  const target = trimHostname(cnameTarget);
  if (records.length === 0) {
    if (dnsA.ok) {
      return {
        ok: true,
        reason: 'a_record_direct',
        detail: clip(`no CNAME for ${hostname}; A records point directly at platform entry ${cnameTarget}`),
        records: [],
        target: cnameTarget,
      };
    }
    return {
      ok: false,
      reason: 'dns_cname_missing',
      detail: clip(`no CNAME record found for ${hostname} pointing at ${cnameTarget}`),
      records: [],
      target: cnameTarget,
    };
  }
  if (records.includes(target)) {
    return {
      ok: true,
      reason: 'ok',
      detail: clip(`${hostname} CNAME points at platform entry ${cnameTarget}`),
      records,
      target: cnameTarget,
    };
  }
  return {
    ok: false,
    reason: 'dns_cname_mismatch',
    detail: clip(`${hostname} CNAME [${records.join(', ')}] does not point at platform entry ${cnameTarget}`),
    records,
    target: cnameTarget,
  };
}

export function evaluateTlsProbe(probeResult, hostname, nowMs = Date.now()) {
  const result = probeResult || {};
  if (!result.connected) {
    const code = result.errorCode ? String(result.errorCode) : '';
    const mapped = TLS_CERT_ERROR_REASONS[code] || 'tls_connect_failed';
    return {
      ok: false,
      reason: mapped,
      detail: clip(`TLS handshake with ${hostname}:443 failed: ${result.errorMessage || code || 'connection failed'}`),
      errorCode: code || null,
    };
  }
  const cert = result.cert;
  if (!cert || typeof cert !== 'object') {
    return {
      ok: false,
      reason: 'certificate_missing',
      detail: clip(`${hostname}:443 completed a TLS handshake without presenting a certificate`),
    };
  }
  const base = {
    subject: certName(cert),
    issuer: certIssuer(cert),
    protocol: result.protocol || '',
  };
  if (result.authorized !== true) {
    return {
      ok: false,
      reason: 'certificate_invalid',
      detail: clip(`certificate for ${hostname} is not trusted: ${result.authorizationError || 'chain verification failed'}`),
      ...base,
    };
  }
  if (!certCoversHostname(cert, hostname)) {
    return {
      ok: false,
      reason: 'certificate_hostname_mismatch',
      detail: clip(`certificate SAN/CN does not cover ${hostname} (subjectaltname: ${cert.subjectaltname || 'n/a'})`),
      ...base,
    };
  }
  const validFrom = cert.valid_from ? new Date(cert.valid_from) : null;
  const validTo = cert.valid_to ? new Date(cert.valid_to) : null;
  if (validFrom && !Number.isNaN(validFrom.getTime()) && validFrom.getTime() > nowMs) {
    return {
      ok: false,
      reason: 'certificate_not_yet_valid',
      detail: clip(`certificate for ${hostname} is not valid before ${validFrom.toISOString()}`),
      ...base,
      validFrom: validFrom.toISOString(),
      validTo: validTo && !Number.isNaN(validTo.getTime()) ? validTo.toISOString() : null,
    };
  }
  if (!validTo || Number.isNaN(validTo.getTime())) {
    return {
      ok: false,
      reason: 'certificate_invalid',
      detail: clip(`certificate for ${hostname} has no parsable validity window`),
      ...base,
    };
  }
  if (validTo.getTime() <= nowMs) {
    return {
      ok: false,
      reason: 'certificate_expired',
      detail: clip(`certificate for ${hostname} expired at ${validTo.toISOString()}`),
      ...base,
      validFrom: validFrom && !Number.isNaN(validFrom.getTime()) ? validFrom.toISOString() : null,
      validTo: validTo.toISOString(),
    };
  }
  return {
    ok: true,
    reason: 'ok',
    detail: clip(`valid certificate for ${hostname} issued by ${base.issuer || 'unknown CA'}, expires ${validTo.toISOString()}`),
    ...base,
    validFrom: validFrom && !Number.isNaN(validFrom.getTime()) ? validFrom.toISOString() : null,
    validTo: validTo.toISOString(),
  };
}

export function defaultTlsProbe({ hostname, port = 443, timeoutMs = 5000 }) {
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { socket?.destroy(); } catch { /* ignore */ }
      resolve(result);
    };
    try {
      socket = tls.connect({
        host: hostname,
        port,
        servername: hostname,
        rejectUnauthorized: false,
        timeout: timeoutMs,
      }, () => {
        const cert = socket.getPeerCertificate();
        finish({
          connected: true,
          authorized: Boolean(socket.authorized),
          authorizationError: socket.authorizationError ? String(socket.authorizationError) : null,
          protocol: socket.getProtocol() || '',
          cipher: socket.getCipher()?.name || '',
          cert: cert && Object.keys(cert).length > 0 ? {
            subject: cert.subject,
            issuer: cert.issuer,
            subjectaltname: cert.subjectaltname,
            valid_from: cert.valid_from,
            valid_to: cert.valid_to,
            fingerprint256: cert.fingerprint256,
          } : null,
        });
      });
    } catch (err) {
      finish({ connected: false, errorCode: err?.code || 'tls_error', errorMessage: err?.message || String(err) });
      return;
    }
    socket.on('timeout', () => finish({ connected: false, errorCode: 'ETIMEDOUT', errorMessage: `TLS handshake with ${hostname}:${port} timed out` }));
    socket.on('error', (err) => finish({ connected: false, errorCode: err?.code || 'tls_error', errorMessage: err?.message || String(err) }));
  });
}

export async function checkHttpsHost({ hostname, fetchImpl, timeoutMs }) {
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      reason: 'https_host_probe_unavailable',
      detail: 'fetch implementation is not available',
    };
  }
  const url = `https://${hostname}/`;
  let res;
  try {
    res = await withTimeout(
      Promise.resolve().then(() => fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: '*/*', 'User-Agent': 'fd-pages-domain-check/1.0' },
        signal: AbortSignal.timeout(timeoutMs),
      })),
      timeoutMs,
      () => {
        const err = new Error(`request to ${url} timed out`);
        err.code = 'ETIMEDOUT';
        throw err;
      },
    );
  } catch (err) {
    return {
      ok: false,
      reason: 'https_host_unreachable',
      detail: clip(`HTTPS request to ${url} failed: ${errorSummary(err)}`),
      url,
    };
  }
  try { res?.body?.cancel?.().catch?.(() => {}); } catch { /* ignore body cleanup errors */ }
  const statusCode = Number(res?.status || 0);
  const marker = res?.headers?.get?.('x-fd-pages-edge') || '';
  const base = { url, statusCode, platform: marker || null };
  if (!statusCode) {
    return {
      ok: false,
      reason: 'https_host_unreachable',
      detail: clip(`no HTTP response received from ${url}`),
      ...base,
    };
  }
  if (statusCode >= 500) {
    return {
      ok: false,
      reason: 'https_host_http_error',
      detail: clip(`${url} returned HTTP ${statusCode}`),
      ...base,
    };
  }
  if (String(marker).toLowerCase() !== 'custom-domain') {
    return {
      ok: false,
      reason: 'https_host_route_mismatch',
      detail: clip(`${url} returned HTTP ${statusCode} without the platform custom-domain marker (x-fd-pages-edge)`),
      ...base,
    };
  }
  return {
    ok: true,
    reason: 'ok',
    detail: clip(`${url} returned HTTP ${statusCode} from the platform custom-domain route`),
    ...base,
  };
}

export async function runDomainActivationChecks({
  hostname,
  cnameTarget,
  expectedIps = [],
  dnsResolver,
  tlsProbe = defaultTlsProbe,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
  nowMs = Date.now(),
}) {
  const dnsA = await checkDnsA({ hostname, cnameTarget, expectedIps, dnsResolver, timeoutMs });
  const [dnsCname, tlsProbeResult, httpsHost] = await Promise.all([
    checkDnsCname({ hostname, cnameTarget, dnsA, dnsResolver, timeoutMs }),
    Promise.resolve()
      .then(() => withTimeout(
        Promise.resolve().then(() => tlsProbe({ hostname, port: 443, timeoutMs })),
        timeoutMs,
        () => ({ connected: false, errorCode: 'ETIMEDOUT', errorMessage: `TLS probe timed out after ${timeoutMs}ms` }),
      ))
      .then((result) => evaluateTlsProbe(result, hostname, nowMs))
      .catch((err) => ({
        ok: false,
        reason: 'tls_connect_failed',
        detail: clip(`TLS probe failed: ${errorSummary(err)}`),
      })),
    checkHttpsHost({ hostname, fetchImpl, timeoutMs }),
  ]);
  const checks = {
    dnsA,
    dnsCname,
    httpsCertificate: tlsProbeResult,
    httpsHost,
  };
  const blockers = ACTIVATION_CHECK_NAMES.filter((name) => !checks[name].ok);
  return {
    ok: blockers.length === 0,
    checks,
    blockers,
  };
}