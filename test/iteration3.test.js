import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { createPagesClient } from '../sdk/fd-pages-client.js';
import { createSiteWithShare, makeZip, startTestServer, TEST_TOKEN, uploadZip } from './helpers.js';

const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}` };
const jsonHeaders = { ...authHeaders, 'Content-Type': 'application/json' };

async function uploadVersion(baseUrl, siteId, entries, { note = '', spa } = {}) {
  const zip = makeZip(entries);
  const qs = new URLSearchParams();
  if (note) qs.set('note', note);
  if (spa !== undefined) qs.set('spa', spa ? '1' : '0');
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return fetch(`${baseUrl}/v1/sites/${siteId}/versions${suffix}`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: zip,
  });
}

test('site versions: upload, activate/rollback, delete protection, prune and metadata edit', async (t) => {
  const { baseUrl, dir, store, app } = await startTestServer(t, { maxSiteVersions: 2 });

  const uploadRes = await uploadZip(baseUrl, { 'index.html': '<html><body>v1</body></html>' });
  assert.equal(uploadRes.status, 201);
  const { site } = await uploadRes.json();
  assert.equal(site.currentVersion, 1);
  assert.ok(await fsp.stat(path.join(dir, 'sites', site.id, 'versions', 'v1', 'index.html')));

  const shareRes = await fetch(`${baseUrl}/v1/sites/${site.id}/shares`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ ttl_hours: 24 }),
  });
  assert.equal(shareRes.status, 201);
  const { share } = await shareRes.json();
  assert.equal((await (await fetch(`${baseUrl}/p/${share.token}/`)).text()).includes('v1'), true);

  const v2Res = await uploadVersion(baseUrl, site.id, { 'index.html': '<html><body>v2</body></html>' }, { note: 'second' });
  assert.equal(v2Res.status, 201);
  const v2Body = await v2Res.json();
  assert.equal(v2Body.site.currentVersion, 2);
  assert.equal(v2Body.version.version, 2);
  assert.equal(v2Body.version.note, 'second');
  assert.equal(v2Body.version.isCurrent, true);
  assert.equal((await (await fetch(`${baseUrl}/p/${share.token}/`)).text()).includes('v2'), true);

  const v3Res = await uploadVersion(baseUrl, site.id, { 'index.html': '<html><body>v3</body></html>' }, { note: 'third' });
  assert.equal(v3Res.status, 201);
  const v3Body = await v3Res.json();
  assert.equal(v3Body.site.currentVersion, 3);

  // maxSiteVersions=2 keeps v2 and v3, prunes v1 (never the current version).
  const listRes = await fetch(`${baseUrl}/v1/sites/${site.id}/versions`, { headers: authHeaders });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.currentVersion, 3);
  assert.deepEqual(listBody.versions.map((v) => v.version), [3, 2]);
  assert.equal(listBody.versions[0].isCurrent, true);
  await assert.rejects(fsp.stat(path.join(dir, 'sites', site.id, 'versions', 'v1')));
  assert.equal(await store.getSiteVersion(site.id, 1), null);

  // Rollback to v2.
  const activateRes = await fetch(`${baseUrl}/v1/sites/${site.id}/versions/2/activate`, {
    method: 'POST',
    headers: authHeaders,
  });
  assert.equal(activateRes.status, 200);
  const activateBody = await activateRes.json();
  assert.equal(activateBody.site.currentVersion, 2);
  assert.equal(activateBody.version.version, 2);
  assert.equal(activateBody.version.isCurrent, true);
  assert.equal((await (await fetch(`${baseUrl}/p/${share.token}/`)).text()).includes('v2'), true);

  // Current version cannot be deleted; non-current can.
  const delCurrent = await fetch(`${baseUrl}/v1/sites/${site.id}/versions/2`, {
    method: 'DELETE',
    headers: authHeaders,
  });
  assert.equal(delCurrent.status, 409);
  assert.equal((await delCurrent.json()).error.code, 'cannot_delete_current_version');
  const delOther = await fetch(`${baseUrl}/v1/sites/${site.id}/versions/3`, {
    method: 'DELETE',
    headers: authHeaders,
  });
  assert.equal(delOther.status, 200);
  assert.equal((await delOther.json()).ok, true);
  const missingActivate = await fetch(`${baseUrl}/v1/sites/${site.id}/versions/3/activate`, {
    method: 'POST',
    headers: authHeaders,
  });
  assert.equal(missingActivate.status, 404);

  // Metadata PATCH: name, spa, ownership filters.
  const patchRes = await fetch(`${baseUrl}/v1/sites/${site.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({
      name: 'renamed site',
      spa: true,
      owner: 'tester-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      source: 'sdk',
    }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()).site;
  assert.equal(patched.name, 'renamed site');
  assert.equal(patched.spa, true);
  assert.equal(patched.owner, 'tester-1');
  assert.equal(patched.projectId, 'proj-1');
  assert.equal(patched.taskId, 'task-1');
  assert.equal(patched.source, 'sdk');
  const spaPage = await fetch(`${baseUrl}/p/${share.token}/client/route`);
  assert.equal(spaPage.status, 200);
  assert.equal((await spaPage.text()).includes('v2'), true);

  const emptyPatch = await fetch(`${baseUrl}/v1/sites/${site.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(emptyPatch.status, 400);
  assert.equal((await emptyPatch.json()).error.code, 'empty_update');

  const detail = await (await fetch(`${baseUrl}/v1/sites/${site.id}`, { headers: authHeaders })).json();
  assert.equal(detail.site.name, 'renamed site');
  assert.equal(Array.isArray(detail.versions), true);
  assert.equal(detail.versions.length, 1);

  const auditRes = await (await fetch(`${baseUrl}/v1/audit?action=site.update&subject_id=${site.id}`, {
    headers: authHeaders,
  })).json();
  assert.ok(auditRes.events.length >= 1);
  assert.equal(auditRes.events[0].action, 'site.update');
  const auditAct = await (await fetch(`${baseUrl}/v1/audit?action=site.version.activate`, {
    headers: authHeaders,
  })).json();
  assert.ok(auditAct.events.some((e) => e.subjectId === site.id));

  const gcBody = await app.gc.runOnce(new Date());
  assert.equal(gcBody.skipped, false);
});

test('legacy flat sites migrate to version v1 before the first new release', async (t) => {
  const { baseUrl, dir, store } = await startTestServer(t);
  const siteId = 'legacy_site_1';
  const legacyDir = path.join(dir, 'sites', siteId);
  await fsp.mkdir(legacyDir, { recursive: true });
  await fsp.writeFile(path.join(legacyDir, 'index.html'), '<html><body>legacy-v1</body></html>');
  await store.createSite({
    id: siteId,
    name: 'legacy',
    sha256: 'legacy-sha',
    fileCount: 1,
    totalBytes: 31,
    spa: false,
  });
  assert.equal((await store.getSite(siteId)).currentVersion, 0);

  const shareRes = await fetch(`${baseUrl}/v1/sites/${siteId}/shares`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ ttl_hours: 24 }),
  });
  const { share } = await shareRes.json();
  assert.equal((await (await fetch(`${baseUrl}/p/${share.token}/`)).text()).includes('legacy-v1'), true);

  const v2Res = await uploadVersion(baseUrl, siteId, { 'index.html': '<html><body>new-v2</body></html>' }, { note: 'v2' });
  assert.equal(v2Res.status, 201);
  const v2Body = await v2Res.json();
  assert.equal(v2Body.site.currentVersion, 2);
  assert.equal(v2Body.version.version, 2);
  assert.equal((await (await fetch(`${baseUrl}/p/${share.token}/`)).text()).includes('new-v2'), true);

  const versions = await store.listSiteVersions(siteId);
  assert.deepEqual(versions.map((v) => v.version).sort((a, b) => a - b), [1, 2]);
  const legacyVersion = versions.find((v) => v.version === 1);
  assert.equal(legacyVersion.note, 'legacy');
  assert.ok(await fsp.stat(path.join(legacyDir, 'versions', 'v1', 'index.html')));
  await assert.rejects(fsp.stat(path.join(legacyDir, 'index.html')));

  const activateRes = await fetch(`${baseUrl}/v1/sites/${siteId}/versions/1/activate`, {
    method: 'POST',
    headers: authHeaders,
  });
  assert.equal(activateRes.status, 200);
  assert.equal((await (await fetch(`${baseUrl}/p/${share.token}/`)).text()).includes('legacy-v1'), true);
  await assert.rejects(fsp.stat(path.join(legacyDir, 'index.html')));
});

test('share access codes: unlock cookie, wrong code throttling, edit/clear and publish support', async (t) => {
  const { baseUrl, app } = await startTestServer(t, { unlockLimitPerWindow: 10, unlockWindowMs: 60_000 });
  const { site, share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>secret payload</body></html>',
    '404.html': '<html><body>custom missing</body></html>',
  });

  const patchRes = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ ttl_hours: 48, label: 'protected', access_code: 'open-sesame' }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()).share;
  assert.equal(patched.label, 'protected');
  assert.equal(patched.hasAccessCode, true);
  assert.equal(patched.accessCodeHash, undefined);
  assert.ok(new Date(patched.expiresAt).getTime() > Date.now() + 47 * 3600 * 1000);

  const locked = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(locked.status, 401);
  const lockedHtml = await locked.text();
  assert.match(lockedHtml, /unlock/);
  assert.match(lockedHtml, /访问口令/);
  assert.equal(lockedHtml.includes('secret payload'), false);

  const lockedHead = await fetch(`${baseUrl}/p/${share.token}/`, { method: 'HEAD' });
  assert.equal(lockedHead.status, 401);

  const wrong = await fetch(`${baseUrl}/p/${share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'code=wrong-code',
    redirect: 'manual',
  });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.text()).includes('访问口令不正确'), true);

  const okUnlock = await fetch(`${baseUrl}/p/${share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'code=open-sesame',
    redirect: 'manual',
  });
  assert.equal(okUnlock.status, 303);
  assert.equal(okUnlock.headers.get('location'), `/p/${share.token}/`);
  const setCookie = okUnlock.headers.get('set-cookie');
  assert.match(setCookie, /fd_pages_unlock=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, new RegExp(`Path=/p/${share.token}`));
  const cookie = setCookie.split(';')[0];

  const unlocked = await fetch(`${baseUrl}/p/${share.token}/`, { headers: { Cookie: cookie } });
  assert.equal(unlocked.status, 200);
  assert.equal((await unlocked.text()).includes('secret payload'), true);
  const unlocked404 = await fetch(`${baseUrl}/p/${share.token}/nope`, { headers: { Cookie: cookie } });
  assert.equal(unlocked404.status, 404);
  assert.equal((await unlocked404.text()).includes('custom missing'), true);

  // Rotate the code: old cookie must stop working, new code unlocks.
  const rotateRes = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ access_code: 'new-code-123' }),
  });
  assert.equal(rotateRes.status, 200);
  const stale = await fetch(`${baseUrl}/p/${share.token}/`, { headers: { Cookie: cookie } });
  assert.equal(stale.status, 401);
  const oldCode = await fetch(`${baseUrl}/p/${share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'code=open-sesame',
    redirect: 'manual',
  });
  assert.equal(oldCode.status, 401);

  // Clearing the code makes the share public again.
  const clearRes = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ access_code: null }),
  });
  assert.equal(clearRes.status, 200);
  assert.equal((await clearRes.json()).share.hasAccessCode, false);
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/`)).status, 200);

  // Publish endpoint supports access_code directly.
  const publishZip = makeZip({ 'index.html': '<html><body>published secret</body></html>' });
  const publishRes = await fetch(`${baseUrl}/v1/publish?name=pub&ttl_hours=12&access_code=pub-code`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: publishZip,
  });
  assert.equal(publishRes.status, 201);
  const published = await publishRes.json();
  assert.equal(published.share.hasAccessCode, true);
  assert.equal((await fetch(`${baseUrl}/p/${published.share.token}/`)).status, 401);
  const pubUnlock = await fetch(`${baseUrl}/p/${published.share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'code=pub-code',
    redirect: 'manual',
  });
  assert.equal(pubUnlock.status, 303);
  const pubCookie = pubUnlock.headers.get('set-cookie').split(';')[0];
  const pubPage = await fetch(`${baseUrl}/p/${published.share.token}/`, { headers: { Cookie: pubCookie } });
  assert.equal(pubPage.status, 200);
  assert.equal((await pubPage.text()).includes('published secret'), true);

  // Unlock form is throttled per client.
  const throttleServer = await startTestServer(t, { unlockLimitPerWindow: 1, unlockWindowMs: 60_000 });
  const throttled = await createSiteWithShare(t, throttleServer.baseUrl, {
    'index.html': '<html><body>throttled</body></html>',
  });
  await fetch(`${throttleServer.baseUrl}/v1/sites/${throttled.site.id}/shares/${throttled.share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ access_code: 'abcd' }),
  });
  const firstTry = await fetch(`${throttleServer.baseUrl}/p/${throttled.share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'code=nope',
    redirect: 'manual',
  });
  assert.equal(firstTry.status, 401);
  const secondTry = await fetch(`${throttleServer.baseUrl}/p/${throttled.share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'code=abcd',
    redirect: 'manual',
  });
  assert.equal(secondTry.status, 429);

  // Revoked shares cannot be patched.
  await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'DELETE',
    headers: authHeaders,
  });
  const revokedPatch = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ label: 'nope' }),
  });
  assert.equal(revokedPatch.status, 409);
  assert.equal((await revokedPatch.json()).error.code, 'share_revoked');

  assert.equal((await (await fetch(`${baseUrl}/v1/stats`, { headers: authHeaders })).json()).sites >= 1, true);
  assert.equal(typeof app.gc.getStatus, 'function');
});

test('analytics, audit query filters, stats extensions and Prometheus metrics', async (t) => {
  const { baseUrl, app } = await startTestServer(t);
  const { site, share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>hello analytics</body></html>',
    'style.css': 'body { color: red; }',
  });

  for (let i = 0; i < 3; i += 1) {
    const r = await fetch(`${baseUrl}/p/${share.token}/`);
    assert.equal(r.status, 200);
  }
  const today = new Date().toISOString().slice(0, 10);
  const viewsRes = await fetch(`${baseUrl}/v1/analytics/views?days=7`, { headers: authHeaders });
  assert.equal(viewsRes.status, 200);
  const views = await viewsRes.json();
  assert.equal(views.range.days, 7);
  assert.equal(views.days.length, 7);
  assert.equal(views.days[6].day, today);
  assert.ok(views.totalViews >= 3);
  assert.equal(views.days.reduce((sum, item) => sum + item.views, 0), views.totalViews);
  const oneDay = await (await fetch(`${baseUrl}/v1/analytics/views?days=1`, { headers: authHeaders })).json();
  assert.equal(oneDay.days.length, 1);
  assert.equal(oneDay.days[0].day, today);
  const clamped = await (await fetch(`${baseUrl}/v1/analytics/views?days=999`, { headers: authHeaders })).json();
  assert.equal(clamped.days.length, 90);

  const auditAll = await (await fetch(`${baseUrl}/v1/audit?limit=2`, { headers: authHeaders })).json();
  assert.equal(auditAll.events.length, 2);
  assert.ok(auditAll.events[0].id > auditAll.events[1].id);
  assert.ok(auditAll.events[0].at);
  const byAction = await (await fetch(`${baseUrl}/v1/audit?action=share.create&subject_id=${share.id}`, {
    headers: authHeaders,
  })).json();
  assert.equal(byAction.events.length, 1);
  assert.equal(byAction.events[0].action, 'share.create');
  assert.equal(byAction.events[0].subjectType, 'share');
  const noMatch = await (await fetch(`${baseUrl}/v1/audit?action=site.create&subject_id=${share.id}`, {
    headers: authHeaders,
  })).json();
  assert.equal(noMatch.events.length, 0);

  const stats = await (await fetch(`${baseUrl}/v1/stats`, { headers: authHeaders })).json();
  assert.equal(stats.sites, 1);
  assert.equal(stats.versions, 1);
  assert.ok(stats.viewsToday >= 3);
  assert.equal(stats.limits.maxSiteVersions, 10);

  const beforeGcMetrics = await fetch(`${baseUrl}/metrics`);
  assert.equal(beforeGcMetrics.status, 200);
  assert.match(beforeGcMetrics.headers.get('content-type'), /text\/plain/);
  const textBefore = await beforeGcMetrics.text();
  assert.match(textBefore, /fd_pages_sites 1/);
  assert.match(textBefore, /fd_pages_site_versions 1/);
  assert.match(textBefore, /fd_pages_shares_active 1/);
  assert.match(textBefore, /fd_pages_views_today \d+/);
  assert.match(textBefore, /# TYPE fd_pages_bytes gauge/);
  assert.match(textBefore, /fd_pages_gc_last_run_timestamp_seconds 0/);

  await app.gc.runOnce(new Date());
  const textAfter = await (await fetch(`${baseUrl}/metrics`)).text();
  assert.match(textAfter, /fd_pages_gc_last_run_timestamp_seconds [1-9]\d*/);
  assert.match(textAfter, /fd_pages_uptime_seconds \d+/);
  assert.equal(textAfter.includes('fd_pages_sites 1'), true);
});

test('SDK v0.3 methods drive versions, share edits, analytics and audit end to end', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });

  const v1 = await client.uploadSite(makeZip({ 'index.html': '<html><body>sdk-v1</body></html>' }), {
    name: 'sdk site',
    owner: 'sdk-owner',
    projectId: 'sdk-proj',
    taskId: 'sdk-task',
    source: 'sdk-test',
  });
  assert.equal(v1.site.currentVersion, 1);
  const siteId = v1.site.id;

  const shareCreated = await client.createShare(siteId, {
    ttlHours: 6,
    label: 'first',
    accessCode: 'sdk-code',
  });
  assert.equal(shareCreated.share.hasAccessCode, true);
  const shareId = shareCreated.share.id;
  const initialExpiry = new Date(shareCreated.share.expiresAt).getTime();
  const updatedShare = await client.updateShare(siteId, shareId, {
    ttlHours: 72,
    label: 'renewed',
    accessCode: null,
  });
  assert.equal(updatedShare.share.label, 'renewed');
  assert.equal(updatedShare.share.hasAccessCode, false);
  assert.ok(new Date(updatedShare.share.expiresAt).getTime() > initialExpiry);

  const v2 = await client.uploadVersion(
    siteId,
    makeZip({ 'index.html': '<html><body>sdk-v2</body></html>' }),
    { note: 'sdk v2', spa: true },
  );
  assert.equal(v2.site.currentVersion, 2);
  assert.equal(v2.site.spa, true);
  const v3 = await client.uploadVersion(
    siteId,
    makeZip({ 'index.html': '<html><body>sdk-v3</body></html>' }),
    { note: 'sdk v3' },
  );
  assert.equal(v3.site.currentVersion, 3);
  const versions = await client.listVersions(siteId);
  assert.deepEqual(versions.versions.map((v) => v.version), [3, 2, 1]);

  const activated = await client.activateVersion(siteId, 2);
  assert.equal(activated.site.currentVersion, 2);
  const rolledBackPage = await fetch(`${baseUrl}/p/${shareCreated.share.token}/`);
  assert.equal(rolledBackPage.status, 200);
  assert.equal((await rolledBackPage.text()).includes('sdk-v2'), true);

  const deleted = await client.deleteVersion(siteId, 3);
  assert.equal(deleted.ok, true);
  assert.deepEqual((await client.listVersions(siteId)).versions.map((v) => v.version), [2, 1]);

  const sitePatched = await client.updateSite(siteId, { name: 'sdk renamed', owner: 'sdk-owner-2' });
  assert.equal(sitePatched.site.name, 'sdk renamed');
  assert.equal(sitePatched.site.owner, 'sdk-owner-2');
  const detail = await client.getSite(siteId);
  assert.equal(detail.site.name, 'sdk renamed');
  assert.equal(detail.versions.length, 2);

  const daily = await client.getDailyViews({ days: 3 });
  assert.equal(daily.days.length, 3);
  assert.ok(daily.totalViews >= 1);

  const audit = await client.listAudit({ limit: 5, action: 'site.version.activate', subjectId: siteId });
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].detail.version, 2);

  const published = await client.publish(makeZip({ 'index.html': '<html><body>sdk publish</body></html>' }), {
    name: 'sdk publish',
    ttlHours: 2,
    label: 'pub',
    accessCode: 'sdk-pub-code',
  });
  assert.equal(published.share.hasAccessCode, true);
  assert.equal((await fetch(`${baseUrl}/p/${published.share.token}/`)).status, 401);

  const removed = await client.deleteSite(siteId);
  assert.equal(removed.ok, true);
  assert.equal((await client.listSites()).sites.some((s) => s.id === siteId), false);
});