import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';

import { createPagesClient } from '../sdk/fd-pages-client.js';
import { createSiteWithShare, makeZip, startTestServer, TEST_TOKEN, uploadZip } from './helpers.js';

const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}` };
const jsonHeaders = { ...authHeaders, 'Content-Type': 'application/json' };

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor timed out');
}

test('quota and upload rate limits reject excess work and stats expose usage', async (t) => {
  const first = await startTestServer(t, { maxSites: 1 });
  const initial = await first.baseUrl;
  const stats0 = await (await fetch(`${initial}/v1/stats`, { headers: authHeaders })).json();
  assert.equal(stats0.sites, 0);
  assert.equal(stats0.bytes, 0);
  assert.equal(stats0.limits.sites, 1);

  const ok = await uploadZip(initial, { 'index.html': '<html><body>one</body></html>' });
  assert.equal(ok.status, 201);
  const { site } = await ok.json();
  const stats1 = await (await fetch(`${initial}/v1/stats`, { headers: authHeaders })).json();
  assert.equal(stats1.sites, 1);
  assert.equal(stats1.bytes, site.totalBytes);
  assert.equal(stats1.limits.bytes, first.config.maxTotalBytes);

  const overCount = await uploadZip(initial, { 'index.html': '<html><body>two</body></html>' });
  assert.equal(overCount.status, 429);
  assert.equal((await overCount.json()).error.code, 'quota_exceeded');

  const bytesServer = await startTestServer(t, { maxTotalBytes: 10 });
  const overBytes = await uploadZip(bytesServer.baseUrl, {
    'index.html': '<html><body>this body is larger than ten bytes</body></html>',
  });
  assert.equal(overBytes.status, 429);
  assert.equal((await overBytes.json()).error.code, 'quota_exceeded');
  const siteEntries = await fsp.readdir(path.join(bytesServer.dir, 'sites')).catch(() => []);
  assert.deepEqual(siteEntries, []);

  const rateServer = await startTestServer(t, { uploadLimitPerWindow: 1, uploadWindowMs: 60_000 });
  const rateOk = await uploadZip(rateServer.baseUrl, { 'index.html': '<html><body>rate</body></html>' });
  assert.equal(rateOk.status, 201);
  const rateLimited = await uploadZip(rateServer.baseUrl, { 'index.html': '<html><body>rate2</body></html>' });
  assert.equal(rateLimited.status, 429);
  assert.equal((await rateLimited.json()).error.code, 'rate_limited');
});

test('gc removes expired shares, orphan sites and stale tmp files, but keeps active shares', async (t) => {
  const { baseUrl, store, dir, app } = await startTestServer(t, {
    gcShareRetentionHours: 0,
    gcOrphanSiteRetentionHours: 0,
    gcTmpRetentionHours: 0,
  });
  const { site, share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>gc me</body></html>',
  });
  const storedShare = store.shares.get(share.id);
  storedShare.expiresAt = new Date(Date.now() - 1000);

  const staleTmp = path.join(dir, 'tmp', 'stale-upload.zip');
  await fsp.writeFile(staleTmp, 'stale');

  const result = await app.gc.runOnce(new Date(Date.now() + 1000));
  assert.equal(result.skipped, false);
  assert.equal(result.sharesDeleted, 1);
  assert.equal(result.sitesDeleted, 1);
  assert.deepEqual(result.deletedSiteIds, [site.id]);
  assert.ok(result.tmpRemoved >= 1);
  assert.equal(await store.getSite(site.id), null);
  assert.equal(await store.getShareByToken(share.token), null);
  await assert.rejects(fsp.stat(path.join(dir, 'sites', site.id)));
  await assert.rejects(fsp.stat(staleTmp));

  const gcRes = await fetch(`${baseUrl}/v1/gc`, { method: 'POST', headers: authHeaders });
  assert.equal(gcRes.status, 200);
  const gcBody = await gcRes.json();
  assert.equal(gcBody.ok, true);
  assert.equal(gcBody.result.sharesDeleted, 0);

  // An active share keeps its site alive through another GC pass.
  const live = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>live</body></html>',
  });
  const keep = await app.gc.runOnce(new Date());
  assert.equal(keep.sharesDeleted, 0);
  assert.equal(keep.sitesDeleted, 0);
  const page = await fetch(`${baseUrl}/p/${live.share.token}/`);
  assert.equal(page.status, 200);
});

test('public reports notify the webhook and takedown revokes share or deletes site', async (t) => {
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

  const { baseUrl, dir } = await startTestServer(t, { alertWebhookUrl: webhookUrl });
  const { share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>report target</body></html>',
  });

  const created = await fetch(`${baseUrl}/v1/reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: share.token,
      reason: '诈骗/钓鱼',
      detail: '冒充银行登录页',
      contact: 'reporter@example.com',
    }),
  });
  assert.equal(created.status, 201);
  const { report } = await created.json();
  await waitFor(() => received.length >= 1);
  assert.equal(received[0].event, 'report.created');
  assert.equal(received[0].service, 'fd-pages');
  assert.equal(received[0].reportId, report.id);
  assert.equal(received[0].siteId, share.siteId);
  assert.match(received[0].text, /新举报/);

  const badScope = await fetch(`${baseUrl}/v1/reports/${report.id}/takedown`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ scope: 'everything' }),
  });
  assert.equal(badScope.status, 400);
  assert.equal((await badScope.json()).error.code, 'invalid_scope');

  const takedown = await fetch(`${baseUrl}/v1/reports/${report.id}/takedown`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ scope: 'share' }),
  });
  assert.equal(takedown.status, 200);
  const takedownBody = await takedown.json();
  assert.equal(takedownBody.ok, true);
  assert.equal(takedownBody.report.status, 'actioned');
  assert.equal(takedownBody.target.scope, 'share');
  assert.equal(takedownBody.target.shareId, share.id);
  assert.equal(takedownBody.target.revoked, true);
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/`)).status, 404);

  await waitFor(() => received.length >= 2);
  const takedownNote = received.find((m) => m.event === 'report.takedown' && m.reportId === report.id);
  assert.ok(takedownNote);
  assert.equal(takedownNote.scope, 'share');

  // Repeating the takedown is idempotent: report stays actioned and share stays revoked.
  const again = await fetch(`${baseUrl}/v1/reports/${report.id}/takedown`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ scope: 'share' }),
  });
  assert.equal(again.status, 200);
  const againBody = await again.json();
  assert.equal(againBody.target.alreadyRevoked, true);

  // Site-scope takedown deletes the whole site and its files.
  const second = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>site takedown</body></html>',
  });
  const report2Res = await fetch(`${baseUrl}/v1/reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: second.share.token, reason: '违法有害信息' }),
  });
  const { report: report2 } = await report2Res.json();
  const siteTakedown = await fetch(`${baseUrl}/v1/reports/${report2.id}/takedown`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ scope: 'site' }),
  });
  assert.equal(siteTakedown.status, 200);
  const siteTakedownBody = await siteTakedown.json();
  assert.equal(siteTakedownBody.target.deleted, true);
  assert.equal(siteTakedownBody.target.siteId, second.site.id);
  assert.equal((await fetch(`${baseUrl}/p/${second.share.token}/`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/v1/sites/${second.site.id}`, { headers: authHeaders })).status, 404);
  await assert.rejects(fsp.stat(path.join(dir, 'sites', second.site.id)));
});

test('one-shot publish endpoint, metadata filters and zero-dependency SDK work end to end', async (t) => {
  const { baseUrl, dir } = await startTestServer(t);
  const zip = makeZip({ 'index.html': '<html><body>erp shop</body></html>', 'app.js': 'console.log(1);' });
  const publishRes = await fetch(
    `${baseUrl}/v1/publish?name=erp-demo&spa=1&ttl_hours=6&label=client-erp&owner=team-erp&project_id=prj-1&task_id=task-9&source=wanxing`,
    { method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/zip' }, body: zip },
  );
  assert.equal(publishRes.status, 201);
  const published = await publishRes.json();
  assert.equal(published.site.name, 'erp-demo');
  assert.equal(published.site.spa, true);
  assert.equal(published.site.owner, 'team-erp');
  assert.equal(published.site.projectId, 'prj-1');
  assert.equal(published.site.taskId, 'task-9');
  assert.equal(published.site.source, 'wanxing');
  assert.equal(published.share.label, 'client-erp');
  assert.ok(published.share.url);
  const ttlMs = new Date(published.share.expiresAt).getTime() - Date.now();
  assert.ok(ttlMs > 5.9 * 3600 * 1000 && ttlMs <= 6 * 3600 * 1000);
  assert.equal((await fetch(`${baseUrl}/p/${published.share.token}/`)).status, 200);

  const filtered = await (await fetch(
    `${baseUrl}/v1/sites?owner=team-erp&project_id=prj-1&task_id=task-9&source=wanxing`,
    { headers: authHeaders },
  )).json();
  assert.equal(filtered.sites.length, 1);
  assert.equal(filtered.sites[0].id, published.site.id);
  assert.equal(filtered.sites[0].shares.length, 1);
  const none = await (await fetch(`${baseUrl}/v1/sites?source=facet`, { headers: authHeaders })).json();
  assert.equal(none.sites.length, 0);

  const badTtl = await fetch(`${baseUrl}/v1/publish?ttl_hours=99999`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: zip,
  });
  assert.equal(badTtl.status, 400);
  assert.equal((await badTtl.json()).error.code, 'invalid_ttl');

  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const sdkPublished = await client.publish(
    makeZip({ 'index.html': '<html><body>sdk site</body></html>' }),
    { name: 'sdk-site', ttlHours: 5, label: 'sdk', owner: 'team-sdk', projectId: 'prj-sdk', taskId: 'task-sdk', source: 'facet' },
  );
  assert.equal(sdkPublished.site.projectId, 'prj-sdk');
  assert.equal(sdkPublished.share.label, 'sdk');
  assert.equal((await fetch(`${baseUrl}/p/${sdkPublished.share.token}/`)).status, 200);

  const listed = await client.listSites({ projectId: 'prj-sdk', source: 'facet' });
  assert.equal(listed.sites.length, 1);
  assert.equal(listed.sites[0].id, sdkPublished.site.id);

  const stats = await client.stats();
  assert.equal(stats.sites, 2);
  assert.equal(stats.shares.active, 2);

  const revoked = await client.revokeShare(sdkPublished.site.id, sdkPublished.share.id);
  assert.equal(revoked.ok, true);
  assert.equal((await fetch(`${baseUrl}/p/${sdkPublished.share.token}/`)).status, 404);

  const reportRes = await fetch(`${baseUrl}/v1/reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: sdkPublished.share.token, reason: '侵权/抄袭' }),
  });
  const { report } = await reportRes.json();
  const takenDown = await client.takedownReport(report.id, { scope: 'site' });
  assert.equal(takenDown.ok, true);
  assert.equal(takenDown.target.scope, 'site');
  await assert.rejects(fsp.stat(path.join(dir, 'sites', sdkPublished.site.id)));

  const gcResult = await client.runGc();
  assert.equal(gcResult.ok, true);
  assert.equal(gcResult.result.skipped, false);
});