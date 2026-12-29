import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';

import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
import { makeZip, startTestServer, TEST_TOKEN } from './helpers.js';

const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}` };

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

function digestFor(files) {
  const hash = crypto.createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${f.sha256}  ${f.path}\n`);
  }
  return hash.digest('hex');
}

test('manifest: deterministic digest, per-version output, errors and scoped token access', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const created = await root.uploadHtmlSite('<html><body><h1>manifest one</h1></body></html>', { name: 'manifest-site' });
  const siteId = created.site.id;

  const manifest = await root.getSiteManifest(siteId);
  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.siteId, siteId);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.currentVersion, 1);
  assert.equal(manifest.suspended, false);
  assert.equal(manifest.fileCount, 1);
  assert.equal(manifest.files.length, 1);
  assert.equal(manifest.files[0].path, 'index.html');
  assert.equal(manifest.files[0].size, Buffer.byteLength('<html><body><h1>manifest one</h1></body></html>'));
  assert.equal(manifest.files[0].sha256, crypto.createHash('sha256').update('<html><body><h1>manifest one</h1></body></html>').digest('hex'));
  assert.equal(manifest.digest, digestFor(manifest.files));

  // Draft version changes the manifest for that version only.
  const draft = await root.uploadHtmlVersion(siteId, '<html><body><h1>manifest two</h1></body></html>', { note: 'draft', activate: false });
  assert.equal(draft.activated, false);
  assert.equal(draft.version.version, 2);
  assert.equal(draft.version.isCurrent, false);
  assert.equal(draft.site.currentVersion, 1);
  const m1 = await root.getSiteManifest(siteId, { version: 1 });
  const m2 = await root.getSiteManifest(siteId, { version: 2 });
  assert.notEqual(m1.digest, m2.digest);
  assert.equal(m2.currentVersion, 1);
  assert.equal((await root.getSiteManifest(siteId)).digest, m1.digest);

  // Manifest supports nested files and deterministic ordering.
  const nested = await root.uploadSite(makeZip({
    'index.html': '<html><body>nested</body></html>',
    'assets/z.css': 'z{}',
    'assets/a.js': 'console.log(1);',
  }), { name: 'nested-manifest' });
  const nestedManifest = await root.getSiteManifest(nested.site.id);
  assert.deepEqual(nestedManifest.files.map((f) => f.path), ['assets/a.js', 'assets/z.css', 'index.html']);
  assert.equal(nestedManifest.fileCount, 3);
  assert.equal(nestedManifest.digest, digestFor(nestedManifest.files));

  await expectApiError(root.getSiteManifest(siteId, { version: 0 }), 400, 'invalid_version');
  await expectApiError(root.getSiteManifest(siteId, { version: 'abc' }), 400, 'invalid_version');
  await expectApiError(root.getSiteManifest(siteId, { version: 99 }), 404, 'version_not_found');
  await expectApiError(root.getSiteManifest('site_missing'), 404, 'site_not_found');

  // sites:read token may read manifests; a token without sites:read fails closed.
  const reader = await root.createApiToken({ name: 'manifest-reader', scopes: ['sites:read'] });
  const readerClient = createPagesClient({ baseUrl, token: reader.token.token });
  assert.equal((await readerClient.getSiteManifest(siteId)).digest, m1.digest);
  const sharesOnly = await root.createApiToken({ name: 'manifest-shares', scopes: ['shares:read'] });
  await expectApiError(createPagesClient({ baseUrl, token: sharesOnly.token.token }).getSiteManifest(siteId), 403, 'forbidden');
});

test('draft versions: activate=0 keeps current public version, defers spa, activates explicitly, clone from version', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const htmlV1 = '<html><body><h1>public v1</h1></body></html>';
  const htmlV2 = '<html><body><h1>draft v2</h1><a href="/about">about</a></body></html>';
  const created = await root.uploadHtmlSite(htmlV1, { name: 'draft-site' });
  const siteId = created.site.id;
  const share = await root.createShare(siteId, { label: 'public' });
  const sharePageUrl = `${baseUrl}/p/${share.share.token}/`;
  assert.equal((await (await fetch(sharePageUrl)).text()).includes('public v1'), true);

  // Invalid activate values are rejected before consuming quota.
  const badActivateRes = await fetch(`${baseUrl}/v1/sites/${siteId}/versions?activate=maybe`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'text/html; charset=utf-8' },
    body: '<html>x</html>',
  });
  await expectErrorResponse(badActivateRes, 400, 'invalid_activate');

  // Draft upload: files stored as v2, current version and public content unchanged, SPA deferred.
  const draft = await root.uploadHtmlVersion(siteId, htmlV2, { note: 'draft v2', spa: true, activate: false });
  assert.equal(draft.activated, false);
  assert.equal(draft.site.currentVersion, 1);
  assert.equal(draft.site.spa, false);
  assert.equal(draft.version.version, 2);
  assert.equal(draft.version.isCurrent, false);
  assert.equal(draft.version.spa, true);
  assert.equal(draft.version.note, 'draft v2');
  const publicBefore = await (await fetch(sharePageUrl)).text();
  assert.ok(publicBefore.includes('public v1'));
  assert.equal(publicBefore.includes('draft v2'), false);
  const siteBefore = await root.getSite(siteId);
  assert.equal(siteBefore.site.currentVersion, 1);
  assert.equal(siteBefore.versions.find((v) => v.version === 2).isCurrent, false);

  // Draft version can be diffed/exported; version deletion of current still blocked.
  const diff = await root.diffVersions(siteId, { from: 1, to: 2 });
  assert.equal(diff.summary.changed, 1);
  const exportedDraft = await root.exportSite(siteId, { version: 2 });
  assert.equal(exportedDraft.subarray(0, 2).toString(), 'PK');
  await expectApiError(root.deleteVersion(siteId, 1), 409, 'cannot_delete_current_version');

  // Activating applies files, current version and version-stored spa flag.
  const activated = await root.activateVersion(siteId, 2);
  assert.equal(activated.site.currentVersion, 2);
  assert.equal(activated.site.spa, true);
  assert.equal(activated.version.isCurrent, true);
  assert.equal(activated.version.spa, true);
  const publicAfter = await (await fetch(sharePageUrl)).text();
  assert.ok(publicAfter.includes('draft v2'));
  const spaRes = await fetch(`${sharePageUrl}about`);
  assert.equal(spaRes.status, 200);
  assert.ok((await spaRes.text()).includes('draft v2'));

  // Audit records activation state for draft and activation events.
  const createdAudit = await store.listAudit({ action: 'site.version.create', maxLimit: 20 });
  const draftAudit = createdAudit.find((e) => e.detail?.version === 2);
  assert.equal(draftAudit.detail.activated, false);
  assert.equal(draftAudit.detail.spa, true);
  const activateAudit = await store.listAudit({ action: 'site.version.activate', maxLimit: 20 });
  assert.equal(activateAudit.some((e) => e.detail?.version === 2), true);

  // Clone from explicit historical version (v1) copies v1 content, not current v2.
  const cloned = await root.cloneSite(siteId, { name: 'clone-of-v1', version: 1 });
  assert.equal(cloned.source.version, 1);
  assert.equal(cloned.site.name, 'clone-of-v1');
  const cloneManifest = await root.getSiteManifest(cloned.site.id);
  const v1Manifest = await root.getSiteManifest(siteId, { version: 1 });
  assert.equal(cloneManifest.digest, v1Manifest.digest);
  assert.equal(cloneManifest.files[0].path, 'index.html');
  const cloneDetail = await root.getSite(cloned.site.id);
  assert.equal(cloneDetail.versions[0].note, `cloned from ${siteId}@v1`);
  await expectApiError(root.cloneSite(siteId, { version: 0 }), 400, 'invalid_version');
  await expectApiError(root.cloneSite(siteId, { version: 99 }), 404, 'version_not_found');
  // Query-string version is accepted as well.
  const clonedByQuery = await fetch(`${baseUrl}/v1/sites/${siteId}/clone?version=1`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'clone-by-query' }),
  });
  assert.equal(clonedByQuery.status, 201);
  assert.equal((await clonedByQuery.json()).source.version, 1);
});

test('site suspension: reversible pause/resume, public 410, deploy/clone blocks, batch, report suspend, CSV and webhooks', async (t) => {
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

  const { baseUrl, store, app } = await startTestServer(t, { webhookIntervalMs: 20 });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  await root.createWebhook({ url: webhookUrl, description: 'suspend-events', events: ['site.suspended', 'site.resumed', 'site.version.created'] });

  const siteA = await root.uploadHtmlSite('<html><body>site A</body></html>', { name: 'suspend-a' });
  const shareA = await root.createShare(siteA.site.id, { label: 'A public' });
  const shareAPageUrl = `${baseUrl}/p/${shareA.share.token}/`;
  const deploy = await root.createDeployToken(siteA.site.id, { label: 'ci' });
  assert.equal((await fetch(shareAPageUrl)).status, 200);

  // Before suspension, reason-only PATCH is rejected.
  await expectApiError(root.updateSite(siteA.site.id, { suspendReason: 'nope' }), 409, 'site_not_suspended');
  await expectApiError(root.updateSite(siteA.site.id, { suspended: 'yes' }), 400, 'invalid_suspended');

  const suspended = await root.suspendSite(siteA.site.id, { reason: '违规内容' });
  assert.equal(suspended.site.suspended, true);
  assert.equal(suspended.site.suspendReason, '违规内容');
  assert.ok(suspended.site.suspendedAt);
  assert.equal(suspended.site.status, 'active'); // legacy status field preserved

  // Public pages, QR and unlock JSON fail closed with 410; direct deploy and token creation are blocked.
  const pub = await fetch(shareAPageUrl);
  assert.equal(pub.status, 410);
  assert.ok((await pub.text()).includes('暂停'));
  assert.equal((await fetch(`${baseUrl}/p/${shareA.share.token}/qr.svg`)).status, 410);
  const unlockRes = await fetch(`${baseUrl}/p/${shareA.share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ access_code: 'whatever' }),
  });
  await expectErrorResponse(unlockRes, 410, 'site_suspended');
  await expectApiError(root.deployHtml(deploy.deployToken.token, '<html><body>deploy blocked</body></html>'), 410, 'site_suspended');
  await expectApiError(root.createDeployToken(siteA.site.id, {}), 409, 'site_suspended');
  await expectApiError(root.cloneSite(siteA.site.id, { name: 'blocked clone' }), 409, 'site_suspended');
  // Manifest remains readable for admins while suspended.
  const suspendedManifest = await root.getSiteManifest(siteA.site.id);
  assert.equal(suspendedManifest.suspended, true);

  // Idempotent suspend/resume and reason updates.
  const suspendAgain = await root.suspendSite(siteA.site.id, { reason: '更新原因' });
  assert.equal(suspendAgain.site.suspendReason, '更新原因');
  const renamed = await root.updateSite(siteA.site.id, { name: 'renamed while suspended' });
  assert.equal(renamed.site.name, 'renamed while suspended');
  const resumed = await root.resumeSite(siteA.site.id);
  assert.equal(resumed.site.suspended, false);
  assert.equal(resumed.site.suspendReason, '');
  assert.equal(resumed.site.suspendedAt, null);
  assert.equal((await fetch(shareAPageUrl)).status, 200);
  const deployedAgain = await root.deployHtml(deploy.deployToken.token, '<html><body>deploy works again</body></html>');
  assert.equal(deployedAgain.activated, true);
  const afterDeploy = await root.getSite(siteA.site.id);
  assert.equal(afterDeploy.site.currentVersion, 2);

  // Batch suspend/resume + filters + CSV suspended column.
  const siteB = await root.uploadHtmlSite('<html><body>site B</body></html>', { name: 'suspend-b', owner: 'team-suspend' });
  const siteC = await root.uploadHtmlSite('<html><body>site C</body></html>', { name: 'suspend-c', owner: 'team-suspend' });
  const batchSuspend = await root.batchSites({ action: 'suspend', siteIds: [siteB.site.id, siteC.site.id], reason: '批量暂停' });
  assert.equal(batchSuspend.succeeded, 2);
  assert.equal(batchSuspend.results.every((r) => r.ok && r.site.suspended === true && r.site.suspendReason === '批量暂停'), true);
  const onlySuspended = await root.listSites({ owner: 'team-suspend', suspended: true });
  assert.equal(onlySuspended.total, 2);
  const onlyActive = await root.listSites({ owner: 'team-suspend', suspended: false });
  assert.equal(onlyActive.total, 0);
  const badFilter = await fetch(`${baseUrl}/v1/sites?suspended=maybe`, { headers: authHeaders });
  await expectErrorResponse(badFilter, 400, 'invalid_suspended');
  const csvSuspended = await root.exportSitesCsv({ owner: 'team-suspend', suspended: true });
  const csvLines = csvSuspended.trimEnd().split('\n');
  assert.ok(csvLines[0].endsWith(',suspended'));
  assert.equal(csvLines.length, 3);
  assert.ok(csvLines.slice(1).every((line) => line.endsWith(',true')));
  const csvActive = await root.exportSitesCsv({ owner: 'team-suspend', suspended: false });
  assert.equal(csvActive.trimEnd().split('\n').length, 1); // header only

  const batchResume = await root.batchSites({ action: 'resume', siteIds: [siteB.site.id, siteC.site.id] });
  assert.equal(batchResume.succeeded, 2);
  const batchResumeAgain = await root.batchSites({ action: 'resume', siteIds: [siteB.site.id] });
  assert.equal(batchResumeAgain.results[0].alreadyActive, true);
  const batchBad = await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'explode', site_ids: [siteB.site.id] }),
  });
  await expectErrorResponse(batchBad, 400, 'invalid_action');

  // Report takedown scope=suspend pauses the linked site reversibly.
  const siteR = await root.uploadHtmlSite('<html><body>report suspend target</body></html>', { name: 'report-suspend' });
  const shareR = await root.createShare(siteR.site.id, { label: 'report target' });
  const shareRPageUrl = `${baseUrl}/p/${shareR.share.token}/`;
  const reportRes = await fetch(`${baseUrl}/v1/reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: shareR.share.token, reason: '违法有害信息' }),
  });
  assert.equal(reportRes.status, 201);
  const { report } = await reportRes.json();
  const takedownBad = await fetch(`${baseUrl}/v1/reports/${report.id}/takedown`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'nonsense' }),
  });
  await expectErrorResponse(takedownBad, 400, 'invalid_scope');
  const takedown = await fetch(`${baseUrl}/v1/reports/${report.id}/takedown`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'suspend' }),
  });
  assert.equal(takedown.status, 200);
  const takedownBody = await takedown.json();
  assert.equal(takedownBody.target.scope, 'suspend');
  assert.equal(takedownBody.target.suspended, true);
  assert.equal(takedownBody.target.alreadySuspended, false);
  assert.equal(takedownBody.report.status, 'actioned');
  assert.equal((await fetch(shareRPageUrl)).status, 410);
  const reportSite = await root.getSite(siteR.site.id);
  assert.equal(reportSite.site.suspended, true);
  assert.equal(reportSite.site.suspendReason, 'report_takedown');
  // Repeating suspend takedown is idempotent and site can be resumed afterwards.
  const takedownAgain = await fetch(`${baseUrl}/v1/reports/${report.id}/takedown`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'suspend' }),
  });
  assert.equal(takedownAgain.status, 200);
  assert.equal((await takedownAgain.json()).target.alreadySuspended, true);
  await root.resumeSite(siteR.site.id);
  assert.equal((await fetch(shareRPageUrl)).status, 200);

  // Audit + webhook event assertions.
  const suspendAudits = await store.listAudit({ action: 'site.suspend', maxLimit: 50 });
  assert.ok(suspendAudits.some((e) => e.subjectId === siteA.site.id && e.detail.reason === '违规内容'));
  assert.ok(suspendAudits.some((e) => e.subjectId === siteR.site.id && e.detail.reason === 'report_takedown'));
  const resumeAudits = await store.listAudit({ action: 'site.resume', maxLimit: 50 });
  assert.ok(resumeAudits.some((e) => e.subjectId === siteA.site.id));
  await waitFor(() => received.some((m) => m.event === 'site.suspended') && received.some((m) => m.event === 'site.resumed'));
  const suspendedEvent = received.find((m) => m.event === 'site.suspended');
  assert.equal(suspendedEvent.data.site.id, siteA.site.id);
  assert.equal(suspendedEvent.data.reason, '违规内容');
  const resumedEvent = received.find((m) => m.event === 'site.resumed');
  assert.equal(resumedEvent.data.site.id, siteA.site.id);
  const draftEvent = received.find((m) => m.event === 'site.version.created');
  assert.ok(draftEvent);

  // Admin console surfaces new controls and scripts parse.
  const adminRes = await fetch(`${baseUrl}/admin`);
  assert.equal(adminRes.status, 200);
  const html = await adminRes.text();
  assert.ok(html.includes('id="sites-suspended"'));
  assert.ok(html.includes('data-action="site-suspend"'));
  assert.ok(html.includes('data-scope="suspend"'));
  assert.ok(html.includes('v0.12.0'));
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
  assert.equal(await app.gc.runOnce(new Date()).then((r) => r.sharesDeleted >= 0), true);
});
