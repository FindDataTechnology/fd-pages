import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { startTestServer, uploadZip, TEST_TOKEN } from './helpers.js';

const PLATFORM_TARGET = 'pages.finddatatech.cloud';
const PLATFORM_IP = '203.0.113.10';
const execFileAsync = promisify(execFile);
const binPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'fd-pages.js');

async function api(baseUrl, pathname, { method = 'GET', token = TEST_TOKEN, body, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  let payload = body;
  if (body !== undefined && typeof body === 'object' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers: finalHeaders, body: payload });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, headers: res.headers, text, json };
}

function rawRequest(baseUrl, pathname, { method = 'GET', headers = {}, body } = {}) {
  const u = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: pathname,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function makeProbeFixtures() {
  const txt = new Map();
  const a = new Map([[PLATFORM_TARGET, [PLATFORM_IP]]]);
  const cname = new Map();
  const tls = new Map();
  const httpResponses = new Map();
  const calls = { resolve4: 0, resolveCname: 0, tls: 0, http: 0 };
  const dnsResolver = {
    async resolveTxt(name) {
      return txt.get(name) || [];
    },
    async resolve4(name) {
      calls.resolve4 += 1;
      const value = a.get(name);
      if (!value) {
        const err = new Error(`queryA ENOTFOUND ${name}`);
        err.code = 'ENOTFOUND';
        throw err;
      }
      return value;
    },
    async resolveCname(name) {
      calls.resolveCname += 1;
      const value = cname.get(name);
      if (!value) {
        const err = new Error(`queryCname ENODATA ${name}`);
        err.code = 'ENODATA';
        throw err;
      }
      return value;
    },
  };
  const tlsProbe = async ({ hostname }) => {
    calls.tls += 1;
    const value = tls.get(hostname);
    if (!value) {
      return { connected: false, errorCode: 'ECONNREFUSED', errorMessage: 'connect ECONNREFUSED 127.0.0.1:443' };
    }
    return typeof value === 'function' ? value() : value;
  };
  const fetchImpl = async (url) => {
    calls.http += 1;
    const host = new URL(url).hostname;
    const value = httpResponses.get(host);
    if (!value) {
      const err = new Error(`getaddrinfo ENOTFOUND ${host}`);
      err.code = 'ENOTFOUND';
      throw err;
    }
    if (typeof value === 'function') return value();
    return new Response('ok', { status: value.status || 200, headers: value.headers || {} });
  };
  return { txt, a, cname, tls, httpResponses, calls, dnsResolver, tlsProbe, fetchImpl };
}

function validCert(hostname) {
  return {
    connected: true,
    authorized: true,
    protocol: 'TLSv1.3',
    cert: {
      subject: { CN: hostname },
      issuer: { CN: 'Test Edge CA' },
      subjectaltname: `DNS:${hostname}`,
      valid_from: new Date(Date.now() - 24 * 3600 * 1000).toUTCString(),
      valid_to: new Date(Date.now() + 90 * 24 * 3600 * 1000).toUTCString(),
    },
  };
}

function expiredCert(hostname) {
  const cert = validCert(hostname);
  cert.cert.valid_to = new Date(Date.now() - 24 * 3600 * 1000).toUTCString();
  return cert;
}

function platformHostResponse() {
  return { status: 200, headers: { 'x-fd-pages-edge': 'custom-domain' } };
}

async function createSiteWithVerifiedDomain(t, baseUrl, fixtures, hostname = 'shop.example.test') {
  const upload = await uploadZip(baseUrl, { 'index.html': `<!doctype html><h1>activation ${hostname}</h1>` }, { name: `activation-${hostname}` });
  assert.equal(upload.status, 201);
  const site = (await upload.json()).site;
  let res = await api(baseUrl, `/v1/sites/${site.id}/domains`, { method: 'POST', body: { hostname } });
  assert.equal(res.status, 201, res.text);
  const created = res.json.domain;
  fixtures.txt.set(created.verification.txtName, [[created.verification.txtValue]]);
  res = await api(baseUrl, `/v1/sites/${site.id}/domains/${created.id}/verify`, { method: 'POST', body: {} });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.domain.status, 'active');
  assert.equal(res.json.domain.tls.status, 'edge_activation_required');
  return { site, domain: res.json.domain };
}

function pointDnsAtPlatform(fixtures, hostname) {
  fixtures.cname.set(hostname, [`${PLATFORM_TARGET}.`]);
  fixtures.a.set(hostname, [PLATFORM_IP]);
}

function makeEdgeReady(fixtures, hostname) {
  fixtures.tls.set(hostname, validCert(hostname));
  fixtures.httpResponses.set(hostname, platformHostResponse());
}

async function createActivationWebhook(baseUrl, siteId) {
  const res = await api(baseUrl, '/v1/webhooks', {
    method: 'POST',
    body: {
      url: 'http://127.0.0.1:1/hook',
      events: ['site.domain.activated'],
      site_ids: [siteId],
      enabled: true,
    },
  });
  assert.equal(res.status, 201, res.text);
  return res.json.webhook;
}

async function activatedDeliveries(store, webhookId) {
  const rows = await store.listWebhookDeliveries(webhookId, { limit: 100 });
  return rows.filter((row) => row.event === 'site.domain.activated');
}

async function runCli(args, env, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [binPath, ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return { status: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('SCN-A1-DNS-NOT-POINTED: TXT-verified domain with DNS/edge not ready reports structured blockers and stays edge_activation_required', async (t) => {
  const fixtures = makeProbeFixtures();
  const { baseUrl, store } = await startTestServer(t, {}, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createSiteWithVerifiedDomain(t, baseUrl, fixtures, 'shop.example.test');
  const webhook = await createActivationWebhook(baseUrl, site.id);
  const before = await api(baseUrl, `/v1/sites/${site.id}`);
  assert.equal(before.status, 200);

  const res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.status, 200, res.text);
  const body = res.json;
  assert.equal(body.ok, false);
  assert.equal(body.activated, false);
  assert.equal(body.tlsStatus, 'edge_activation_required');
  assert.deepEqual(body.blockers, ['dnsA', 'dnsCname', 'httpsCertificate', 'httpsHost']);
  assert.ok(body.checkedAt && !Number.isNaN(Date.parse(body.checkedAt)));

  // Structured check results with reasons for every probe.
  assert.equal(body.checks.dnsA.ok, false);
  assert.equal(body.checks.dnsA.reason, 'dns_a_missing');
  assert.equal(body.checks.dnsCname.ok, false);
  assert.equal(body.checks.dnsCname.reason, 'dns_cname_missing');
  assert.equal(body.checks.httpsCertificate.ok, false);
  assert.equal(body.checks.httpsCertificate.reason, 'tls_connect_failed');
  assert.equal(body.checks.httpsHost.ok, false);
  assert.equal(body.checks.httpsHost.reason, 'https_host_unreachable');
  for (const name of ['dnsA', 'dnsCname', 'httpsCertificate', 'httpsHost']) {
    assert.equal(typeof body.checks[name].detail, 'string');
    assert.ok(body.checks[name].detail.length > 0, `missing detail for ${name}`);
  }
  // All probes actually ran even though DNS failed first.
  assert.ok(fixtures.calls.resolve4 >= 1);
  assert.ok(fixtures.calls.resolveCname >= 1);
  assert.equal(fixtures.calls.tls, 1);
  assert.equal(fixtures.calls.http, 1);

  // Domain view never reports active, carries checkedAt + blockers + summary.
  assert.equal(body.domain.tlsStatus, 'edge_activation_required');
  assert.equal(body.domain.tls.status, 'edge_activation_required');
  assert.equal(body.domain.tls.checkedAt, body.checkedAt);
  assert.deepEqual(body.domain.tls.blockers, body.blockers);
  assert.equal(body.domain.tls.summary.ok, false);
  assert.equal(body.domain.tls.summary.checks.dnsA.reason, 'dns_a_missing');
  assert.equal(body.domain.tls.checkedAt, body.checkedAt);

  // Persisted view (site detail + global domain list) reports the same honest state.
  const detail = await api(baseUrl, `/v1/sites/${site.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.domains.length, 1);
  assert.equal(detail.json.domains[0].tlsStatus, 'edge_activation_required');
  assert.equal(detail.json.domains[0].tls.status, 'edge_activation_required');
  assert.equal(detail.json.domains[0].tls.checkedAt, body.checkedAt);
  assert.deepEqual(detail.json.domains[0].tls.blockers, body.blockers);
  const allDomains = await api(baseUrl, '/v1/domains');
  assert.equal(allDomains.json.domains.find((d) => d.id === domain.id).tls.status, 'edge_activation_required');

  // No activation event/webhook and no audit activation flag.
  await store.flush?.();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 0);
  const audit = await api(baseUrl, `/v1/audit?action=site.domain.check&subject_id=${site.id}`);
  assert.equal(audit.status, 200);
  assert.equal(audit.json.events.length, 1);
  assert.equal(audit.json.events[0].detail.ok, false);
  assert.equal(audit.json.events[0].detail.activated, false);
  assert.equal(audit.json.events[0].detail.tlsStatus, 'edge_activation_required');

  // Site content, versions, shares and publishing state untouched.
  const after = await api(baseUrl, `/v1/sites/${site.id}`);
  assert.deepEqual(after.json.site, before.json.site);
  assert.deepEqual(after.json.versions, before.json.versions);
  assert.deepEqual(after.json.shares, before.json.shares);
  const page = await rawRequest(baseUrl, '/', { headers: { Host: 'shop.example.test' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers['x-fd-pages-edge'], 'custom-domain');
  assert.ok(page.body.includes('activation shop.example.test'));
});

test('SCN-A1-HTTPS-NOT-READY: DNS pointed at platform but invalid cert and non-platform Host response block activation', async (t) => {
  const fixtures = makeProbeFixtures();
  const { baseUrl, store } = await startTestServer(t, {}, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createSiteWithVerifiedDomain(t, baseUrl, fixtures, 'edge.example.test');
  const webhook = await createActivationWebhook(baseUrl, site.id);
  pointDnsAtPlatform(fixtures, 'edge.example.test');
  // Untrusted certificate chain on 443.
  fixtures.tls.set('edge.example.test', {
    connected: true,
    authorized: false,
    authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    protocol: 'TLSv1.3',
    cert: {
      subject: { CN: 'edge.example.test' },
      issuer: { CN: 'edge.example.test' },
      subjectaltname: 'DNS:edge.example.test',
      valid_from: new Date(Date.now() - 24 * 3600 * 1000).toUTCString(),
      valid_to: new Date(Date.now() + 90 * 24 * 3600 * 1000).toUTCString(),
    },
  });
  // Another server answers for the Host without the platform custom-domain marker.
  fixtures.httpResponses.set('edge.example.test', { status: 200, headers: { server: 'parked-page' } });

  const before = await api(baseUrl, `/v1/sites/${site.id}`);
  const res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.status, 200, res.text);
  const body = res.json;
  assert.equal(body.ok, false);
  assert.equal(body.tlsStatus, 'edge_activation_required');
  assert.deepEqual(body.blockers, ['httpsCertificate', 'httpsHost']);
  assert.equal(body.checks.dnsA.ok, true);
  assert.equal(body.checks.dnsA.reason, 'ok');
  assert.deepEqual(body.checks.dnsA.records, [PLATFORM_IP]);
  assert.equal(body.checks.dnsCname.ok, true);
  assert.equal(body.checks.dnsCname.reason, 'ok');
  assert.equal(body.checks.httpsCertificate.ok, false);
  assert.equal(body.checks.httpsCertificate.reason, 'certificate_invalid');
  assert.match(body.checks.httpsCertificate.detail, /SELF_SIGNED|authorized|untrusted/i);
  assert.equal(body.checks.httpsHost.ok, false);
  assert.equal(body.checks.httpsHost.reason, 'https_host_route_mismatch');
  assert.equal(body.checks.httpsHost.statusCode, 200);
  assert.equal(body.domain.tls.status, 'edge_activation_required');
  assert.deepEqual(body.domain.tls.blockers, ['httpsCertificate', 'httpsHost']);

  await store.flush?.();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 0);
  const after = await api(baseUrl, `/v1/sites/${site.id}`);
  assert.equal(after.json.domains[0].tls.status, 'edge_activation_required');
  assert.deepEqual(after.json.site, before.json.site);
  assert.deepEqual(after.json.versions, before.json.versions);
  assert.deepEqual(after.json.shares, before.json.shares);
});

test('SCN-A2-ACTIVATE-AND-EVENT + SCN-A2-IDEMPOTENT-RECHECK: all checks pass activates once and repeat check is idempotent', async (t) => {
  const fixtures = makeProbeFixtures();
  const { baseUrl, store, app } = await startTestServer(t, {}, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createSiteWithVerifiedDomain(t, baseUrl, fixtures, 'live.example.test');
  const webhook = await createActivationWebhook(baseUrl, site.id);
  pointDnsAtPlatform(fixtures, 'live.example.test');
  makeEdgeReady(fixtures, 'live.example.test');
  const before = await api(baseUrl, `/v1/sites/${site.id}`);

  const first = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(first.status, 200, first.text);
  const body = first.json;
  assert.equal(body.ok, true);
  assert.equal(body.activated, true);
  assert.equal(body.tlsStatus, 'active');
  assert.deepEqual(body.blockers, []);
  for (const name of ['dnsA', 'dnsCname', 'httpsCertificate', 'httpsHost']) {
    assert.equal(body.checks[name].ok, true, `${name} should pass`);
    assert.equal(body.checks[name].reason, 'ok');
  }
  assert.equal(body.checks.dnsCname.records[0], PLATFORM_TARGET);
  assert.equal(body.checks.httpsCertificate.subject, 'live.example.test');
  assert.equal(body.checks.httpsHost.statusCode, 200);
  assert.ok(body.checks.httpsCertificate.validTo);
  assert.ok(body.checks.httpsCertificate.issuer);

  // Domain persisted as tls active with checkedAt and probe summary.
  assert.equal(body.domain.tlsStatus, 'active');
  assert.equal(body.domain.tls.status, 'active');
  assert.equal(body.domain.tls.checkedAt, body.checkedAt);
  assert.deepEqual(body.domain.tls.blockers, []);
  assert.equal(body.domain.tls.summary.ok, true);
  assert.equal(body.domain.tls.summary.checks.httpsCertificate.ok, true);
  assert.equal(body.domain.tls.summary.checks.httpsHost.ok, true);

  const detail = await api(baseUrl, `/v1/sites/${site.id}`);
  assert.equal(detail.json.domains[0].tlsStatus, 'active');
  assert.equal(detail.json.domains[0].tls.status, 'active');
  assert.equal(detail.json.domains[0].tls.checkedAt, body.checkedAt);
  assert.equal(detail.json.domains[0].tls.summary.ok, true);
  const allDomains = await api(baseUrl, '/v1/domains');
  assert.equal(allDomains.json.domains.find((d) => d.id === domain.id).tlsStatus, 'active');

  // Webhook `site.domain.activated` written exactly once with site + domain payload.
  await app.webhooks.flush();
  let deliveries = await activatedDeliveries(store, webhook.id);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].payload.event, 'site.domain.activated');
  assert.equal(deliveries[0].payload.data.siteId, site.id);
  assert.equal(deliveries[0].payload.data.domain.id, domain.id);
  assert.equal(deliveries[0].payload.data.domain.hostname, 'live.example.test');
  assert.equal(deliveries[0].payload.data.domain.tls.status, 'active');

  // Audit records the check and the activation transition.
  const audit = await api(baseUrl, `/v1/audit?action=site.domain.check&subject_id=${site.id}`);
  assert.equal(audit.json.events.length, 1);
  assert.equal(audit.json.events[0].detail.ok, true);
  assert.equal(audit.json.events[0].detail.activated, true);
  assert.equal(audit.json.events[0].detail.tlsStatus, 'active');

  // Site content/versions/shares unchanged by the check.
  const after = await api(baseUrl, `/v1/sites/${site.id}`);
  assert.deepEqual(after.json.site, before.json.site);
  assert.deepEqual(after.json.versions, before.json.versions);
  assert.deepEqual(after.json.shares, before.json.shares);

  // Repeat check: idempotent, refreshes checkedAt, no duplicate event.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.ok, true);
  assert.equal(second.json.tlsStatus, 'active');
  assert.equal(second.json.activated, false);
  assert.ok(Date.parse(second.json.checkedAt) > Date.parse(body.checkedAt));
  assert.equal(second.json.domain.tls.status, 'active');
  assert.equal(second.json.domain.tls.checkedAt, second.json.checkedAt);
  await app.webhooks.flush();
  deliveries = await activatedDeliveries(store, webhook.id);
  assert.equal(deliveries.length, 1, 'repeat check must not emit site.domain.activated again');
  const audit2 = await api(baseUrl, `/v1/audit?action=site.domain.check&subject_id=${site.id}`);
  assert.equal(audit2.json.events.length, 2);
  const flagged = audit2.json.events.filter((e) => e.detail && e.detail.activated === true);
  assert.equal(flagged.length, 1, 'only the first transition records activated=true');
});

test('SCN-UNVERIFIED-DOMAIN-REJECTED: pending domain check returns 409 without probing or changing state', async (t) => {
  const fixtures = makeProbeFixtures();
  const { baseUrl, store } = await startTestServer(t, {}, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const upload = await uploadZip(baseUrl, { 'index.html': '<!doctype html><h1>pending</h1>' }, { name: 'pending-domain' });
  assert.equal(upload.status, 201);
  const site = (await upload.json()).site;
  let res = await api(baseUrl, `/v1/sites/${site.id}/domains`, { method: 'POST', body: { hostname: 'pending.example.test' } });
  assert.equal(res.status, 201);
  const domain = res.json.domain;
  assert.equal(domain.status, 'pending');
  makeEdgeReady(fixtures, 'pending.example.test');
  pointDnsAtPlatform(fixtures, 'pending.example.test');
  const webhook = await createActivationWebhook(baseUrl, site.id);

  res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.status, 409);
  assert.equal(res.json.error.code, 'domain_not_verified');
  assert.equal(fixtures.calls.resolve4, 0);
  assert.equal(fixtures.calls.resolveCname, 0);
  assert.equal(fixtures.calls.tls, 0);
  assert.equal(fixtures.calls.http, 0);

  const detail = await api(baseUrl, `/v1/sites/${site.id}`);
  assert.equal(detail.json.domains[0].status, 'pending');
  assert.equal(detail.json.domains[0].tlsStatus, 'pending_domain_verification');
  assert.equal(detail.json.domains[0].tls.status, 'pending_domain_verification');
  assert.equal(detail.json.domains[0].tls.checkedAt, null);
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 0);
});

test('SCN-DIRECT-A-APEX: apex hostname with direct A record passes dnsCname via a_record_direct', async (t) => {
  const fixtures = makeProbeFixtures();
  const { baseUrl } = await startTestServer(t, {}, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createSiteWithVerifiedDomain(t, baseUrl, fixtures, 'apex.example.test');
  // No CNAME (resolveCname throws ENODATA), only a direct A record to the platform edge entry.
  fixtures.a.set('apex.example.test', [PLATFORM_IP]);
  makeEdgeReady(fixtures, 'apex.example.test');

  const res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.tlsStatus, 'active');
  assert.equal(res.json.activated, true);
  assert.equal(res.json.checks.dnsA.ok, true);
  assert.deepEqual(res.json.checks.dnsA.records, [PLATFORM_IP]);
  assert.deepEqual(res.json.checks.dnsA.expected, [PLATFORM_IP]);
  assert.equal(res.json.checks.dnsCname.ok, true);
  assert.equal(res.json.checks.dnsCname.reason, 'a_record_direct');
  assert.equal(res.json.domain.tls.status, 'active');
});

test('EDGE-DNS-MIXED-IP: mixed platform and foreign A records block activation', async (t) => {
  const fixtures = makeProbeFixtures();
  const { baseUrl, store } = await startTestServer(t, {}, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createSiteWithVerifiedDomain(t, baseUrl, fixtures, 'mixed.example.test');
  const webhook = await createActivationWebhook(baseUrl, site.id);
  fixtures.cname.set('mixed.example.test', [PLATFORM_TARGET]);
  fixtures.a.set('mixed.example.test', [PLATFORM_IP, '198.51.100.9']);
  makeEdgeReady(fixtures, 'mixed.example.test');

  const res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.tlsStatus, 'edge_activation_required');
  assert.deepEqual(res.json.blockers, ['dnsA']);
  assert.equal(res.json.checks.dnsA.ok, false);
  assert.equal(res.json.checks.dnsA.reason, 'dns_a_mismatch');
  assert.deepEqual(res.json.checks.dnsA.records, [PLATFORM_IP, '198.51.100.9']);
  assert.deepEqual(res.json.checks.dnsA.expected, [PLATFORM_IP]);
  assert.equal(res.json.checks.dnsCname.ok, true);
  assert.equal(res.json.domain.tls.status, 'edge_activation_required');
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 0);
});

test('SCN-REGRESSION-DEMOTE: broken cert demotes active domain honestly and repaired edge re-activates once more', async (t) => {
  const fixtures = makeProbeFixtures();
  const { baseUrl, store, app } = await startTestServer(t, {}, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createSiteWithVerifiedDomain(t, baseUrl, fixtures, 'regress.example.test');
  const webhook = await createActivationWebhook(baseUrl, site.id);
  pointDnsAtPlatform(fixtures, 'regress.example.test');
  makeEdgeReady(fixtures, 'regress.example.test');

  let res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.json.ok, true);
  assert.equal(res.json.activated, true);
  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 1);

  // Certificate expires while DNS still resolves to the platform.
  fixtures.tls.set('regress.example.test', expiredCert('regress.example.test'));
  res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.activated, false);
  assert.equal(res.json.tlsStatus, 'edge_activation_required');
  assert.deepEqual(res.json.blockers, ['httpsCertificate']);
  assert.equal(res.json.checks.httpsCertificate.reason, 'certificate_expired');
  assert.equal(res.json.checks.httpsHost.ok, true);
  assert.equal(res.json.domain.tls.status, 'edge_activation_required');
  const demoted = await api(baseUrl, `/v1/sites/${site.id}`);
  assert.equal(demoted.json.domains[0].tls.status, 'edge_activation_required');
  assert.equal(demoted.json.domains[0].tlsStatus, 'edge_activation_required');
  assert.deepEqual(demoted.json.domains[0].tls.blockers, ['httpsCertificate']);
  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 1, 'demotion must not emit activated');

  // Edge repaired: re-check activates again and appends exactly one more event.
  fixtures.tls.set('regress.example.test', validCert('regress.example.test'));
  res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.json.ok, true);
  assert.equal(res.json.activated, true);
  assert.equal(res.json.tlsStatus, 'active');
  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 2);
});

test('SCN-CERT-HOSTNAME-MISMATCH + CERT-NOT-YET-VALID: certificate checks report precise reasons', async (t) => {
  const fixtures = makeProbeFixtures();
  const { baseUrl } = await startTestServer(t, {}, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createSiteWithVerifiedDomain(t, baseUrl, fixtures, 'mismatch.example.test');
  pointDnsAtPlatform(fixtures, 'mismatch.example.test');
  fixtures.httpResponses.set('mismatch.example.test', platformHostResponse());
  const wrongName = validCert('other.example.test');
  fixtures.tls.set('mismatch.example.test', wrongName);

  let res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.json.ok, false);
  assert.equal(res.json.checks.httpsCertificate.reason, 'certificate_hostname_mismatch');
  assert.equal(res.json.checks.httpsHost.ok, true);

  const future = validCert('mismatch.example.test');
  future.cert.valid_from = new Date(Date.now() + 24 * 3600 * 1000).toUTCString();
  fixtures.tls.set('mismatch.example.test', future);
  res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.json.ok, false);
  assert.equal(res.json.checks.httpsCertificate.reason, 'certificate_not_yet_valid');
  assert.equal(res.json.domain.tls.status, 'edge_activation_required');
});

test('SCN-AUTH-SCOPE: activation check enforces auth, scope and owner boundary', async (t) => {
  const fixtures = makeProbeFixtures();
  const { baseUrl } = await startTestServer(t, {}, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });

  async function siteForOwner(owner, hostname) {
    const up = await api(baseUrl, `/v1/sites?name=${owner}-site&owner=${owner}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/html' },
      body: `<!doctype html><h1>${owner}</h1>`,
    });
    assert.equal(up.status, 201);
    const site = up.json.site;
    let res = await api(baseUrl, `/v1/sites/${site.id}/domains`, { method: 'POST', body: { hostname } });
    assert.equal(res.status, 201);
    const domain = res.json.domain;
    fixtures.txt.set(domain.verification.txtName, [[domain.verification.txtValue]]);
    res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/verify`, { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    return { site, domain: res.json.domain };
  }

  const alpha = await siteForOwner('alpha', 'alpha-check.example.test');
  const beta = await siteForOwner('beta', 'beta-check.example.test');
  pointDnsAtPlatform(fixtures, 'alpha-check.example.test');
  makeEdgeReady(fixtures, 'alpha-check.example.test');

  const writeTokenRes = await api(baseUrl, '/v1/tokens', {
    method: 'POST',
    body: { name: 'alpha-writer', scopes: 'sites:read,sites:write', owner: 'alpha' },
  });
  assert.equal(writeTokenRes.status, 201);
  const alphaWriteToken = writeTokenRes.json.token.token;
  const readTokenRes = await api(baseUrl, '/v1/tokens', {
    method: 'POST',
    body: { name: 'alpha-reader', scopes: 'sites:read', owner: 'alpha' },
  });
  assert.equal(readTokenRes.status, 201);
  const alphaReadToken = readTokenRes.json.token.token;

  // Unauthenticated
  let res = await api(baseUrl, `/v1/sites/${alpha.site.id}/domains/${alpha.domain.id}/check`, { method: 'POST', token: null, body: {} });
  assert.equal(res.status, 401);
  assert.equal(res.json.error.code, 'unauthorized');

  // Read-only scope cannot trigger activation checks
  res = await api(baseUrl, `/v1/sites/${alpha.site.id}/domains/${alpha.domain.id}/check`, { method: 'POST', token: alphaReadToken, body: {} });
  assert.equal(res.status, 403);
  assert.equal(res.json.error.code, 'forbidden');
  assert.equal(fixtures.calls.tls, 0);
  assert.equal(fixtures.calls.http, 0);
  assert.equal(fixtures.calls.resolve4, 0);

  // Owner boundary: alpha token cannot check beta's domain
  res = await api(baseUrl, `/v1/sites/${beta.site.id}/domains/${beta.domain.id}/check`, { method: 'POST', token: alphaWriteToken, body: {} });
  assert.equal(res.status, 404);
  assert.equal(res.json.error.code, 'site_not_found');
  assert.equal(fixtures.calls.tls, 0);
  assert.equal(fixtures.calls.http, 0);
  assert.equal(fixtures.calls.resolve4, 0);

  // Owner write token can check its own domain
  res = await api(baseUrl, `/v1/sites/${alpha.site.id}/domains/${alpha.domain.id}/check`, { method: 'POST', token: alphaWriteToken, body: {} });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.tlsStatus, 'active');
  assert.ok(fixtures.calls.tls >= 1);

  // Beta domain stayed untouched by alpha attempts
  const betaDetail = await api(baseUrl, `/v1/sites/${beta.site.id}/domains`);
  assert.equal(betaDetail.json.domains[0].tls.status, 'edge_activation_required');
});

test('EDGE-EXPECTED-IPS: PAGES_CUSTOM_DOMAIN_EDGE_IPS overrides expected platform entry addresses', async (t) => {
  const fixtures = makeProbeFixtures();
  const edgeIp = '198.51.100.20';
  const { baseUrl } = await startTestServer(t, { customDomainEdgeIps: [edgeIp] }, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createSiteWithVerifiedDomain(t, baseUrl, fixtures, 'vip.example.test');
  // CNAME points to the platform target; A resolves directly to the pinned edge VIP.
  fixtures.cname.set('vip.example.test', [PLATFORM_TARGET]);
  fixtures.a.set('vip.example.test', [edgeIp]);
  makeEdgeReady(fixtures, 'vip.example.test');

  const res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.deepEqual(res.json.checks.dnsA.expected, [edgeIp]);
  assert.deepEqual(res.json.checks.dnsA.records, [edgeIp]);
  assert.equal(res.json.tlsStatus, 'active');

  // Pinned override rejects the default platform IP when it differs.
  const other = makeProbeFixtures();
  const second = await startTestServer(t, { customDomainEdgeIps: [edgeIp] }, {
    dnsResolver: other.dnsResolver,
    tlsProbe: other.tlsProbe,
    fetchImpl: other.fetchImpl,
  });
  const setup = await createSiteWithVerifiedDomain(t, second.baseUrl, other, 'vip2.example.test');
  other.cname.set('vip2.example.test', [PLATFORM_TARGET]);
  other.a.set('vip2.example.test', [PLATFORM_IP]);
  makeEdgeReady(other, 'vip2.example.test');
  const rejected = await api(second.baseUrl, `/v1/sites/${setup.site.id}/domains/${setup.domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(rejected.json.ok, false);
  assert.equal(rejected.json.checks.dnsA.reason, 'dns_a_mismatch');
  assert.deepEqual(rejected.json.blockers, ['dnsA']);
});

test('UNIT: evaluateTlsProbe maps TLS error codes and wildcard SAN coverage', async () => {
  const { evaluateTlsProbe, certCoversHostname, dnsNameMatchesCertificate } = await import('../src/domain-activation.js');
  assert.equal(certCoversHostname({ subjectaltname: 'DNS:*.example.test, DNS:example.test' }, 'shop.example.test'), true);
  assert.equal(certCoversHostname({ subjectaltname: 'DNS:*.example.test' }, 'deep.shop.example.test'), false);
  assert.equal(certCoversHostname({ subject: { CN: 'exact.example.test' } }, 'exact.example.test'), true);
  assert.equal(dnsNameMatchesCertificate('*.example.test', 'example.test'), false);
  assert.equal(evaluateTlsProbe({ connected: false, errorCode: 'CERT_HAS_EXPIRED', errorMessage: 'certificate has expired' }, 'x.example.test').reason, 'certificate_expired');
  assert.equal(evaluateTlsProbe({ connected: false, errorCode: 'ERR_TLS_CERT_ALTNAME_INVALID', errorMessage: 'altname' }, 'x.example.test').reason, 'certificate_hostname_mismatch');
  assert.equal(evaluateTlsProbe({ connected: false, errorCode: 'DEPTH_ZERO_SELF_SIGNED_CERT', errorMessage: 'self signed' }, 'x.example.test').reason, 'certificate_invalid');
  assert.equal(evaluateTlsProbe({ connected: false, errorCode: 'ETIMEDOUT', errorMessage: 'timeout' }, 'x.example.test').reason, 'tls_connect_failed');
});

test('SCN-A2-CLI-AND-CONSOLE: fd-pages domain check and admin console surface activation results', async (t) => {
  const fixtures = makeProbeFixtures();
  const { baseUrl, app } = await startTestServer(t, {}, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createSiteWithVerifiedDomain(t, baseUrl, fixtures, 'cli-check.example.test');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-domain-check-cli-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = { FD_PAGES_URL: baseUrl, FD_PAGES_PUBLIC_URL: baseUrl, PAGES_API_TOKEN: TEST_TOKEN };

  // Edge not ready -> exit code 2, structured JSON still printed
  let r = await runCli(['domain', 'check', site.id, domain.id, '--json'], env, tmp);
  assert.equal(r.status, 2, r.stderr);
  const failed = JSON.parse(r.stdout);
  assert.equal(failed.ok, false);
  assert.equal(failed.tlsStatus, 'edge_activation_required');
  assert.equal(failed.checks.dnsA.ok, false);
  assert.equal(failed.checks.httpsCertificate.ok, false);

  // Edge ready -> exit code 0, active
  pointDnsAtPlatform(fixtures, 'cli-check.example.test');
  makeEdgeReady(fixtures, 'cli-check.example.test');
  r = await runCli(['domain', 'check', site.id, domain.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const okJson = JSON.parse(r.stdout);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.tlsStatus, 'active');
  assert.equal(okJson.domain.tls.status, 'active');

  // Human output mentions tls active and each check
  r = await runCli(['domain', 'check', site.id, domain.id], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /tls=active/);
  for (const name of ['dnsA', 'dnsCname', 'httpsCertificate', 'httpsHost']) {
    assert.ok(r.stdout.includes(name), `CLI output missing ${name}`);
  }

  // CLI list reflects persisted active TLS status
  r = await runCli(['domain', 'list', site.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).domains[0].tls.status, 'active');

  // Admin console ships the check button wired to the check endpoint.
  const html = await (await fetch(`${baseUrl}/admin`)).text();
  assert.ok(html.includes('domain-check'));
  assert.ok(html.includes('激活自检'));
  assert.ok(html.includes('/check'));
  assert.ok(app);
});