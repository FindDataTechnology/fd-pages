import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
import { startTestServer, TEST_TOKEN } from './helpers.js';

const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}` };
const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const binPath = path.resolve(here, '..', 'bin', 'fd-pages.js');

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

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor timed out');
}

test('share package download: allow_download, gates, pinned version, HEAD, count, CSV and metrics', async (t) => {
  const { baseUrl, store } = await startTestServer(t, { trustProxy: true });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const meta = await root.meta();
  assert.equal(meta.version, '0.17.0');
  assert.equal(meta.capabilities.length, 68);
  assert.ok(meta.capabilities.includes('shares.download'));
  assert.ok(meta.capabilities.includes('shares.clone'));

  const site = await root.uploadHtmlSite('<html><body><h1>download v1 page</h1></body></html>', { name: 'dl-site' });
  const siteId = site.site.id;
  await root.uploadHtmlVersion(siteId, '<html><body><h1>download v2 page</h1></body></html>');

  // Invalid allow_download values are rejected.
  let res = await fetch(`${baseUrl}/v1/sites/${siteId}/shares`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ allow_download: 'maybe' }),
  });
  await expectErrorResponse(res, 400, 'invalid_allow_download');

  const share = await root.createShare(siteId, { label: 'downloadable', slug: 'dl-demo', allowDownload: true });
  assert.equal(share.share.allowDownload, true);
  assert.equal(share.share.downloadCount, 0);
  assert.equal(share.share.downloadUrl, `${share.share.url}download`);
  assert.ok(share.share.downloadUrl.endsWith('/p/dl-demo/download'));

  // Public download returns a stored ZIP of the current version; view count is untouched.
  res = await fetch(`${baseUrl}/p/dl-demo/download`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(res.headers.get('content-disposition').includes('filename="dl-site-v2.zip"'));
  assert.ok(res.headers.get('x-robots-tag').includes('noindex'));
  const zipBuf = Buffer.from(await res.arrayBuffer());
  assert.ok(zipBuf.includes(Buffer.from('download v2 page')));
  assert.ok(!zipBuf.includes(Buffer.from('download v1 page')));
  let shares = await root.listShares({ siteId });
  assert.equal(shares.shares[0].downloadCount, 1);
  assert.equal(shares.shares[0].viewCount, 0);

  // HEAD returns headers without body and does not increment download_count.
  res = await fetch(`${baseUrl}/p/dl-demo/download`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.ok(Number(res.headers.get('content-length')) > 0);
  assert.equal((await res.arrayBuffer()).byteLength, 0);
  shares = await root.listShares({ siteId });
  assert.equal(shares.shares[0].downloadCount, 1);

  // Downloading does not consume page views; page views stay independent.
  res = await fetch(`${baseUrl}/p/dl-demo/`);
  assert.equal(res.status, 200);
  await res.text();
  assert.equal((await store.getShareById(share.share.id)).viewCount, 1);
  assert.equal((await store.getShareById(share.share.id)).downloadCount, 1);

  // PATCH allow_download accepts booleans/strings, clears downloadUrl when disabled.
  res = await fetch(`${baseUrl}/v1/sites/${siteId}/shares/${share.share.id}`, {
    method: 'PATCH',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ allow_download: 'off' }),
  });
  assert.equal(res.status, 200);
  let patched = await res.json();
  assert.equal(patched.share.allowDownload, false);
  assert.equal(patched.share.downloadUrl, undefined);
  res = await fetch(`${baseUrl}/p/dl-demo/download`);
  await expectErrorResponse(res, 403, 'download_disabled');
  res = await fetch(`${baseUrl}/v1/sites/${siteId}/shares/${share.share.id}`, {
    method: 'PATCH',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ allow_download: 'on' }),
  });
  assert.equal(res.status, 200);
  patched = await res.json();
  assert.equal(patched.share.allowDownload, true);
  assert.equal(patched.share.downloadCount, 1);

  // Pinned version downloads the pinned package, not the current version.
  const pinned = await root.createShare(siteId, { label: 'pinned-dl', pinnedVersion: 1, allowDownload: true });
  res = await fetch(`${baseUrl}/p/${pinned.share.token}/download`);
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('content-disposition').includes('filename="dl-site-v1.zip"'));
  const pinnedBuf = Buffer.from(await res.arrayBuffer());
  assert.ok(pinnedBuf.includes(Buffer.from('download v1 page')));
  assert.ok(!pinnedBuf.includes(Buffer.from('download v2 page')));

  // Access-code share: locked download shows unlock page preserving next=download.
  const locked = await root.createShare(siteId, {
    label: 'locked-dl',
    accessCode: 'open-sesame',
    allowDownload: true,
    bannerText: 'Banner & <tag>',
  });
  const token = locked.share.token;
  res = await fetch(`${baseUrl}/p/${token}/download`);
  assert.equal(res.status, 401);
  let unlockHtml = await res.text();
  assert.ok(unlockHtml.includes('<input type="hidden" name="next" value="download">'));
  assert.ok(unlockHtml.includes('Banner &amp; &lt;tag&gt;'));

  // Wrong code keeps next=download in the rendered form.
  res = await fetch(`${baseUrl}/p/${token}/unlock`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'code=wrong-code&next=download',
  });
  assert.equal(res.status, 401);
  assert.ok((await res.text()).includes('name="next" value="download"'));

  // Form unlock redirects straight to the download URL.
  res = await fetch(`${baseUrl}/p/${token}/unlock`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'code=open-sesame&next=download',
  });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `/p/${token}/download`);
  let cookie = res.headers.get('set-cookie').split(';')[0];
  res = await fetch(`${baseUrl}/p/${token}/download`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  assert.ok(Buffer.from(await res.arrayBuffer()).includes(Buffer.from('download v2 page')));
  assert.equal((await store.getShareById(locked.share.id)).downloadCount, 1);

  // JSON unlock with next=download also yields a usable cookie.
  const locked2 = await root.createShare(siteId, { accessCode: 'second-code', allowDownload: true });
  res = await fetch(`${baseUrl}/p/${locked2.share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'second-code', next: 'download' }),
  });
  assert.equal(res.status, 200);
  cookie = res.headers.get('set-cookie').split(';')[0];
  res = await fetch(`${baseUrl}/p/${locked2.share.token}/download`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);

  // CIDR allowlist applies before downloading.
  const guarded = await root.createShare(siteId, { allowedCidrs: ['203.0.113.42'], allowDownload: true });
  res = await fetch(`${baseUrl}/p/${guarded.share.token}/download`);
  assert.equal(res.status, 403);
  res = await fetch(`${baseUrl}/p/${guarded.share.token}/download`, { headers: { 'X-Forwarded-For': '203.0.113.42' } });
  assert.equal(res.status, 200);

  // Scheduled shares are 404 before starts_at; suspended sites are 410.
  const scheduled = await root.createShare(siteId, {
    startsAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    allowDownload: true,
  });
  assert.equal((await fetch(`${baseUrl}/p/${scheduled.share.token}/download`)).status, 404);
  await root.updateSite(siteId, { suspended: true, suspendReason: 'test' });
  res = await fetch(`${baseUrl}/p/dl-demo/download`);
  assert.equal(res.status, 410);
  await root.updateSite(siteId, { suspended: false });
  res = await fetch(`${baseUrl}/p/dl-demo/download`);
  assert.equal(res.status, 200);

  // CSV has allow_download/download_count columns; stats and metrics expose totals.
  const csvRes = await fetch(`${baseUrl}/v1/shares/export.csv?site_id=${siteId}`, { headers: authHeaders });
  assert.equal(csvRes.status, 200);
  const csvLines = (await csvRes.text()).trimEnd().split('\n');
  assert.equal(csvLines[0], 'id,site_id,site_name,owner,project_id,task_id,source,slug,label,title,status,url,created_at,expires_at,revoked_at,view_count,max_views,has_access_code,allowed_cidrs,pinned_version,starts_at,banner_text,allow_download,download_count,max_downloads,remaining_downloads');
  assert.equal(csvLines[0].split(',').length, 26);
  const dlRow = csvLines.find((line) => line.startsWith(`${share.share.id},`));
  assert.ok(dlRow.endsWith(',true,2,,'), `unexpected csv row: ${dlRow}`);
  const statsRes = await fetch(`${baseUrl}/v1/stats`, { headers: authHeaders });
  const stats = await statsRes.json();
  assert.equal(stats.shares.downloads, 6);
  const metricsText = await (await fetch(`${baseUrl}/metrics`)).text();
  assert.ok(metricsText.includes('fd_pages_share_downloads_total 6'));

  // Admin console includes the new controls/labels.
  const adminHtml = await (await fetch(`${baseUrl}/admin`)).text();
  for (const text of ['0.17.0', 'share-download', 'share-clone', '复制下载链接', '复制分享', '可下载']) {
    assert.ok(adminHtml.includes(text), `admin missing ${text}`);
  }
});

test('share clone: copies policy, overrides, validation, audit and webhook', async (t) => {
  const received = [];
  const webhook = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => webhook.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => webhook.close(resolve)));
  const webhookUrl = `http://127.0.0.1:${webhook.address().port}/hook`;

  const { baseUrl } = await startTestServer(t, { webhookIntervalMs: 20 });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  await root.createWebhook({ url: webhookUrl, description: 'clone-events', events: ['share.created'] });

  const site = await root.uploadHtmlSite('<html><body><h1>clone v1</h1></body></html>', { name: 'clone-site' });
  const siteId = site.site.id;
  await root.uploadHtmlVersion(siteId, '<html><body><h1>clone v2</h1></body></html>');

  const source = await root.createShare(siteId, {
    ttlHours: 2,
    label: 'Source A',
    title: 'Source title',
    description: 'Source desc',
    accessCode: 'clone-code',
    maxViews: 9,
    slug: 'source-slug',
    allowedCidrs: ['203.0.113.0/24'],
    pinnedVersion: 1,
    bannerText: 'Clone <banner>',
    allowDownload: true,
  });
  assert.ok(source.share.url.endsWith('/p/source-slug/'));
  assert.equal(source.share.downloadUrl, `${source.share.url}download`);

  const cloned = await root.cloneShare(siteId, source.share.id);
  const c = cloned.share;
  assert.notEqual(c.id, source.share.id);
  assert.notEqual(c.token, source.share.token);
  assert.equal(c.slug, null);
  assert.equal(c.label, 'Source A 副本');
  assert.equal(c.title, 'Source title');
  assert.equal(c.description, 'Source desc');
  assert.equal(c.hasAccessCode, true);
  assert.equal(c.maxViews, 9);
  assert.equal(c.allowedCidrs.length, 1);
  assert.equal(c.pinnedVersion, 1);
  assert.equal(c.bannerText, 'Clone <banner>');
  assert.equal(c.allowDownload, true);
  assert.equal(c.downloadCount, 0);
  assert.equal(c.viewCount, 0);
  assert.equal(c.status, 'active');
  assert.ok(c.url.includes(`/p/${c.token}/`));
  assert.equal(c.downloadUrl, `${c.url}download`);
  const sourceExpMs = new Date(source.share.expiresAt).getTime();
  const cloneExpMs = new Date(c.expiresAt).getTime();
  assert.ok(Math.abs(cloneExpMs - sourceExpMs) < 5000, 'default clone keeps remaining lifetime');
  assert.ok(new Date(c.createdAt).getTime() >= new Date(source.share.createdAt).getTime() - 1000);

  // Public clone serves the pinned v1 content + banner, and its download works with unlock cookie.
  let res = await fetch(`${baseUrl}/p/${c.token}/`, { headers: { 'X-Forwarded-For': '203.0.113.10' } });
  assert.equal(res.status, 401);
  res = await fetch(`${baseUrl}/p/${c.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
    body: JSON.stringify({ code: 'clone-code' }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  res = await fetch(`${baseUrl}/p/${c.token}/`, { headers: { Cookie: cookie, 'X-Forwarded-For': '203.0.113.10' } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('clone v1'));
  assert.ok(html.includes('Clone &lt;banner&gt;'));
  res = await fetch(`${baseUrl}/p/${c.token}/download`, { headers: { Cookie: cookie, 'X-Forwarded-For': '203.0.113.10' } });
  assert.equal(res.status, 200);
  assert.ok(Buffer.from(await res.arrayBuffer()).includes(Buffer.from('clone v1')));
  assert.equal((await root.listShares({ siteId })).shares.find((s) => s.id === c.id).downloadCount, 1);
  assert.equal((await root.listShares({ siteId })).shares.find((s) => s.id === source.share.id).downloadCount, 0);

  // Overrides: label/slug/ttl and preallocated slug conflict.
  const override = await root.cloneShare(siteId, source.share.id, { label: 'Custom clone', slug: 'clone-override', ttlHours: 1 });
  assert.equal(override.share.label, 'Custom clone');
  assert.equal(override.share.slug, 'clone-override');
  assert.ok(override.share.url.endsWith('/p/clone-override/'));
  const overrideExp = new Date(override.share.expiresAt).getTime();
  assert.ok(overrideExp > Date.now() + 3500 * 1000 && overrideExp <= Date.now() + 3600 * 1000 + 5000);
  await expectApiError(root.cloneShare(siteId, source.share.id, { slug: 'clone-override' }), 409, 'slug_taken');
  await expectApiError(root.cloneShare(siteId, source.share.id, { slug: 'source-slug' }), 409, 'slug_taken');
  await expectApiError(root.cloneShare(siteId, source.share.id, { slug: 'BAD SLUG' }), 400, 'invalid_slug');
  const badLabel = await fetch(`${baseUrl}/v1/sites/${siteId}/shares/${source.share.id}/clone`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 123 }),
  });
  await expectErrorResponse(badLabel, 400, 'invalid_label');

  // Empty-source label has no suffix; default TTL fallback when source never expires.
  const noTtl = await root.createShare(siteId, { ttlHours: 1, label: '' });
  const noTtlClone = await root.cloneShare(siteId, noTtl.share.id);
  assert.equal(noTtlClone.share.label, '');
  const noExpirySource = await root.createShare(siteId, {
    ttlHours: 4,
    label: 'future-start',
    startsAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
  });
  // Clone a scheduled share: starts_at copied and status stays scheduled.
  const schedClone = await root.cloneShare(siteId, noExpirySource.share.id);
  assert.equal(schedClone.share.status, 'scheduled');
  assert.equal(schedClone.share.startsAt, noExpirySource.share.startsAt);
  assert.ok(new Date(schedClone.share.expiresAt).getTime() > new Date(schedClone.share.startsAt).getTime());
  // Overriding ttl smaller than the copied future starts_at is rejected.
  await expectApiError(root.cloneShare(siteId, noExpirySource.share.id, { ttlHours: 1 }), 400, 'starts_at_after_expiry');

  // Revoked source cannot be cloned; missing resources return 404.
  await root.revokeShare(siteId, noTtl.share.id);
  await expectApiError(root.cloneShare(siteId, noTtl.share.id), 409, 'share_revoked');
  await expectApiError(root.cloneShare('sit_missing', source.share.id), 404, 'site_not_found');
  await expectApiError(root.cloneShare(siteId, 'sh_missing'), 404, 'share_not_found');

  // Audit entries for clones carry sourceShareId.
  const auditRes = await fetch(`${baseUrl}/v1/audit?action=share.clone&limit=20`, { headers: authHeaders });
  assert.equal(auditRes.status, 200);
  const audit = await auditRes.json();
  assert.equal(audit.total, 4);
  assert.ok(audit.events.some((e) => e.subjectId === c.id && e.detail.sourceShareId === source.share.id && e.detail.allowDownload === true));

  // share.created webhook payloads include clonedFrom and the new share policy.
  await waitFor(() => received.some((m) => m.event === 'share.created' && m.data?.share?.id === c.id && m.data?.clonedFrom === source.share.id));
  const cloneEvent = received.find((m) => m.event === 'share.created' && m.data?.share?.id === c.id);
  assert.equal(cloneEvent.data.share.allowDownload, true);
  assert.equal(cloneEvent.data.share.bannerText, 'Clone <banner>');
  assert.equal(cloneEvent.data.share.pinnedVersion, 1);
});

test('batch set_access supports banner_text and allow_download with validation and escapes', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const site = await root.uploadHtmlSite('<html><body><h1>batch policy v1</h1></body></html>', { name: 'batch-policy' });
  const siteId = site.site.id;
  const shareA = await root.createShare(siteId, { label: 'A' });
  const shareB = await root.createShare(siteId, { label: 'B' });
  const shareC = await root.createShare(siteId, { label: 'C' });
  await root.revokeShare(siteId, shareC.share.id);

  // Validation happens before any share is touched.
  await expectApiError(root.batchShares({ action: 'set_access', shareIds: [shareA.share.id] }), 400, 'empty_update');
  await expectApiError(root.batchShares({
    action: 'set_access', shareIds: [shareA.share.id], bannerText: 'x'.repeat(201),
  }), 400, 'invalid_banner_text');
  let res = await fetch(`${baseUrl}/v1/shares/batch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set_access', share_ids: [shareA.share.id], allow_download: 'maybe' }),
  });
  await expectErrorResponse(res, 400, 'invalid_allow_download');
  assert.equal((await root.listShares({ siteId })).shares.find((s) => s.id === shareA.share.id).allowDownload, false);

  const batch = await root.batchShares({
    action: 'set_access',
    shareIds: [shareA.share.id, shareB.share.id, 'sh_missing', shareC.share.id],
    bannerText: 'Batch <b>notice</b> & "x"',
    allowDownload: true,
  });
  assert.equal(batch.total, 4);
  assert.equal(batch.succeeded, 2);
  assert.equal(batch.failed, 2);
  assert.equal(batch.results.find((r) => r.shareId === 'sh_missing').code, 'share_not_found');
  assert.equal(batch.results.find((r) => r.shareId === shareC.share.id).code, 'share_revoked');
  for (const id of [shareA.share.id, shareB.share.id]) {
    const row = (await root.listShares({ siteId })).shares.find((s) => s.id === id);
    assert.equal(row.bannerText, 'Batch <b>notice</b> & "x"');
    assert.equal(row.allowDownload, true);
    assert.equal(row.downloadUrl, `${row.url}download`);
  }
  res = await fetch(`${baseUrl}/p/${shareA.share.token}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('Batch &lt;b&gt;notice&lt;/b&gt; &amp; &quot;x&quot;'));
  assert.ok(html.indexOf('<body') < html.indexOf('id="fd-pages-banner"'));
  res = await fetch(`${baseUrl}/p/${shareA.share.token}/download`);
  assert.equal(res.status, 200);
  assert.ok(Buffer.from(await res.arrayBuffer()).includes(Buffer.from('batch policy v1')));
  assert.equal((await root.listShares({ siteId })).shares.find((s) => s.id === shareA.share.id).downloadCount, 1);

  // Clear both fields via batch (null / false), and combine with starts_at.
  const clear = await root.batchShares({
    action: 'set_access',
    shareIds: [shareA.share.id, shareB.share.id],
    bannerText: null,
    allowDownload: false,
  });
  assert.equal(clear.succeeded, 2);
  for (const id of [shareA.share.id, shareB.share.id]) {
    const row = (await root.listShares({ siteId })).shares.find((s) => s.id === id);
    assert.equal(row.bannerText, '');
    assert.equal(row.allowDownload, false);
    assert.equal(row.downloadUrl, undefined);
  }
  res = await fetch(`${baseUrl}/p/${shareA.share.token}/`);
  assert.ok(!(await res.text()).includes('id="fd-pages-banner"'));
  res = await fetch(`${baseUrl}/p/${shareA.share.token}/download`);
  await expectErrorResponse(res, 403, 'download_disabled');

  const combined = await root.batchShares({
    action: 'set_access',
    shareIds: [shareA.share.id],
    startsAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    bannerText: 'Scheduled batch',
    allowDownload: true,
  });
  assert.equal(combined.succeeded, 1);
  const scheduledRow = (await root.listShares({ siteId })).shares.find((s) => s.id === shareA.share.id);
  assert.equal(scheduledRow.status, 'scheduled');
  assert.equal(scheduledRow.bannerText, 'Scheduled batch');
  assert.equal(scheduledRow.allowDownload, true);
  assert.equal((await fetch(`${baseUrl}/p/${shareA.share.token}/download`)).status, 404);

  // Audit records include batch fields and final values.
  const auditRes = await fetch(`${baseUrl}/v1/audit?action=shares.batch&limit=10`, { headers: authHeaders });
  const audit = await auditRes.json();
  const firstBatch = audit.events.find((e) => e.detail.succeeded === 2 && e.detail.failed === 2);
  assert.ok(firstBatch);
  const updateAuditRes = await fetch(`${baseUrl}/v1/audit?action=share.update&limit=20`, { headers: authHeaders });
  const updateAudit = await updateAuditRes.json();
  const bannerAudit = updateAudit.events.find((e) => e.subjectId === shareA.share.id && e.detail.batch === true && (e.detail.fields || []).includes('bannerText') && (e.detail.fields || []).includes('allowDownload') && e.detail.bannerText === 'Batch <b>notice</b> & "x"');
  assert.ok(bannerAudit, 'expected batch share.update audit with bannerText and allowDownload');
  assert.equal(bannerAudit.detail.bannerText, 'Batch <b>notice</b> & "x"');
  assert.equal(bannerAudit.detail.allowDownload, true);
});

test('CLI v0.14: allow-download flags, share clone, shares output and errors', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const env = {
    FD_PAGES_URL: baseUrl,
    FD_PAGES_PUBLIC_URL: baseUrl,
    PAGES_API_TOKEN: TEST_TOKEN,
  };
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-v14-cli-'));
  t.after(async () => {
    await fsp.rm(tmp, { recursive: true, force: true });
  });
  const site = await root.uploadHtmlSite('<html><body><h1>cli v14 page</h1></body></html>', { name: 'cli-v14' });
  const siteId = site.site.id;

  let r = await runCli(['--version'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '0.17.0');

  r = await runCli(['share', 'create', siteId, '--label', 'CLI DL', '--ttl-hours', '12', '--allow-download', 'on', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const created = JSON.parse(r.stdout).share;
  assert.equal(created.allowDownload, true);
  assert.equal(created.downloadUrl, `${created.url}download`);
  const page = await (await fetch(`${baseUrl}/p/${created.token}/`)).text();
  assert.ok(page.includes('cli v14 page'));

  r = await runCli(['share', 'clone', siteId, created.id, '--label', 'CLI Clone', '--slug', 'cli-v14-clone', '--ttl-hours', '6', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const cloned = JSON.parse(r.stdout).share;
  assert.equal(cloned.label, 'CLI Clone');
  assert.equal(cloned.slug, 'cli-v14-clone');
  assert.equal(cloned.allowDownload, true);
  assert.equal(cloned.downloadUrl, `${cloned.url}download`);
  assert.equal(cloned.downloadCount, 0);

  r = await runCli(['share', 'update', siteId, created.id, '--allow-download', 'off', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).share.allowDownload, false);
  assert.equal(JSON.parse(r.stdout).share.downloadUrl, undefined);

  r = await runCli(['share', 'update', siteId, created.id, '--allow-download', 'maybe'], env, tmp);
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes('--allow-download'));

  r = await runCli(['shares', '--site', siteId, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const listed = JSON.parse(r.stdout).shares;
  const listCloned = listed.find((s) => s.id === cloned.id);
  assert.equal(listCloned.allowDownload, true);
  assert.equal(listCloned.downloadCount, 0);

  // Non-JSON output carries dl / download counts.
  r = await runCli(['shares', '--site', siteId], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('dl'));
  r = await runCli(['share', 'clone', siteId, created.id, '--label', 'No TTL', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).share.status, 'active');
});
