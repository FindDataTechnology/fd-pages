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
import { createPagesClient } from '../sdk/fd-pages-client.js';

const EDGE_TARGET = 'edge-custom.example.test';
const EDGE_IP = '203.0.113.50';
const EDGE_ASK_TOKEN = 'edge-ask-secret-token';
const execFileAsync = promisify(execFile);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(rootDir, 'bin', 'fd-pages.js');

const EDGE_CONFIG = {
  customDomainCnameTarget: EDGE_TARGET,
  customDomainEdgeIps: [EDGE_IP],
  edgeAskToken: EDGE_ASK_TOKEN,
};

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

async function edgeAsk(baseUrl, { domain, rawQuery, token = EDGE_ASK_TOKEN, sendHeader = true, headers = {} } = {}) {
  let qs = '';
  if (rawQuery !== undefined) qs = `?${rawQuery}`;
  else if (domain !== undefined) qs = `?domain=${encodeURIComponent(domain)}`;
  const finalHeaders = { ...headers };
  if (sendHeader) finalHeaders['X-FD-Pages-Edge-Token'] = token;
  const res = await fetch(`${baseUrl}/v1/edge/ask${qs}`, { headers: finalHeaders });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, headers: res.headers, text, json };
}

function makeFixtures() {
  const txt = new Map();
  const a = new Map();
  const cname = new Map();
  const tls = new Map();
  const httpResponses = new Map();
  const calls = { resolve4: 0, resolveCname: 0, tls: 0, http: 0 };
  let holdPromise = null;
  let releaseHold = null;
  const hold = () => {
    holdPromise = new Promise((resolve) => { releaseHold = resolve; });
    return () => {
      const release = releaseHold;
      holdPromise = null;
      releaseHold = null;
      release?.();
    };
  };
  const waitHold = async () => {
    if (holdPromise) await holdPromise;
  };
  const dnsResolver = {
    async resolveTxt(name) {
      return txt.get(name) || [];
    },
    async resolve4(name) {
      calls.resolve4 += 1;
      await waitHold();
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
  return { txt, a, cname, tls, httpResponses, calls, dnsResolver, tlsProbe, fetchImpl, hold };
}

function validCert(hostname) {
  return {
    connected: true,
    authorized: true,
    protocol: 'TLSv1.3',
    cert: {
      subject: { CN: hostname },
      issuer: { CN: 'Custom Domain Edge Test CA' },
      subjectaltname: `DNS:${hostname}`,
      valid_from: new Date(Date.now() - 24 * 3600 * 1000).toUTCString(),
      valid_to: new Date(Date.now() + 90 * 24 * 3600 * 1000).toUTCString(),
    },
  };
}

function untrustedCert(hostname) {
  const cert = validCert(hostname);
  cert.authorized = false;
  cert.authorizationError = 'DEPTH_ZERO_SELF_SIGNED_CERT';
  return cert;
}

function platformHostResponse() {
  return { status: 200, headers: { 'x-fd-pages-edge': 'custom-domain' } };
}

function pointDnsAtEdge(fixtures, hostname) {
  fixtures.cname.set(hostname, [`${EDGE_TARGET}.`]);
  fixtures.a.set(hostname, [EDGE_IP]);
}

function makeEdgeReady(fixtures, hostname) {
  fixtures.tls.set(hostname, validCert(hostname));
  fixtures.httpResponses.set(hostname, platformHostResponse());
}

async function createSite(baseUrl, { name = 'self-service', owner, html = '<!doctype html><h1>Self Service Site</h1>' } = {}) {
  const qs = new URLSearchParams({ name });
  if (owner) qs.set('owner', owner);
  const res = await api(baseUrl, `/v1/sites?${qs.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/html' },
    body: html,
  });
  assert.equal(res.status, 201, res.text);
  return res.json.site;
}

async function addDomain(baseUrl, siteId, hostname, { token = TEST_TOKEN } = {}) {
  const res = await api(baseUrl, `/v1/sites/${siteId}/domains`, { method: 'POST', token, body: { hostname } });
  assert.equal(res.status, 201, res.text);
  return res.json.domain;
}

async function verifyDomain(baseUrl, fixtures, siteId, domain) {
  fixtures.txt.set(domain.verification.txtName, [[domain.verification.txtValue]]);
  const res = await api(baseUrl, `/v1/sites/${siteId}/domains/${domain.id}/verify`, { method: 'POST', body: {} });
  assert.equal(res.status, 200, res.text);
  return res.json.domain;
}

async function createVerifiedDomain(t, baseUrl, fixtures, hostname, { owner, name } = {}) {
  const site = await createSite(baseUrl, { name: name || `site-${hostname}`, owner });
  const created = await addDomain(baseUrl, site.id, hostname);
  const domain = await verifyDomain(baseUrl, fixtures, site.id, created);
  return { site, domain };
}

async function activate(baseUrl, siteId, domainId, { token = TEST_TOKEN } = {}) {
  return api(baseUrl, `/v1/sites/${siteId}/domains/${domainId}/activate`, { method: 'POST', token, body: {} });
}

async function getDomain(baseUrl, siteId, domainId, { token = TEST_TOKEN } = {}) {
  return api(baseUrl, `/v1/sites/${siteId}/domains/${domainId}`, { token });
}

async function waitForActivation(baseUrl, siteId, domainId, { timeoutMs = 6000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await getDomain(baseUrl, siteId, domainId);
    if (res.status !== 200) throw new Error(`poll failed: ${res.status} ${res.text}`);
    last = res.json.domain;
    if (last.activationStatus === 'active' || last.activationStatus === 'blocked') return last;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out waiting for activation terminal state: ${JSON.stringify(last)}`);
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

async function activatedDeliveries(store, webhookId, domainId = null) {
  const rows = await store.listWebhookDeliveries(webhookId, { limit: 200 });
  return rows.filter((row) => row.event === 'site.domain.activated'
    && (!domainId || row.payload?.data?.domain?.id === domainId));
}

async function auditEvents(baseUrl, params) {
  const qs = new URLSearchParams({ limit: '500', ...params });
  const res = await api(baseUrl, `/v1/audit?${qs.toString()}`);
  assert.equal(res.status, 200, res.text);
  return res.json.events;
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

function assertNoOwnerData(payload, forbidden) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const value of forbidden) {
    assert.ok(!text.includes(value), `response leaked owner data: ${value}`);
  }
}

test('SCN-A1-DNS-GUIDANCE: domain creation returns TXT and custom-edge CNAME/A guidance with pending activation state', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl } = await startTestServer(t, {
    customDomainCnameTarget: EDGE_TARGET,
    customDomainEdgeIps: [EDGE_IP, '203.0.113.51'],
  }, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const site = await createSite(baseUrl, { name: 'guidance-site' });
  const res = await api(baseUrl, `/v1/sites/${site.id}/domains`, { method: 'POST', body: { hostname: 'shop.example.test' } });
  assert.equal(res.status, 201, res.text);
  const domain = res.json.domain;
  assert.equal(domain.status, 'pending');
  assert.equal(domain.verified, false);
  assert.equal(domain.tlsStatus, 'pending_domain_verification');
  assert.equal(domain.tls.status, 'pending_domain_verification');
  assert.equal(domain.activationStatus, 'pending');
  assert.deepEqual(domain.activationBlockers, []);
  assert.equal(domain.activated, false);
  assert.equal(domain.verification.txtName, '_fd-pages-verify.shop.example.test');
  assert.match(domain.verification.txtValue, /^fd-pages-verify=[0-9a-f]+$/);
  assert.equal(domain.verification.cnameName, 'shop.example.test');
  assert.equal(domain.verification.cnameTarget, EDGE_TARGET);
  assert.deepEqual(domain.verification.edgeIps, [EDGE_IP, '203.0.113.51']);

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-self-service-cli-guidance-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = { FD_PAGES_URL: baseUrl, FD_PAGES_PUBLIC_URL: baseUrl, PAGES_API_TOKEN: TEST_TOKEN };

  const cliJson = await runCli(['domain', 'add', site.id, 'cli-guidance.example.test', '--json'], env, tmp);
  assert.equal(cliJson.status, 0, cliJson.stderr);
  const cliDomain = JSON.parse(cliJson.stdout).domain;
  assert.equal(cliDomain.verification.cnameTarget, EDGE_TARGET);
  assert.deepEqual(cliDomain.verification.edgeIps, [EDGE_IP, '203.0.113.51']);
  assert.equal(cliDomain.verification.txtName, '_fd-pages-verify.cli-guidance.example.test');
  assert.equal(cliDomain.activationStatus, 'pending');

  const cliText = await runCli(['domain', 'add', site.id, 'cli-text-guidance.example.test'], env, tmp);
  assert.equal(cliText.status, 0, cliText.stderr);
  assert.ok(cliText.stdout.includes(EDGE_TARGET));
  assert.ok(cliText.stdout.includes(EDGE_IP));
  assert.ok(cliText.stdout.includes('_fd-pages-verify.cli-text-guidance.example.test'));

  const adminHtml = await (await fetch(`${baseUrl}/admin`)).text();
  assert.ok(adminHtml.includes('edgeIps'));
  assert.ok(adminHtml.includes('cnameTarget'));
});

test('SCN-A1-CONSTRAINTS-PRESERVED: reserved suffix, duplicate, quota, owner and auth constraints stay enforced', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl, store } = await startTestServer(t, { ...EDGE_CONFIG, maxDomainsPerSite: 1 }, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const alphaSite = await createSite(baseUrl, { name: 'alpha', owner: 'alpha' });
  const betaSite = await createSite(baseUrl, { name: 'beta', owner: 'beta' });
  const quotaSite = await createSite(baseUrl, { name: 'quota', owner: 'alpha' });
  const taken = await addDomain(baseUrl, betaSite.id, 'taken.example.test');
  const quotaDomain = await addDomain(baseUrl, quotaSite.id, 'quota-one.example.test');

  const alphaWrite = await api(baseUrl, '/v1/tokens', {
    method: 'POST',
    body: { name: 'alpha-writer', scopes: 'sites:read,sites:write', owner: 'alpha' },
  });
  assert.equal(alphaWrite.status, 201);
  const writeToken = alphaWrite.json.token.token;
  const alphaRead = await api(baseUrl, '/v1/tokens', {
    method: 'POST',
    body: { name: 'alpha-reader', scopes: 'sites:read', owner: 'alpha' },
  });
  assert.equal(alphaRead.status, 201);
  const readToken = alphaRead.json.token.token;
  const beforeSites = await api(baseUrl, '/v1/sites');
  const beforeDomains = await api(baseUrl, '/v1/domains');

  const cases = [
    [{ hostname: 'x.finddatatech.cloud' }, writeToken, alphaSite.id, 400, 'reserved_hostname'],
    [{ hostname: 'taken.example.test' }, writeToken, alphaSite.id, 409, 'domain_taken'],
    [{ hostname: 'other.example.test' }, writeToken, betaSite.id, 404, 'site_not_found'],
    [{ hostname: 'quota-two.example.test' }, writeToken, quotaSite.id, 429, 'domain_limit'],
    [{ hostname: 'https://bad.example/path' }, writeToken, alphaSite.id, 400, 'invalid_hostname'],
    [{ hostname: '127.0.0.1' }, writeToken, alphaSite.id, 400, 'invalid_hostname'],
    [{ hostname: 'localhost' }, writeToken, alphaSite.id, 400, 'invalid_hostname'],
    [{ hostname: 'bad_host.example.test' }, writeToken, alphaSite.id, 400, 'invalid_hostname'],
    [{ hostname: 'readonly.example.test' }, readToken, alphaSite.id, 403, 'forbidden'],
    [{ hostname: 'anonymous.example.test' }, null, alphaSite.id, 401, 'unauthorized'],
  ];
  for (const [body, token, siteId, status, code] of cases) {
    const res = await api(baseUrl, `/v1/sites/${siteId}/domains`, { method: 'POST', token, body });
    assert.equal(res.status, status, `${body.hostname} => ${res.text}`);
    assert.equal(res.json.error.code, code);
  }

  assert.equal(fixtures.calls.resolve4, 0);
  assert.equal(fixtures.calls.tls, 0);
  assert.equal(fixtures.calls.http, 0);
  assert.equal((await auditEvents(baseUrl, { action: 'edge.ask' })).length, 0);
  assert.deepEqual((await api(baseUrl, '/v1/sites')).json.sites.map((s) => s.id), beforeSites.json.sites.map((s) => s.id));
  assert.deepEqual((await api(baseUrl, '/v1/domains')).json.domains.map((d) => d.id), beforeDomains.json.domains.map((d) => d.id));
  assert.equal((await store.getSiteDomain(betaSite.id, taken.id)).hostname, 'taken.example.test');
  assert.equal((await store.getSiteDomain(quotaSite.id, quotaDomain.id)).hostname, 'quota-one.example.test');
});

test('SCN-A1-ACTIVATE-UNVERIFIED: activation before TXT verification returns 409 without probing or changing state', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl, store, app } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const site = await createSite(baseUrl, { name: 'unverified-site' });
  const domain = await addDomain(baseUrl, site.id, 'unverified.example.test');
  pointDnsAtEdge(fixtures, 'unverified.example.test');
  makeEdgeReady(fixtures, 'unverified.example.test');
  const webhook = await createActivationWebhook(baseUrl, site.id);

  const res = await activate(baseUrl, site.id, domain.id);
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.error.code, 'domain_not_verified');
  assert.match(res.json.error.message, /TXT|verify|验证/i);
  assert.equal(fixtures.calls.resolve4, 0);
  assert.equal(fixtures.calls.resolveCname, 0);
  assert.equal(fixtures.calls.tls, 0);
  assert.equal(fixtures.calls.http, 0);
  assert.equal((await auditEvents(baseUrl, { action: 'edge.ask' })).length, 0);
  assert.equal((await auditEvents(baseUrl, { action: 'site.domain.activate' })).length, 0);
  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 0);

  const view = (await getDomain(baseUrl, site.id, domain.id)).json.domain;
  assert.equal(view.status, 'pending');
  assert.equal(view.tlsStatus, 'pending_domain_verification');
  assert.equal(view.activationStatus, 'pending');
  assert.deepEqual(view.activationBlockers, []);
  assert.equal(view.tls.checkedAt, null);

  const verified = await verifyDomain(baseUrl, fixtures, site.id, domain);
  assert.equal(verified.status, 'active');
  assert.equal(verified.verifiedAt !== null, true);
  assert.equal(verified.tlsStatus, 'edge_activation_required');
  assert.equal(verified.activationStatus, 'pending');
  assert.deepEqual(verified.activationBlockers, []);
});

test('SCN-A2-ACTIVATE-SUCCESS: verified domain with edge DNS/ACME/route activates via 202 + poll and emits event once', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl, store, app } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createVerifiedDomain(t, baseUrl, fixtures, 'shop.example.test', { name: 'activate-success' });
  pointDnsAtEdge(fixtures, 'shop.example.test');
  makeEdgeReady(fixtures, 'shop.example.test');
  const webhook = await createActivationWebhook(baseUrl, site.id);
  const beforeDetail = await api(baseUrl, `/v1/sites/${site.id}`);

  const release = fixtures.hold();
  const started = await activate(baseUrl, site.id, domain.id);
  assert.equal(started.status, 202, started.text);
  const accepted = started.json;
  assert.equal(accepted.domainId, domain.id);
  assert.equal(accepted.hostname, 'shop.example.test');
  assert.equal(accepted.activationStatus, 'provisioning');
  assert.deepEqual(accepted.activationBlockers, []);
  assert.ok(accepted.activationUpdatedAt && !Number.isNaN(Date.parse(accepted.activationUpdatedAt)));
  assert.equal(accepted.activated, false);
  assert.equal(accepted.tlsStatus, 'edge_activation_required');
  assert.ok(accepted.tls && typeof accepted.tls === 'object');
  for (const key of ['status', 'checkedAt', 'blockers', 'summary']) {
    assert.ok(Object.prototype.hasOwnProperty.call(accepted.tls, key), `activate response missing tls.${key}`);
  }

  const provisioning = (await getDomain(baseUrl, site.id, domain.id)).json.domain;
  assert.equal(provisioning.activationStatus, 'provisioning');
  assert.notEqual(provisioning.tlsStatus, 'active');
  assert.equal(provisioning.activated, false);

  release();
  const view = await waitForActivation(baseUrl, site.id, domain.id);
  assert.equal(view.id, domain.id);
  assert.equal(view.domainId, domain.id);
  assert.equal(view.activationStatus, 'active');
  assert.deepEqual(view.activationBlockers, []);
  assert.equal(view.activated, true);
  assert.equal(view.tlsStatus, 'active');
  assert.equal(view.tls.status, 'active');
  assert.ok(view.tls.checkedAt && !Number.isNaN(Date.parse(view.tls.checkedAt)));
  assert.equal(view.activationUpdatedAt, view.tls.checkedAt);
  assert.equal(view.tls.summary.ok, true);
  assert.deepEqual(view.tls.summary.blockers, []);
  for (const name of ['dnsA', 'dnsCname', 'httpsCertificate', 'httpsHost']) {
    assert.equal(view.tls.summary.checks[name].ok, true, `${name} should be ok`);
  }
  assert.deepEqual(view.tls.blockers, []);

  const activates = await auditEvents(baseUrl, { action: 'site.domain.activate', subject_id: site.id });
  assert.equal(activates.length, 1);
  assert.equal(activates[0].detail.domainId, domain.id);
  assert.equal(activates[0].detail.hostname, 'shop.example.test');
  assert.equal(activates[0].detail.activated, true);
  assert.equal(activates[0].detail.tlsStatus, 'active');
  assert.deepEqual(activates[0].detail.blockers, []);

  await app.webhooks.flush();
  const deliveries = await activatedDeliveries(store, webhook.id);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].payload.data.siteId, site.id);
  assert.equal(deliveries[0].payload.data.domain.id, domain.id);
  assert.equal(deliveries[0].payload.data.domain.activationStatus, 'active');

  const afterDetail = await api(baseUrl, `/v1/sites/${site.id}`);
  assert.deepEqual(afterDetail.json.site, beforeDetail.json.site);
  assert.deepEqual(afterDetail.json.versions, beforeDetail.json.versions);
  assert.deepEqual(afterDetail.json.shares, beforeDetail.json.shares);
  const listed = await api(baseUrl, `/v1/sites/${site.id}/domains`);
  const all = await api(baseUrl, '/v1/domains');
  assert.equal(listed.json.domains[0].activationStatus, 'active');
  assert.equal(listed.json.domains[0].activated, true);
  assert.equal(all.json.domains.find((d) => d.id === domain.id).activationStatus, 'active');
  assert.equal(all.json.domains.find((d) => d.id === domain.id).tlsStatus, 'active');
});

test('SCN-A2-BLOCKED-DNS-RETRY: DNS not pointed blocks activation with dns blockers and retries in place', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl, store, app } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createVerifiedDomain(t, baseUrl, fixtures, 'dns-blocked.example.test', { name: 'blocked-dns' });
  // Certificate and Host route are ready, but DNS has no A/CNAME yet.
  makeEdgeReady(fixtures, 'dns-blocked.example.test');
  const webhook = await createActivationWebhook(baseUrl, site.id);
  const beforeSite = await api(baseUrl, `/v1/sites/${site.id}`);

  const first = await activate(baseUrl, site.id, domain.id);
  assert.equal(first.status, 202, first.text);
  const blocked = await waitForActivation(baseUrl, site.id, domain.id);
  assert.equal(blocked.activationStatus, 'blocked');
  assert.deepEqual(blocked.activationBlockers, ['dnsA', 'dnsCname']);
  assert.equal(blocked.activated, false);
  assert.equal(blocked.tlsStatus, 'edge_activation_required');
  assert.equal(blocked.tls.status, 'edge_activation_required');
  assert.equal(blocked.tls.summary.checks.dnsA.ok, false);
  assert.equal(blocked.tls.summary.checks.dnsCname.ok, false);
  assert.deepEqual(blocked.tls.blockers, ['dnsA', 'dnsCname']);

  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 0);
  let audits = await auditEvents(baseUrl, { action: 'site.domain.activate', subject_id: site.id });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].detail.domainId, domain.id);
  assert.equal(audits[0].detail.activated, false);
  assert.deepEqual(audits[0].detail.blockers, ['dnsA', 'dnsCname']);
  assert.equal(audits[0].detail.tlsStatus, 'edge_activation_required');

  const afterBlocked = await api(baseUrl, `/v1/sites/${site.id}`);
  assert.equal(afterBlocked.json.domains[0].id, domain.id);
  assert.equal(afterBlocked.json.domains[0].status, 'active');
  assert.equal(afterBlocked.json.domains[0].verified, true);
  assert.deepEqual(afterBlocked.json.site, beforeSite.json.site);

  // Fix DNS, retry the same domainId in place.
  pointDnsAtEdge(fixtures, 'dns-blocked.example.test');
  const second = await activate(baseUrl, site.id, domain.id);
  assert.equal(second.status, 202, second.text);
  const active = await waitForActivation(baseUrl, site.id, domain.id);
  assert.equal(active.id, domain.id);
  assert.equal(active.activationStatus, 'active');
  assert.deepEqual(active.activationBlockers, []);
  assert.equal(active.tlsStatus, 'active');
  assert.equal(active.activated, true);

  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 1);
  audits = await auditEvents(baseUrl, { action: 'site.domain.activate', subject_id: site.id });
  assert.equal(audits.length, 2);
  assert.ok(audits.every((event) => event.detail.domainId === domain.id));
  assert.equal(audits.filter((event) => event.detail.activated === true).length, 1);
  assert.deepEqual(audits.find((event) => event.detail.activated === true).detail.blockers, []);
});

test('SCN-A2-BLOCKED-CERT-RETRY: untrusted certificate and missing edge marker block cert/host then retry succeeds', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl, store, app } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createVerifiedDomain(t, baseUrl, fixtures, 'cert-blocked.example.test', { name: 'blocked-cert' });
  pointDnsAtEdge(fixtures, 'cert-blocked.example.test');
  fixtures.tls.set('cert-blocked.example.test', untrustedCert('cert-blocked.example.test'));
  fixtures.httpResponses.set('cert-blocked.example.test', { status: 200, headers: { server: 'parked' } });
  const webhook = await createActivationWebhook(baseUrl, site.id);

  const first = await activate(baseUrl, site.id, domain.id);
  assert.equal(first.status, 202, first.text);
  const blocked = await waitForActivation(baseUrl, site.id, domain.id);
  assert.equal(blocked.activationStatus, 'blocked');
  assert.deepEqual(blocked.activationBlockers, ['httpsCertificate', 'httpsHost']);
  assert.equal(blocked.activated, false);
  assert.equal(blocked.tlsStatus, 'edge_activation_required');
  assert.equal(blocked.tls.summary.checks.dnsA.ok, true);
  assert.equal(blocked.tls.summary.checks.dnsCname.ok, true);
  assert.equal(blocked.tls.summary.checks.httpsCertificate.ok, false);
  assert.equal(blocked.tls.summary.checks.httpsCertificate.reason, 'certificate_invalid');
  assert.equal(blocked.tls.summary.checks.httpsHost.ok, false);
  assert.equal(blocked.tls.summary.checks.httpsHost.reason, 'https_host_route_mismatch');

  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 0);
  const listed = await api(baseUrl, `/v1/sites/${site.id}/domains`);
  assert.equal(listed.json.domains[0].activationStatus, 'blocked');
  assert.deepEqual(listed.json.domains[0].activationBlockers, ['httpsCertificate', 'httpsHost']);
  assert.notEqual(listed.json.domains[0].tlsStatus, 'active');

  // Edge finishes ACME issuance and serves the platform route for the Host.
  makeEdgeReady(fixtures, 'cert-blocked.example.test');
  const second = await activate(baseUrl, site.id, domain.id);
  assert.equal(second.status, 202, second.text);
  const active = await waitForActivation(baseUrl, site.id, domain.id);
  assert.equal(active.id, domain.id);
  assert.equal(active.activationStatus, 'active');
  assert.equal(active.tlsStatus, 'active');
  assert.deepEqual(active.activationBlockers, []);
  assert.equal(active.activated, true);
  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 1);
});

test('SCN-A2-IDEMPOTENT: repeated activate/check are idempotent and concurrent triggers emit one activation', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl, store, app } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createVerifiedDomain(t, baseUrl, fixtures, 'idem.example.test', { name: 'idempotent' });
  pointDnsAtEdge(fixtures, 'idem.example.test');
  makeEdgeReady(fixtures, 'idem.example.test');
  const webhook = await createActivationWebhook(baseUrl, site.id);

  let res = await activate(baseUrl, site.id, domain.id);
  assert.equal(res.status, 202, res.text);
  const firstActive = await waitForActivation(baseUrl, site.id, domain.id);
  assert.equal(firstActive.activationStatus, 'active');
  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id, domain.id)).length, 1);
  const firstUpdatedAt = firstActive.activationUpdatedAt;
  const firstCheckedAt = firstActive.tls.checkedAt;

  await new Promise((resolve) => setTimeout(resolve, 10));
  res = await activate(baseUrl, site.id, domain.id);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.activationStatus, 'active');
  assert.deepEqual(res.json.activationBlockers, []);
  assert.equal(res.json.activated, false);
  assert.equal(res.json.tlsStatus, 'active');
  assert.ok(Date.parse(res.json.activationUpdatedAt) > Date.parse(firstUpdatedAt));
  assert.ok(Date.parse(res.json.tls.checkedAt) > Date.parse(firstCheckedAt));

  await new Promise((resolve) => setTimeout(resolve, 10));
  res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}/check`, { method: 'POST', body: {} });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.activated, false);
  assert.equal(res.json.activationStatus, 'active');
  assert.deepEqual(res.json.activationBlockers, []);
  assert.equal(res.json.tlsStatus, 'active');
  assert.equal(res.json.domain.activationStatus, 'active');
  assert.equal(res.json.domain.activated, true);

  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id, domain.id)).length, 1);
  let audits = await auditEvents(baseUrl, { action: 'site.domain.activate', subject_id: site.id });
  assert.equal(audits.filter((e) => e.detail.activated === true).length, 1);

  // Concurrent activation on a fresh domain: both accepted, only one transition/event.
  const raceCreated = await addDomain(baseUrl, site.id, 'race.example.test');
  const race = await verifyDomain(baseUrl, fixtures, site.id, raceCreated);
  pointDnsAtEdge(fixtures, 'race.example.test');
  makeEdgeReady(fixtures, 'race.example.test');
  const release = fixtures.hold();
  const [a, b] = await Promise.all([
    activate(baseUrl, site.id, race.id),
    activate(baseUrl, site.id, race.id),
  ]);
  assert.ok([200, 202].includes(a.status), a.text);
  assert.ok([200, 202].includes(b.status), b.text);
  release();
  const raceActive = await waitForActivation(baseUrl, site.id, race.id);
  assert.equal(raceActive.activationStatus, 'active');
  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id, race.id)).length, 1);
  audits = await auditEvents(baseUrl, { action: 'site.domain.activate', subject_id: site.id });
  assert.equal(audits.filter((e) => e.detail.activated === true && e.detail.domainId === race.id).length, 1);

  // Concurrent self-check on another fresh domain: only one activated=true response/event.
  const checkCreated = await addDomain(baseUrl, site.id, 'race-check.example.test');
  const raceCheck = await verifyDomain(baseUrl, fixtures, site.id, checkCreated);
  pointDnsAtEdge(fixtures, 'race-check.example.test');
  makeEdgeReady(fixtures, 'race-check.example.test');
  const releaseCheck = fixtures.hold();
  const c1Promise = api(baseUrl, `/v1/sites/${site.id}/domains/${raceCheck.id}/check`, { method: 'POST', body: {} });
  const c2Promise = api(baseUrl, `/v1/sites/${site.id}/domains/${raceCheck.id}/check`, { method: 'POST', body: {} });
  await new Promise((resolve) => setTimeout(resolve, 30));
  releaseCheck();
  const [c1, c2] = await Promise.all([c1Promise, c2Promise]);
  assert.equal(c1.status, 200, c1.text);
  assert.equal(c2.status, 200, c2.text);
  assert.equal([c1, c2].filter((r) => r.json.activated === true).length <= 1, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id, raceCheck.id)).length, 1);
});

test('SCN-A2-SURFACES: CLI, SDK, admin console and domain endpoints expose consistent activation state and blockers', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const site = await createSite(baseUrl, { name: 'surfaces' });
  const okCreated = await addDomain(baseUrl, site.id, 'ok.example.test');
  const okDomain = await verifyDomain(baseUrl, fixtures, site.id, okCreated);
  const blockedCreated = await addDomain(baseUrl, site.id, 'blocked.example.test');
  const blockedDomain = await verifyDomain(baseUrl, fixtures, site.id, blockedCreated);
  pointDnsAtEdge(fixtures, 'ok.example.test');
  makeEdgeReady(fixtures, 'ok.example.test');
  makeEdgeReady(fixtures, 'blocked.example.test'); // HTTPS ready, DNS deliberately absent.

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-self-service-cli-activate-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = { FD_PAGES_URL: baseUrl, FD_PAGES_PUBLIC_URL: baseUrl, PAGES_API_TOKEN: TEST_TOKEN };

  let r = await runCli(['domain', 'activate', site.id, okDomain.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const okJson = JSON.parse(r.stdout);
  assert.equal(okJson.hostname, 'ok.example.test');
  assert.equal(okJson.activationStatus, 'active');
  assert.equal(okJson.tlsStatus, 'active');
  assert.equal(okJson.activated, true);
  assert.deepEqual(okJson.activationBlockers, []);

  r = await runCli(['domain', 'activate', site.id, blockedDomain.id, '--json'], env, tmp);
  assert.equal(r.status, 2, r.stderr);
  const blockedJson = JSON.parse(r.stdout);
  assert.equal(blockedJson.activationStatus, 'blocked');
  assert.equal(blockedJson.activated, false);
  assert.ok(blockedJson.activationBlockers.includes('dnsA'));

  r = await runCli(['domain', 'activate', site.id, okDomain.id], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /activationStatus=active|activation=active/);
  assert.match(r.stdout, /activated=true/);
  assert.match(r.stdout, /tlsStatus=active|tls=active/);

  r = await runCli(['domain', 'activate', site.id, blockedDomain.id], env, tmp);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /activationStatus=blocked|activation=blocked/);
  assert.match(r.stdout, /activated=false/);
  assert.ok(r.stdout.includes('dnsA'));

  // SDK: 202 provisioning response then poll getDomain to terminal.
  const sdkCreated = await addDomain(baseUrl, site.id, 'sdk.example.test');
  const sdkDomain = await verifyDomain(baseUrl, fixtures, site.id, sdkCreated);
  pointDnsAtEdge(fixtures, 'sdk.example.test');
  makeEdgeReady(fixtures, 'sdk.example.test');
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const started = await client.activateDomain(site.id, sdkDomain.id);
  assert.equal(started.activationStatus, 'provisioning');
  assert.equal(started.activated, false);
  let sdkView = null;
  for (let i = 0; i < 100; i += 1) {
    const got = await client.getDomain(site.id, sdkDomain.id);
    sdkView = got.domain;
    if (sdkView.activationStatus === 'active' || sdkView.activationStatus === 'blocked') break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(sdkView.activationStatus, 'active');
  assert.equal(sdkView.tlsStatus, 'active');
  assert.equal(sdkView.activated, true);
  const again = await client.activateDomain(site.id, sdkDomain.id);
  assert.equal(again.activationStatus, 'active');
  assert.equal(again.activated, false);

  // Admin console ships activation status fields and a one-click activate button that polls the domain endpoint.
  const html = await (await fetch(`${baseUrl}/admin`)).text();
  for (const text of ['domain-activate', '一键激活', 'activationStatus', 'activationBlockers', 'activationUpdatedAt', '/activate']) {
    assert.ok(html.includes(text), `admin html missing ${text}`);
  }

  // All list/detail surfaces agree on activation state.
  const bySite = await api(baseUrl, `/v1/sites/${site.id}/domains`);
  const siteDetail = await api(baseUrl, `/v1/sites/${site.id}`);
  const allDomains = await api(baseUrl, '/v1/domains');
  const find = (list, id) => list.find((d) => d.id === id);
  for (const collection of [bySite.json.domains, siteDetail.json.domains, allDomains.json.domains]) {
    assert.equal(find(collection, okDomain.id).activationStatus, 'active');
    assert.equal(find(collection, okDomain.id).tlsStatus, 'active');
    assert.equal(find(collection, blockedDomain.id).activationStatus, 'blocked');
    assert.ok(find(collection, blockedDomain.id).activationBlockers.includes('dnsA'));
  }
});

test('SCN-ACTIVATE-AUTH-SCOPE: activation enforces auth, scope and owner isolation without side effects', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl, store, app } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const alpha = await createVerifiedDomain(t, baseUrl, fixtures, 'alpha-act.example.test', { owner: 'alpha', name: 'alpha-site' });
  const beta = await createVerifiedDomain(t, baseUrl, fixtures, 'beta-act.example.test', { owner: 'beta', name: 'beta-site' });
  pointDnsAtEdge(fixtures, 'alpha-act.example.test');
  makeEdgeReady(fixtures, 'alpha-act.example.test');

  const writeToken = (await api(baseUrl, '/v1/tokens', {
    method: 'POST',
    body: { name: 'alpha-writer', scopes: 'sites:read,sites:write', owner: 'alpha' },
  })).json.token.token;
  const readToken = (await api(baseUrl, '/v1/tokens', {
    method: 'POST',
    body: { name: 'alpha-reader', scopes: 'sites:read', owner: 'alpha' },
  })).json.token.token;
  const betaWrite = (await api(baseUrl, '/v1/tokens', {
    method: 'POST',
    body: { name: 'beta-writer', scopes: 'sites:read,sites:write', owner: 'beta' },
  })).json.token.token;
  const webhook = await createActivationWebhook(baseUrl, alpha.site.id);

  let res = await activate(baseUrl, alpha.site.id, alpha.domain.id, { token: null });
  assert.equal(res.status, 401);
  assert.equal(res.json.error.code, 'unauthorized');
  res = await activate(baseUrl, alpha.site.id, alpha.domain.id, { token: readToken });
  assert.equal(res.status, 403);
  assert.equal(res.json.error.code, 'forbidden');
  res = await activate(baseUrl, beta.site.id, beta.domain.id, { token: writeToken });
  assert.equal(res.status, 404);
  assert.equal(res.json.error.code, 'site_not_found');
  res = await activate(baseUrl, alpha.site.id, beta.domain.id, { token: writeToken });
  assert.equal(res.status, 404);
  assert.equal(res.json.error.code, 'domain_not_found');
  res = await activate(baseUrl, alpha.site.id, 'dom_missing', { token: writeToken });
  assert.equal(res.status, 404);
  assert.equal(res.json.error.code, 'domain_not_found');

  assert.equal(fixtures.calls.resolve4, 0);
  assert.equal(fixtures.calls.tls, 0);
  assert.equal((await auditEvents(baseUrl, { action: 'site.domain.activate' })).length, 0);
  assert.equal((await auditEvents(baseUrl, { action: 'edge.ask' })).length, 0);
  await app.webhooks.flush();
  assert.equal((await activatedDeliveries(store, webhook.id)).length, 0);
  assert.equal((await getDomain(baseUrl, alpha.site.id, alpha.domain.id)).json.domain.activationStatus, 'pending');
  assert.equal((await getDomain(baseUrl, beta.site.id, beta.domain.id)).json.domain.activationStatus, 'pending');

  res = await activate(baseUrl, alpha.site.id, alpha.domain.id, { token: writeToken });
  assert.equal(res.status, 202, res.text);
  const view = await waitForActivation(baseUrl, alpha.site.id, alpha.domain.id);
  assert.equal(view.activationStatus, 'active');
  assert.ok(fixtures.calls.tls >= 1);
});

test('SCN-A3-REVOKE-SUSPENDED: suspended site is denied by edge ask and Host returns 410 until resumed', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl, store, app } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createVerifiedDomain(t, baseUrl, fixtures, 'suspend.example.test', { name: 'suspend-site' });
  pointDnsAtEdge(fixtures, 'suspend.example.test');
  makeEdgeReady(fixtures, 'suspend.example.test');
  let res = await activate(baseUrl, site.id, domain.id);
  assert.equal(res.status, 202, res.text);
  await waitForActivation(baseUrl, site.id, domain.id);

  let page = await rawRequest(baseUrl, '/', { headers: { Host: 'suspend.example.test' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers['x-fd-pages-edge'], 'custom-domain');
  let ask = await edgeAsk(baseUrl, { domain: 'suspend.example.test' });
  assert.equal(ask.status, 200);
  assert.equal(ask.json.allowed, true);

  res = await api(baseUrl, `/v1/sites/${site.id}`, { method: 'PATCH', body: { suspended: true, suspend_reason: 'abuse review' } });
  assert.equal(res.status, 200, res.text);

  ask = await edgeAsk(baseUrl, { domain: 'suspend.example.test' });
  assert.equal(ask.status, 403, ask.text);
  assert.equal(ask.json.allowed, false);
  assert.equal(ask.json.reason, 'site_suspended');
  assertNoOwnerData(ask.json, [site.id, 'suspend-site', TEST_TOKEN, EDGE_ASK_TOKEN]);

  page = await rawRequest(baseUrl, '/', { headers: { Host: 'suspend.example.test' } });
  assert.equal(page.status, 410);
  assert.equal(page.headers['x-fd-pages-edge'], 'custom-domain');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.ok(!page.body.includes('Self Service Site'));

  const askAudit = await auditEvents(baseUrl, { action: 'edge.ask', subject_id: 'suspend.example.test' });
  const denyEvent = askAudit.find((e) => e.detail && e.detail.allowed === false && e.detail.reason === 'site_suspended');
  assert.ok(denyEvent, 'missing edge.ask deny audit');
  assert.equal(denyEvent.detail.hostname, 'suspend.example.test');
  assert.ok(!JSON.stringify(denyEvent).includes(EDGE_ASK_TOKEN));
  assert.ok((await auditEvents(baseUrl, { action: 'site.suspend', subject_id: site.id })).length >= 1);

  res = await api(baseUrl, `/v1/sites/${site.id}`, { method: 'PATCH', body: { suspended: false } });
  assert.equal(res.status, 200, res.text);
  ask = await edgeAsk(baseUrl, { domain: 'suspend.example.test' });
  assert.equal(ask.status, 200, ask.text);
  assert.equal(ask.json.allowed, true);
  page = await rawRequest(baseUrl, '/', { headers: { Host: 'suspend.example.test' } });
  assert.equal(page.status, 200);
  assert.ok(page.body.includes('Self Service Site'));
  assert.ok((await auditEvents(baseUrl, { action: 'site.resume', subject_id: site.id })).length >= 1);
  assert.ok((await activatedDeliveries(store, (await createActivationWebhook(baseUrl, site.id)).id)).length === 0);
  await app.webhooks.flush();
});

test('SCN-A3-REVOKE-DELETED-EXPIRED: deleted domain/site and expired site revoke edge ask and Host never serves content', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  async function activeSiteDomain(hostname, name) {
    const created = await createVerifiedDomain(t, baseUrl, fixtures, hostname, { name });
    pointDnsAtEdge(fixtures, hostname);
    makeEdgeReady(fixtures, hostname);
    const res = await activate(baseUrl, created.site.id, created.domain.id);
    assert.equal(res.status, 202, res.text);
    const view = await waitForActivation(baseUrl, created.site.id, created.domain.id);
    assert.equal(view.activationStatus, 'active');
    return created;
  }

  const one = await activeSiteDomain('deleted-domain.example.test', 'delete-domain');
  const two = await activeSiteDomain('deleted-site.example.test', 'delete-site');
  const three = await activeSiteDomain('expired-site.example.test', 'expired-site');

  // Delete the domain row.
  let res = await api(baseUrl, `/v1/sites/${one.site.id}/domains/${one.domain.id}`, { method: 'DELETE' });
  assert.equal(res.status, 200, res.text);
  let ask = await edgeAsk(baseUrl, { domain: 'deleted-domain.example.test' });
  assert.equal(ask.status, 403, ask.text);
  assert.equal(ask.json.allowed, false);
  assert.equal(ask.json.reason, 'domain_not_found');
  assertNoOwnerData(ask.json, [one.site.id, 'delete-domain']);
  let page = await rawRequest(baseUrl, '/', { headers: { Host: 'deleted-domain.example.test' } });
  assert.equal(page.status, 404);
  assert.equal(page.headers['x-fd-pages-edge'], 'custom-domain');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.ok(!page.body.includes('Self Service Site'));

  // Delete the whole site (domain row cascades).
  res = await api(baseUrl, `/v1/sites/${two.site.id}`, { method: 'DELETE' });
  assert.equal(res.status, 200, res.text);
  ask = await edgeAsk(baseUrl, { domain: 'deleted-site.example.test' });
  assert.equal(ask.status, 403, ask.text);
  assert.equal(ask.json.allowed, false);
  assert.equal(ask.json.reason, 'domain_not_found');
  page = await rawRequest(baseUrl, '/', { headers: { Host: 'deleted-site.example.test' } });
  assert.equal(page.status, 404);
  assert.equal(page.headers['x-fd-pages-edge'], 'custom-domain');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.ok(!page.body.includes('Self Service Site'));

  // Expire the site while its domain row remains.
  res = await api(baseUrl, `/v1/sites/${three.site.id}`, {
    method: 'PATCH',
    body: { expires_at: new Date(Date.now() - 3600 * 1000).toISOString() },
  });
  assert.equal(res.status, 200, res.text);
  ask = await edgeAsk(baseUrl, { domain: 'expired-site.example.test' });
  assert.equal(ask.status, 403, ask.text);
  assert.equal(ask.json.allowed, false);
  assert.equal(ask.json.reason, 'site_expired');
  assertNoOwnerData(ask.json, [three.site.id, 'expired-site']);
  page = await rawRequest(baseUrl, '/', { headers: { Host: 'expired-site.example.test' } });
  assert.equal(page.status, 404);
  assert.equal(page.headers['x-fd-pages-edge'], 'custom-domain');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.ok(!page.body.includes('Self Service Site'));

  // Any unknown Host hitting fd-pages directly is never served the platform homepage.
  page = await rawRequest(baseUrl, '/', { headers: { Host: 'never-bound.example.test' } });
  assert.equal(page.status, 404);
  assert.equal(page.headers['x-fd-pages-edge'], 'custom-domain');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.ok(!page.body.includes('fd-pages'));

  for (const hostname of ['deleted-domain.example.test', 'deleted-site.example.test', 'expired-site.example.test']) {
    const events = await auditEvents(baseUrl, { action: 'edge.ask', subject_id: hostname });
    assert.ok(events.some((e) => e.detail.allowed === false && e.detail.hostname === hostname), `missing deny audit for ${hostname}`);
  }
});

test('SCN-EDGE-ASK-ALLOW: edge ask allows TXT-verified usable domains (including not yet activated) with minimal response', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createVerifiedDomain(t, baseUrl, fixtures, 'shop.example.test', { name: 'edge-allow-site' });
  assert.equal(domain.tlsStatus, 'edge_activation_required');

  let ask = await edgeAsk(baseUrl, { domain: 'shop.example.test' });
  assert.equal(ask.status, 200, ask.text);
  assert.deepEqual(ask.json, { allowed: true, domain: 'shop.example.test', reason: 'ok' });
  assert.deepEqual(Object.keys(ask.json).sort(), ['allowed', 'domain', 'reason']);
  assertNoOwnerData(ask.json, [site.id, 'edge-allow-site', TEST_TOKEN, EDGE_ASK_TOKEN]);

  // Normalized forms (case + trailing dot) are treated as the same hostname.
  ask = await edgeAsk(baseUrl, { domain: 'SHOP.Example.TEST.' });
  assert.equal(ask.status, 200, ask.text);
  assert.equal(ask.json.allowed, true);
  assert.equal(ask.json.domain, 'shop.example.test');

  const events = await auditEvents(baseUrl, { action: 'edge.ask', subject_id: 'shop.example.test' });
  assert.ok(events.length >= 2);
  const event = events[0];
  assert.equal(event.detail.hostname, 'shop.example.test');
  assert.equal(event.detail.allowed, true);
  assert.equal(event.detail.reason, 'ok');
  assert.ok(!JSON.stringify(event).includes(EDGE_ASK_TOKEN));
});

test('SCN-EDGE-ASK-DENY: unverified, reserved, suspended, expired, deleted, unknown and invalid domains are denied with audit', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });

  const unverifiedSite = await createSite(baseUrl, { name: 'unverified-ask-site' });
  await addDomain(baseUrl, unverifiedSite.id, 'unverified.example.test');

  const suspended = await createVerifiedDomain(t, baseUrl, fixtures, 'suspended-ask.example.test', { name: 'suspended-ask' });
  await api(baseUrl, `/v1/sites/${suspended.site.id}`, { method: 'PATCH', body: { suspended: true, suspend_reason: 'hold' } });

  const expired = await createVerifiedDomain(t, baseUrl, fixtures, 'expired-ask.example.test', { name: 'expired-ask' });
  await api(baseUrl, `/v1/sites/${expired.site.id}`, {
    method: 'PATCH',
    body: { expires_at: new Date(Date.now() - 3600 * 1000).toISOString() },
  });

  const deleted = await createVerifiedDomain(t, baseUrl, fixtures, 'deleted-ask.example.test', { name: 'deleted-ask' });
  await api(baseUrl, `/v1/sites/${deleted.site.id}/domains/${deleted.domain.id}`, { method: 'DELETE' });

  const cases = [
    [{ domain: 'unverified.example.test' }, 403, 'domain_not_verified', 'unverified.example.test'],
    [{ domain: 'x.finddatatech.cloud' }, 403, 'reserved_hostname', 'x.finddatatech.cloud'],
    [{ domain: 'suspended-ask.example.test' }, 403, 'site_suspended', 'suspended-ask.example.test'],
    [{ domain: 'expired-ask.example.test' }, 403, 'site_expired', 'expired-ask.example.test'],
    [{ domain: 'deleted-ask.example.test' }, 403, 'domain_not_found', 'deleted-ask.example.test'],
    [{ domain: 'never-bound.example.test' }, 403, 'domain_not_found', 'never-bound.example.test'],
    [{ rawQuery: '' }, 400, 'invalid_domain', ''],
    [{ rawQuery: 'domain=' }, 400, 'invalid_domain', ''],
    [{ rawQuery: 'domain=*.example.test' }, 400, 'invalid_domain', '*.example.test'],
    [{ rawQuery: 'domain=shop.example.test%3A443' }, 400, 'invalid_domain', 'shop.example.test:443'],
    [{ rawQuery: 'domain=shop.example.test%2Fpath' }, 400, 'invalid_domain', 'shop.example.test/path'],
  ];
  for (const [params, status, reason, hostname] of cases) {
    const ask = await edgeAsk(baseUrl, params);
    assert.equal(ask.status, status, `${JSON.stringify(params)} => ${ask.text}`);
    assert.equal(ask.json.allowed, false);
    assert.equal(ask.json.reason, reason);
    assert.ok(!('siteId' in ask.json) && !('owner' in ask.json));
    assert.ok(!ask.text.includes(EDGE_ASK_TOKEN));
    if (hostname) {
      const events = await auditEvents(baseUrl, { action: 'edge.ask', subject_id: hostname });
      assert.ok(events.some((e) => e.detail && e.detail.allowed === false && e.detail.reason === reason), `missing deny audit ${hostname}/${reason}`);
      assert.ok(!events.some((e) => JSON.stringify(e).includes(EDGE_ASK_TOKEN)));
    }
  }

  // Denials did not mutate any domain or site state.
  assert.equal((await api(baseUrl, `/v1/sites/${unverifiedSite.id}/domains`)).json.domains[0].status, 'pending');
  assert.equal((await api(baseUrl, `/v1/sites/${suspended.site.id}`)).json.site.suspended, true);
  assert.equal((await api(baseUrl, `/v1/sites/${expired.site.id}/domains`)).json.domains[0].status, 'active');
});

test('SCN-EDGE-ASK-AUTH-FAILCLOSED: missing/wrong/admin tokens and unconfigured token fail closed without leaks', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createVerifiedDomain(t, baseUrl, fixtures, 'auth-ask.example.test', { name: 'auth-ask' });
  const ownerToken = (await api(baseUrl, '/v1/tokens', {
    method: 'POST',
    body: { name: 'owner-reader', scopes: 'sites:read', owner: 'alpha' },
  })).json.token.token;

  let ask = await edgeAsk(baseUrl, { domain: 'auth-ask.example.test', sendHeader: false });
  assert.equal(ask.status, 401, ask.text);
  assert.equal(ask.json.allowed, false);
  assert.ok(!ask.text.includes(EDGE_ASK_TOKEN));
  assert.ok(!('domain' in ask.json) && !('siteId' in ask.json));

  ask = await edgeAsk(baseUrl, { domain: 'auth-ask.example.test', token: 'wrong-token' });
  assert.equal(ask.status, 403, ask.text);
  assert.equal(ask.json.allowed, false);

  ask = await edgeAsk(baseUrl, {
    domain: 'auth-ask.example.test',
    sendHeader: false,
    headers: { Authorization: `Bearer ${TEST_TOKEN}` },
  });
  assert.equal(ask.status, 403, ask.text);
  assert.equal(ask.json.allowed, false);

  ask = await edgeAsk(baseUrl, { domain: 'auth-ask.example.test', sendHeader: false, headers: { Authorization: `Bearer ${ownerToken}` } });
  assert.equal(ask.status, 403, ask.text);
  assert.equal(ask.json.allowed, false);

  ask = await edgeAsk(baseUrl, { domain: 'auth-ask.example.test', token: TEST_TOKEN });
  assert.equal(ask.status, 403, ask.text);
  assert.equal(ask.json.allowed, false);

  const audits = await auditEvents(baseUrl, { action: 'edge.ask' });
  assert.equal(audits.filter((e) => e.detail && e.detail.allowed === true).length, 0);
  assert.ok(!JSON.stringify(audits).includes(EDGE_ASK_TOKEN));
  assert.ok(!JSON.stringify(audits).includes(TEST_TOKEN));
  const view = (await getDomain(baseUrl, site.id, domain.id)).json.domain;
  assert.equal(view.activationStatus, 'pending');

  // Unconfigured PAGES_EDGE_ASK_TOKEN: fail closed for every domain/header.
  const fixtures2 = makeFixtures();
  const unconfigured = await startTestServer(t, {
    customDomainCnameTarget: EDGE_TARGET,
    customDomainEdgeIps: [EDGE_IP],
    edgeAskToken: '',
  }, {
    dnsResolver: fixtures2.dnsResolver,
    tlsProbe: fixtures2.tlsProbe,
    fetchImpl: fixtures2.fetchImpl,
  });
  const setup2 = await createSite(unconfigured.baseUrl, { name: 'unconfigured-site' });
  const created2 = await addDomain(unconfigured.baseUrl, setup2.id, 'unconfigured.example.test');
  await verifyDomain(unconfigured.baseUrl, fixtures2, setup2.id, created2);
  const ask2 = await edgeAsk(unconfigured.baseUrl, { domain: 'unconfigured.example.test', token: 'anything' });
  assert.ok(ask2.status >= 400, ask2.text);
  assert.equal(ask2.json.allowed, false);
  assert.ok(!ask2.text.includes('"allowed":true'));
});

test('SCN-EDGE-REVOKE-404-410: revoked domains return 410/404 with custom-domain marker and deleted domain must be re-verified', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl } = await startTestServer(t, EDGE_CONFIG, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const { site, domain } = await createVerifiedDomain(t, baseUrl, fixtures, 'revoke.example.test', { name: 'revoke-site' });
  pointDnsAtEdge(fixtures, 'revoke.example.test');
  makeEdgeReady(fixtures, 'revoke.example.test');
  let res = await activate(baseUrl, site.id, domain.id);
  assert.equal(res.status, 202, res.text);
  await waitForActivation(baseUrl, site.id, domain.id);

  let page = await rawRequest(baseUrl, '/', { headers: { Host: 'revoke.example.test' } });
  assert.equal(page.status, 200);
  assert.ok(page.body.includes('Self Service Site'));

  // Suspend -> deny + 410.
  await api(baseUrl, `/v1/sites/${site.id}`, { method: 'PATCH', body: { suspended: true } });
  let ask = await edgeAsk(baseUrl, { domain: 'revoke.example.test' });
  assert.equal(ask.status, 403);
  assert.equal(ask.json.reason, 'site_suspended');
  page = await rawRequest(baseUrl, '/', { headers: { Host: 'revoke.example.test' } });
  assert.equal(page.status, 410);
  assert.equal(page.headers['x-fd-pages-edge'], 'custom-domain');
  assert.ok(!page.body.includes('Self Service Site'));

  // Resume -> allow + 200.
  await api(baseUrl, `/v1/sites/${site.id}`, { method: 'PATCH', body: { suspended: false } });
  ask = await edgeAsk(baseUrl, { domain: 'revoke.example.test' });
  assert.equal(ask.status, 200);
  assert.equal(ask.json.allowed, true);
  page = await rawRequest(baseUrl, '/', { headers: { Host: 'revoke.example.test' } });
  assert.equal(page.status, 200);

  // Expire -> deny + 404.
  await api(baseUrl, `/v1/sites/${site.id}`, { method: 'PATCH', body: { expires_at: new Date(Date.now() - 1000).toISOString() } });
  ask = await edgeAsk(baseUrl, { domain: 'revoke.example.test' });
  assert.equal(ask.status, 403);
  assert.equal(ask.json.reason, 'site_expired');
  page = await rawRequest(baseUrl, '/', { headers: { Host: 'revoke.example.test' } });
  assert.equal(page.status, 404);
  assert.equal(page.headers['x-fd-pages-edge'], 'custom-domain');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.ok(!page.body.includes('Self Service Site'));

  // Delete domain -> deny + 404 (never reverts to platform homepage).
  res = await api(baseUrl, `/v1/sites/${site.id}/domains/${domain.id}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  ask = await edgeAsk(baseUrl, { domain: 'revoke.example.test' });
  assert.equal(ask.status, 403);
  assert.equal(ask.json.reason, 'domain_not_found');
  page = await rawRequest(baseUrl, '/', { headers: { Host: 'revoke.example.test' } });
  assert.equal(page.status, 404);
  assert.equal(page.headers['x-fd-pages-edge'], 'custom-domain');
  assert.equal(page.headers['cache-control'], 'no-store');

  // Re-created domain must pass TXT verification again before edge ask allows it.
  await api(baseUrl, `/v1/sites/${site.id}`, { method: 'PATCH', body: { expires_at: null } });
  const recreated = await addDomain(baseUrl, site.id, 'revoke.example.test');
  ask = await edgeAsk(baseUrl, { domain: 'revoke.example.test' });
  assert.equal(ask.status, 403);
  assert.equal(ask.json.reason, 'domain_not_verified');
  await verifyDomain(baseUrl, fixtures, site.id, recreated);
  ask = await edgeAsk(baseUrl, { domain: 'revoke.example.test' });
  assert.equal(ask.status, 200);
  assert.equal(ask.json.allowed, true);
});

test('SCN-CONTRACT-META: meta exposes v0.18 capability/limits without secrets and docs record the full contract', async (t) => {
  const fixtures = makeFixtures();
  const { baseUrl } = await startTestServer(t, {
    ...EDGE_CONFIG,
    customDomainEdgeIps: [EDGE_IP, '203.0.113.51'],
  }, {
    dnsResolver: fixtures.dnsResolver,
    tlsProbe: fixtures.tlsProbe,
    fetchImpl: fixtures.fetchImpl,
  });
  const meta = await api(baseUrl, '/v1/meta');
  assert.equal(meta.status, 200);
  assert.ok(meta.json.capabilities.includes('sites.domain_activate'));
  assert.ok(meta.json.webhookEvents.includes('site.domain.activated'));
  for (const key of ['customDomainCnameTarget', 'customDomainEdgeIps', 'domainCheckTimeoutMs']) {
    assert.ok(Object.prototype.hasOwnProperty.call(meta.json.limits, key), `limits missing ${key}`);
  }
  assert.equal(meta.json.limits.customDomainCnameTarget, EDGE_TARGET);
  assert.deepEqual(meta.json.limits.customDomainEdgeIps, [EDGE_IP, '203.0.113.51']);
  assert.equal(meta.json.limits.domainCheckTimeoutMs, 5000);
  assert.ok(!meta.text.includes(EDGE_ASK_TOKEN));
  assert.ok(!meta.text.includes(TEST_TOKEN));

  const docs = [
    await fsp.readFile(path.join(rootDir, 'docs', 'CUSTOM_DOMAINS.md'), 'utf8'),
    await fsp.readFile(path.join(rootDir, 'docs', 'STABILITY.md'), 'utf8'),
    await fsp.readFile(path.join(rootDir, 'README.md'), 'utf8'),
  ].join('\n');
  for (const needle of [
    'activationStatus',
    'activationBlockers',
    'activationUpdatedAt',
    'activated',
    'X-FD-Pages-Edge-Token',
    'PAGES_EDGE_ASK_TOKEN',
    'PAGES_CUSTOM_DOMAIN_CNAME_TARGET',
    'PAGES_CUSTOM_DOMAIN_EDGE_IPS',
    'edge/custom-domains/Caddyfile',
    'tools/host/custom-domain-edge/',
    'domain_not_verified',
    'site_not_found',
    'domain_not_found',
    '202',
    '回滚',
  ]) {
    assert.ok(docs.includes(needle), `docs missing contract detail: ${needle}`);
  }
});