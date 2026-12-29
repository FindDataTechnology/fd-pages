import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { loadConfig } from '../src/config.js';
import { createPagesClient, PagesApiError, verifyWebhookSignature } from '../sdk/fd-pages-client.js';
import { makeZip, startTestServer, TEST_TOKEN, uploadZip } from './helpers.js';

const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}` };
const jsonHeaders = { ...authHeaders, 'Content-Type': 'application/json' };

async function expectApiError(promise, status, code) {
  let err = null;
  try {
    await promise;
  } catch (e) {
    err = e;
  }
  assert.ok(err, `expected API error ${status} ${code}`);
  assert.ok(err instanceof PagesApiError, `expected PagesApiError, got ${err}`);
  assert.equal(err.status, status);
  assert.equal(err.code, code);
}

async function expectErrorResponse(res, status, code) {
  assert.equal(res.status, status);
  const body = await res.json();
  assert.equal(body.error.code, code);
  return body;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startReceiver(t) {
  const requests = [];
  let handler = (req) => ({ status: 200, body: 'ok' });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(rawBody); } catch { /* ignore */ }
      const record = {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        rawBody,
        json,
      };
      requests.push(record);
      const outcome = handler(record) || { status: 200, body: 'ok' };
      res.writeHead(outcome.status || 200, { 'Content-Type': 'text/plain' });
      res.end(outcome.body || '');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${port}/hook`,
    requests,
    setHandler(fn) { handler = fn; },
    reset() { requests.length = 0; },
  };
}

async function settleWebhookDeliveries(app, store, webhookId, expectedStatuses = ['success', 'failed']) {
  for (let i = 0; i < 200; i += 1) {
    await app.webhooks.flush();
    const rows = await store.listWebhookDeliveries(webhookId, { limit: 20 });
    if (rows.length > 0 && rows.every((row) => expectedStatuses.includes(row.status))) return rows;
    await sleep(4);
  }
  return store.listWebhookDeliveries(webhookId, { limit: 20 });
}

test('site tags: upload, patch, filter, search, batch, clone, validation and SDK', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });

  // Query tags are lower-cased, de-duplicated, trimmed and support CJK labels.
  const uploadRes = await uploadZip(baseUrl, {
    'index.html': '<html><body><h1>tagged</h1></body></html>',
  }, { name: 'tagged-site' });
  assert.equal(uploadRes.status, 201);
  const first = (await uploadRes.json()).site;
  assert.deepEqual(first.tags, []);

  const zip = makeZip({ 'index.html': '<html><body><h1>tagged second</h1></body></html>' });
  const res = await fetch(`${baseUrl}/v1/sites?name=erp%20demo&tags=${encodeURIComponent('ERP, 演示 ,erp,店铺')}`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: zip,
  });
  assert.equal(res.status, 201);
  const site = (await res.json()).site;
  assert.deepEqual(site.tags, ['erp', '演示', '店铺']);

  // PATCH accepts arrays and comma strings; clearing with [] works.
  let patched = await client.updateSite(site.id, { tags: ['ERP', 'shop_2026', 'demo-site'] });
  assert.deepEqual(patched.site.tags, ['erp', 'shop_2026', 'demo-site']);
  patched = await client.updateSite(site.id, { tags: 'alpha,beta,alpha' });
  assert.deepEqual(patched.site.tags, ['alpha', 'beta']);
  assert.equal(patched.site.id, site.id);

  // Filtering by tag, combined q search, and invalid filter values.
  let listed = await client.listSites({ tag: 'ALPHA' });
  assert.equal(listed.tag, 'alpha');
  assert.equal(listed.total, 1);
  assert.equal(listed.sites[0].id, site.id);
  assert.deepEqual(listed.sites[0].tags, ['alpha', 'beta']);
  listed = await client.listSites({ tag: 'missing' });
  assert.equal(listed.total, 0);
  listed = await client.listSites({ q: 'beta' });
  assert.equal(listed.total, 1);
  let r = await fetch(`${baseUrl}/v1/sites?tag=${encodeURIComponent('bad tag')}`, { headers: authHeaders });
  await expectErrorResponse(r, 400, 'invalid_tags');

  // Batch set_tags is all-or-nothing on invalid payload, and partial results on ids.
  const batch = await client.batchSites({ action: 'set_tags', siteIds: [first.id, site.id, 'sit_missing'], tags: ['批量', 'erp'] });
  assert.equal(batch.succeeded, 2);
  assert.equal(batch.failed, 1);
  assert.deepEqual(batch.results[0].site.tags, ['批量', 'erp']);
  assert.deepEqual(batch.results[1].site.tags, ['批量', 'erp']);
  assert.equal(batch.results[2].code, 'site_not_found');
  r = await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ action: 'set_tags', site_ids: [site.id] }),
  });
  await expectErrorResponse(r, 400, 'invalid_tags');
  r = await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ action: 'set_tags', site_ids: [site.id], tags: ['bad tag'] }),
  });
  await expectErrorResponse(r, 400, 'invalid_tags');

  // Clone copies tags; PATCH clears them; upload rejects malformed tags.
  const cloned = await client.cloneSite(site.id, { name: 'erp clone' });
  assert.deepEqual(cloned.site.tags, ['批量', 'erp']);
  patched = await client.updateSite(site.id, { tags: [] });
  assert.deepEqual(patched.site.tags, []);
  assert.equal((await client.getSite(site.id)).site.tags.length, 0);

  r = await fetch(`${baseUrl}/v1/sites?name=bad&tags=${encodeURIComponent('ok,bad tag')}`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: zip,
  });
  await expectErrorResponse(r, 400, 'invalid_tags');
  r = await fetch(`${baseUrl}/v1/sites?name=toomany&tags=${encodeURIComponent('a,b,c,d,e,f,g,h,i,j,k')}`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: zip,
  });
  await expectErrorResponse(r, 400, 'invalid_tags');
  r = await fetch(`${baseUrl}/v1/sites/${site.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ tags: ['x'.repeat(33)] }),
  });
  await expectErrorResponse(r, 400, 'invalid_tags');

  const audit = await client.listAudit({ action: 'site.update', limit: 20 });
  assert.ok(audit.events.some((e) => e.subjectId === site.id && Object.prototype.hasOwnProperty.call(e.detail, 'tags')));
});

test('audit CSV export: headers, escaping, filtering, SDK and errors', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const siteName = 'quote "demo", comma';
  const uploadRes = await uploadZip(baseUrl, {
    'index.html': '<html><body><h1>audit csv</h1></body></html>',
  }, { name: siteName });
  assert.equal(uploadRes.status, 201);
  const site = (await uploadRes.json()).site;
  await client.updateSite(site.id, { name: siteName + ' renamed' });

  const res = await fetch(`${baseUrl}/v1/audit/export?action=site.create&limit=20&format=csv`, { headers: authHeaders });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/csv; charset=utf-8/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="fd-pages-audit-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const csv = await res.text();
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines[0], 'id,at,action,subject_type,subject_id,detail');
  assert.equal(lines.length, 2);
  // Parse the CSV cell-by-cell to prove commas/quotes in the JSON detail stay
  // RFC 4180 compliant and round-trip back to the original audit detail.
  const parseCsvLine = (line) => {
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i += 1; } else { quoted = false; }
        } else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const cells = parseCsvLine(lines[1]);
  assert.equal(cells.length, 6);
  assert.equal(cells[2], 'site.create');
  assert.equal(cells[3], 'site');
  assert.equal(cells[4], site.id);
  assert.equal(JSON.parse(cells[5]).name, siteName);

  const sdkCsv = await client.exportAuditCsv({ action: 'site.update', limit: 10 });
  assert.ok(sdkCsv.startsWith('id,at,action,subject_type,subject_id,detail\n'));
  assert.ok(sdkCsv.includes('site.update'));
  assert.ok(sdkCsv.includes(site.id));

  const json = await client.listAudit({ action: 'site.create', limit: 5 });
  assert.equal(json.events.length, 1);
  assert.equal(json.events[0].subjectId, site.id);

  const r = await fetch(`${baseUrl}/v1/audit/export?format=json`, { headers: authHeaders });
  await expectErrorResponse(r, 400, 'invalid_format');
  const unauth = await fetch(`${baseUrl}/v1/audit/export`);
  assert.equal(unauth.status, 401);
});

test('webhook CRUD, event lifecycle, HMAC signature, test delivery and secret rotation', async (t) => {
  const { baseUrl, store, app } = await startTestServer(t);
  const receiver = await startReceiver(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });

  // Validation errors.
  await expectApiError(client.createWebhook({ url: 'ftp://example.com/hook' }), 400, 'invalid_url');
  await expectApiError(client.createWebhook({ url: 'not-a-url' }), 400, 'invalid_url');
  await expectApiError(client.createWebhook({ url: receiver.url, events: [] }), 400, 'invalid_events');
  await expectApiError(client.createWebhook({ url: receiver.url, events: ['site.unknown'] }), 400, 'invalid_events');
  await expectApiError(client.createWebhook({ url: receiver.url, secret: 'short' }), 400, 'invalid_secret');

  const secret = 'whsec_super_secret_for_tests';
  const created = await client.createWebhook({ url: receiver.url, description: 'main hook', events: ['*'], secret });
  assert.equal(created.webhook.url, receiver.url);
  assert.equal(created.webhook.description, 'main hook');
  assert.deepEqual(created.webhook.events, ['*']);
  assert.equal(created.webhook.enabled, true);
  assert.equal(created.webhook.secret, secret);
  assert.equal(created.webhook.secretHint, secret.slice(-4));
  const webhookId = created.webhook.id;

  const listed = await client.listWebhooks();
  assert.equal(listed.total, 1);
  assert.equal(listed.webhooks[0].secret, undefined);
  const got = await client.getWebhook(webhookId);
  assert.equal(got.webhook.secret, undefined);
  assert.equal(got.deliveries.length, 0);

  // Site create emits site.created.
  await uploadZip(baseUrl, { 'index.html': '<html><body><h1>webhook site</h1></body></html>' }, { name: 'hook-site' });
  await app.webhooks.flush();
  await sleep(20);
  await app.webhooks.flush();
  assert.equal(receiver.requests.length, 1);
  const firstReq = receiver.requests[0];
  assert.equal(firstReq.method, 'POST');
  assert.equal(firstReq.headers['content-type'], 'application/json');
  assert.equal(firstReq.headers['x-fd-pages-event'], 'site.created');
  assert.equal(firstReq.headers['x-fd-pages-attempt'], '1');
  assert.ok(firstReq.headers['x-fd-pages-delivery'].startsWith('whd_'));
  assert.match(firstReq.headers['x-fd-pages-timestamp'], /^\d{10}$/);
  assert.equal(
    verifyWebhookSignature(secret, firstReq.headers['x-fd-pages-timestamp'], firstReq.rawBody, firstReq.headers['x-fd-pages-signature']),
    true,
  );
  assert.equal(
    verifyWebhookSignature('wrong-secret', firstReq.headers['x-fd-pages-timestamp'], firstReq.rawBody, firstReq.headers['x-fd-pages-signature']),
    false,
  );
  assert.equal(firstReq.json.event, 'site.created');
  assert.equal(firstReq.json.data.site.name, 'hook-site');
  assert.ok(firstReq.json.id.startsWith('evt_'));
  assert.ok(firstReq.json.id.startsWith('evt_'));

  let deliveries = (await client.listWebhookDeliveries(webhookId, { limit: 10 })).deliveries;
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].event, 'site.created');
  assert.equal(deliveries[0].status, 'success');
  assert.equal(deliveries[0].attempts, 1);
  assert.equal(deliveries[0].lastStatusCode, 200);
  assert.deepEqual(deliveries[0].payload, firstReq.json);

  // Full lifecycle: version create/activate, share create/revoke, report create/takedown, site delete, test event.
  const siteId = firstReq.json.data.site.id;
  const zip = makeZip({ 'index.html': '<html><body><h1>hook site v2</h1></body></html>' });
  await client.uploadVersion(siteId, zip, { note: 'v2' });
  await client.activateVersion(siteId, 1);
  const share = (await client.createShare(siteId, { ttlHours: 24, label: 'hook share' })).share;
  await client.revokeShare(siteId, share.id);
  const share2 = (await client.createShare(siteId, { ttlHours: 24, label: 'hook share 2' })).share;
  const reportRes = await fetch(`${baseUrl}/v1/reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: share2.token, reason: 'spam', detail: 'test report' }),
  });
  assert.equal(reportRes.status, 201);
  const reportBody = await reportRes.json();
  await client.updateReport(reportBody.report.id, 'reviewed');
  await client.takedownReport(reportBody.report.id, { scope: 'site' });
  await client.testWebhook(webhookId);
  await app.webhooks.flush();
  await sleep(20);
  await app.webhooks.flush();

  deliveries = (await client.listWebhookDeliveries(webhookId, { limit: 50 })).deliveries;
  const events = deliveries.map((d) => d.event);
  for (const expected of [
    'site.created',
    'site.version.created',
    'site.version.activated',
    'share.created',
    'share.revoked',
    'report.created',
    'report.takedown',
    'site.deleted',
    'webhook.test',
  ]) {
    assert.ok(events.includes(expected), `missing webhook event ${expected}; got ${events.join(',')}`);
  }
  assert.ok(deliveries.every((d) => d.status === 'success' && d.attempts === 1));
  assert.ok(receiver.requests.length >= 10);
  for (const req of receiver.requests) {
    assert.equal(
      verifyWebhookSignature(secret, req.headers['x-fd-pages-timestamp'], req.rawBody, req.headers['x-fd-pages-signature']),
      true,
    );
  }
  const testReq = receiver.requests.find((req) => req.headers['x-fd-pages-event'] === 'webhook.test');
  assert.ok(testReq);
  assert.equal(testReq.json.data.webhookId, webhookId);

  // Update: filter only share.revoked; disabled toggle; PATCH validation.
  const updated = await client.updateWebhook(webhookId, { events: ['share.revoked'], description: 'only revocations' });
  assert.deepEqual(updated.webhook.events, ['share.revoked']);
  assert.equal(updated.webhook.description, 'only revocations');
  await expectApiError(client.updateWebhook(webhookId, { events: ['nope'] }), 400, 'invalid_events');
  await expectApiError(client.updateWebhook(webhookId, {}), 400, 'empty_update');
  const disabled = await client.updateWebhook(webhookId, { enabled: false });
  assert.equal(disabled.webhook.enabled, false);
  await expectApiError(client.testWebhook(webhookId), 409, 'webhook_disabled');
  const beforeCount = receiver.requests.length;
  await uploadZip(baseUrl, { 'index.html': '<html><body>disabled should skip</body></html>' }, { name: 'skipped' });
  await app.webhooks.flush();
  await sleep(20);
  await app.webhooks.flush();
  assert.equal(receiver.requests.length, beforeCount);

  // Rotate secret, re-enable, verify old secret fails and new secret succeeds.
  const rotated = await client.rotateWebhookSecret(webhookId);
  assert.ok(rotated.webhook.secret.startsWith('whsec_'));
  assert.notEqual(rotated.webhook.secret, secret);
  assert.equal(listed.webhooks[0].secretHint, secret.slice(-4));
  const newSecret = rotated.webhook.secret;
  await client.updateWebhook(webhookId, { enabled: true, events: ['*'] });
  await client.testWebhook(webhookId);
  await app.webhooks.flush();
  await sleep(20);
  await app.webhooks.flush();
  const lastReq = receiver.requests[receiver.requests.length - 1];
  assert.equal(lastReq.headers['x-fd-pages-event'], 'webhook.test');
  assert.equal(verifyWebhookSignature(secret, lastReq.headers['x-fd-pages-timestamp'], lastReq.rawBody, lastReq.headers['x-fd-pages-signature']), false);
  assert.equal(verifyWebhookSignature(newSecret, lastReq.headers['x-fd-pages-timestamp'], lastReq.rawBody, lastReq.headers['x-fd-pages-signature']), true);

  // Audit trail covers webhook management.
  const audit = await client.listAudit({ limit: 200 });
  const webhookActions = new Set(audit.events.filter((e) => e.subjectId === webhookId).map((e) => e.action));
  for (const action of ['webhook.create', 'webhook.test', 'webhook.update', 'webhook.rotate_secret']) {
    assert.ok(webhookActions.has(action), `missing audit action ${action}`);
  }

  // Delete cascades deliveries and subsequent access is 404.
  const deleted = await client.deleteWebhook(webhookId);
  assert.equal(deleted.ok, true);
  await expectApiError(client.getWebhook(webhookId), 404, 'webhook_not_found');
  await expectApiError(client.listWebhookDeliveries(webhookId), 404, 'webhook_not_found');
  await expectApiError(client.deleteWebhook(webhookId), 404, 'webhook_not_found');
  assert.equal(await store.getWebhook(webhookId), null);
  assert.equal(store.webhookDeliveries.size, 0);
});

test('webhook retries, manual retry, disabled pending delivery and GC cleanup', async (t) => {
  const { baseUrl, store, app } = await startTestServer(t, {
    webhookRetryBaseMs: 1,
    webhookMaxAttempts: 3,
    maxWebhooks: 2,
    webhookDeliveryRetentionDays: 30,
    webhookIntervalMs: 0,
  });
  const receiver = await startReceiver(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });

  // Flaky receiver fails twice, then succeeds on the third attempt.
  let flakyCalls = 0;
  receiver.setHandler(() => {
    flakyCalls += 1;
    return flakyCalls <= 2 ? { status: 503, body: 'temporarily unavailable' } : { status: 204, body: '' };
  });
  const flaky = (await client.createWebhook({
    url: receiver.url,
    events: ['site.created'],
    secret: 'whsec_flaky_secret_123',
  })).webhook;
  await uploadZip(baseUrl, { 'index.html': '<html><body>flaky</body></html>' }, { name: 'flaky-site' });
  const settled = await settleWebhookDeliveries(app, store, flaky.id, ['success', 'failed']);
  assert.equal(settled.length, 1);
  assert.equal(settled[0].status, 'success');
  assert.equal(settled[0].attempts, 3);
  assert.equal(settled[0].lastStatusCode, 204);
  assert.equal(settled[0].lastError, '');
  assert.ok(settled[0].deliveredAt);
  assert.equal(flakyCalls, 3);
  const attemptsSeen = receiver.requests.map((r) => r.headers['x-fd-pages-attempt']);
  assert.deepEqual(attemptsSeen, ['1', '2', '3']);
  for (const req of receiver.requests) {
    assert.equal(
      verifyWebhookSignature('whsec_flaky_secret_123', req.headers['x-fd-pages-timestamp'], req.rawBody, req.headers['x-fd-pages-signature']),
      true,
    );
  }
  // Retrying an already-successful delivery is rejected.
  await expectApiError(client.retryWebhookDelivery(flaky.id, settled[0].id), 409, 'delivery_already_succeeded');

  // Permanent failure exhausts max attempts, then manual retry recovers after receiver recovers.
  let failCalls = 0;
  receiver.setHandler(() => {
    failCalls += 1;
    return failCalls <= 3 ? { status: 500, body: 'boom' } : { status: 200, body: 'recovered' };
  });
  const failing = (await client.createWebhook({
    url: receiver.url,
    events: ['share.created'],
    secret: 'whsec_fail_secret_123',
  })).webhook;
  // Seeding a delivery directly keeps this focused on retry/exhaustion semantics
  // without relying on a throwaway site/slug collision.
  const seedDelivery = async (webhookId, event) => {
    await store.createWebhookDelivery({
      id: `whd_seed_${Math.random().toString(16).slice(2)}`,
      webhookId,
      event,
      payload: { id: 'evt_seed', event, createdAt: new Date().toISOString(), data: {} },
      status: 'pending',
      attempts: 0,
      nextAttemptAt: new Date(),
    });
  };
  await seedDelivery(failing.id, 'share.created');
  // Wait for the first failure to land (attempts > 0) before counting; the
  // receiver is configured to fail the first three calls.
  // Force handler to fail until the delivery is marked failed.
  receiver.setHandler(() => ({ status: 500, body: 'boom' }));
  app.webhooks.kick();
  let failedRows = [];
  for (let i = 0; i < 120; i += 1) {
    await app.webhooks.flush();
    failedRows = await store.listWebhookDeliveries(failing.id, { limit: 10 });
    if (failedRows.length && failedRows[0].status === 'failed') break;
    await sleep(4);
  }
  assert.equal(failedRows.length, 1);
  assert.equal(failedRows[0].status, 'failed');
  assert.equal(failedRows[0].attempts, 3);
  assert.equal(failedRows[0].lastStatusCode, 500);
  assert.ok(failedRows[0].lastError.includes('500'));
  const failedId = failedRows[0].id;

  receiver.setHandler(() => ({ status: 200, body: 'recovered' }));
  const retried = await client.retryWebhookDelivery(failing.id, failedId);
  assert.equal(retried.delivery.status, 'pending');
  assert.equal(retried.delivery.attempts, 0);
  const recovered = await settleWebhookDeliveries(app, store, failing.id, ['success', 'failed']);
  assert.equal(recovered[0].status, 'success');
  assert.equal(recovered[0].attempts, 1);
  const retryAudit = await client.listAudit({ action: 'webhook.delivery.retry', limit: 10 });
  assert.equal(retryAudit.events.length, 1);
  assert.equal(retryAudit.events[0].detail.deliveryId, failedId);

  // Disabled webhook with an already queued pending delivery becomes failed with clear error.
  await client.updateWebhook(failing.id, { enabled: false });
  const disabledDelivery = await store.createWebhookDelivery({
    id: 'whd_disabled_seed',
    webhookId: failing.id,
    event: 'share.created',
    payload: { id: 'evt_disabled', event: 'share.created', createdAt: new Date().toISOString(), data: {} },
    status: 'pending',
    attempts: 0,
    nextAttemptAt: new Date(),
  });
  await app.webhooks.flush();
  const disabledRow = await store.getWebhookDelivery(disabledDelivery.id);
  assert.equal(disabledRow.status, 'failed');
  assert.equal(disabledRow.lastError, 'webhook is disabled');
  assert.equal(disabledRow.attempts, 0);

  // Quota enforcement (maxWebhooks=2, two exist).
  await expectApiError(client.createWebhook({ url: receiver.url }), 429, 'quota_exceeded');

  // GC removes old non-pending deliveries, keeps pending ones, and audits gc.webhooks.
  const oldSuccess = await store.createWebhookDelivery({
    id: 'whd_old_success',
    webhookId: flaky.id,
    event: 'site.created',
    payload: {},
    status: 'success',
    attempts: 1,
    nextAttemptAt: null,
    createdAt: new Date(Date.now() - 40 * 86400000),
    deliveredAt: new Date(Date.now() - 40 * 86400000),
  });
  const oldPending = await store.createWebhookDelivery({
    id: 'whd_old_pending',
    webhookId: flaky.id,
    event: 'site.created',
    payload: {},
    status: 'pending',
    attempts: 0,
    nextAttemptAt: new Date(Date.now() + 86400000),
    createdAt: new Date(Date.now() - 40 * 86400000),
  });
  const gc = await client.runGc();
  assert.ok(gc.result.webhookDeliveriesDeleted >= 1);
  assert.equal(await store.getWebhookDelivery(oldSuccess.id), null);
  assert.ok(await store.getWebhookDelivery(oldPending.id));
  const gcAudit = await client.listAudit({ action: 'gc.webhooks', limit: 10 });
  assert.equal(gcAudit.events.length, 1);
  assert.ok(gcAudit.events[0].detail.deleted >= 1);
  assert.ok(gcAudit.events[0].detail.cutoff);
});

test('admin console page, meta capabilities, stats and config env', async (t) => {
  const { baseUrl } = await startTestServer(t, {
    maxWebhooks: 7,
    webhookTimeoutMs: 1234,
    webhookMaxAttempts: 4,
    webhookRetryBaseMs: 2345,
    webhookIntervalMs: 5678,
    webhookDeliveryRetentionDays: 12,
  });
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const meta = await client.meta();
  assert.equal(meta.version, '0.16.0');
  for (const cap of ['sites.tags', 'webhooks.events', 'webhooks.deliveries', 'audit.export', 'api_tokens', 'quotas.owner', 'sites.export_csv', 'admin_console']) {
    assert.ok(meta.capabilities.includes(cap), `missing capability ${cap}`);
  }
  assert.equal(meta.capabilities.length, 64);
  assert.equal(meta.limits.maxTags, 10);
  assert.equal(meta.limits.maxWebhooks, 7);
  assert.equal(meta.limits.maxWebhookEvents, 20);
  assert.equal(meta.limits.webhookMaxAttempts, 4);
  assert.equal(meta.limits.webhookTimeoutMs, 1234);
  assert.equal(meta.limits.webhookDeliveryRetentionDays, 12);
  assert.equal(meta.limits.maxApiTokens, 50);
  assert.equal(meta.limits.apiTokenMaxTtlHours, 8760);
  assert.equal(meta.limits.maxSuspendReasonLength, 300);
  assert.ok(meta.webhookEvents.includes('site.created'));
  assert.ok(meta.webhookEvents.includes('webhook.test'));
  assert.ok(meta.webhookEvents.includes('site.suspended'));
  assert.ok(meta.webhookEvents.includes('site.resumed'));

  const stats = await client.stats();
  assert.equal(stats.gc.analyticsRetentionDays, 90);
  assert.equal(stats.gc.webhookDeliveryRetentionDays, 12);

  const cfg = loadConfig({
    DATABASE_URL: 'postgres://unused',
    PAGES_API_TOKEN: 't',
    PAGES_MAX_WEBHOOKS: '9',
    PAGES_WEBHOOK_TIMEOUT_MS: '1500',
    PAGES_WEBHOOK_MAX_ATTEMPTS: '6',
    PAGES_WEBHOOK_RETRY_BASE_MS: '700',
    PAGES_WEBHOOK_INTERVAL_MS: '0',
    PAGES_WEBHOOK_DELIVERY_RETENTION_DAYS: '0',
    PAGES_MAX_API_TOKENS: '11',
    PAGES_API_TOKEN_MAX_TTL_HOURS: '240',
  });
  assert.equal(cfg.version, '0.16.0');
  assert.equal(cfg.maxWebhooks, 9);
  assert.equal(cfg.webhookTimeoutMs, 1500);
  assert.equal(cfg.webhookMaxAttempts, 6);
  assert.equal(cfg.webhookRetryBaseMs, 700);
  assert.equal(cfg.webhookIntervalMs, 0);
  assert.equal(cfg.webhookDeliveryRetentionDays, 0);
  assert.equal(cfg.maxApiTokens, 11);
  assert.equal(cfg.apiTokenMaxTtlHours, 240);
  const defaults = loadConfig({ DATABASE_URL: 'postgres://unused', PAGES_API_TOKEN: 't' });
  assert.equal(defaults.maxWebhooks, 20);
  assert.equal(defaults.webhookTimeoutMs, 5000);
  assert.equal(defaults.webhookMaxAttempts, 5);
  assert.equal(defaults.webhookRetryBaseMs, 2000);
  assert.equal(defaults.webhookIntervalMs, 15000);
  assert.equal(defaults.webhookDeliveryRetentionDays, 30);
  assert.equal(defaults.maxApiTokens, 50);
  assert.equal(defaults.apiTokenMaxTtlHours, 8760);

  // Admin HTML is public shell with no business data or token embedded.
  const res = await fetch(`${baseUrl}/admin`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/html; charset=utf-8/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
  const html = await res.text();
  assert.ok(html.includes('fd-pages 管理控制台'));
  assert.ok(html.includes('id="login-view"'));
  assert.ok(html.includes('id="tokens-list"'));
  assert.ok(html.includes('id="quotas-list"'));
  assert.ok(html.includes('id="webhooks-list"'));
  assert.ok(html.includes('id="audit-content"'));
  assert.ok(html.includes('sessionStorage'));
  assert.ok(html.includes('X-FD-Pages-Signature'));
  assert.ok(html.includes('v0.16.0'));
  assert.equal(html.includes(TEST_TOKEN), false);
  // Inline script contains an HTML escape helper for all dynamic fields.
  assert.ok(html.includes('function esc(v)'));
  const slashRes = await fetch(`${baseUrl}/admin/`);
  assert.equal(slashRes.status, 200);
  assert.ok((await slashRes.text()).includes('fd-pages 管理控制台'));
  // Data APIs remain protected.
  const apiRes = await fetch(`${baseUrl}/v1/webhooks`);
  assert.equal(apiRes.status, 401);
});