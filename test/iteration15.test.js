import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
import { loadConfig } from '../src/config.js';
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

test('v0.15 share max downloads, clone/batch/publish/CSV and download analytics', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const meta = await root.meta();
  assert.equal(meta.version, '0.18.0');
  assert.equal(meta.capabilities.length, 68);
  for (const cap of ['shares.max_downloads', 'analytics.downloads', 'sites.version_schedule', 'sites.deploy_token_rotate', 'sites.deploy_draft']) {
    assert.ok(meta.capabilities.includes(cap), `missing capability ${cap}`);
  }
  assert.equal(meta.limits.maxShareMaxViews, 1000000);
  assert.equal(meta.limits.maxShareMaxDownloads, 1000000);

  const site = await root.uploadHtmlSite('<html><body><h1>max downloads v1</h1></body></html>', { name: 'v15-dl' });
  const siteId = site.site.id;
  await root.uploadHtmlVersion(siteId, '<html><body><h1>max downloads v2</h1></body></html>');

  // Validation for max_downloads on create and PATCH.
  for (const bad of [0, -1, 1.5, 'abc', 1000001, true]) {
    const res = await fetch(`${baseUrl}/v1/sites/${siteId}/shares`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ max_downloads: bad }),
    });
    await expectErrorResponse(res, 400, 'invalid_max_downloads');
  }
  const resPublishBad = await fetch(`${baseUrl}/v1/publish?name=bad-max&max_downloads=0`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'text/html' },
    body: '<h1>x</h1>',
  });
  await expectErrorResponse(resPublishBad, 400, 'invalid_max_downloads');

  const created = await root.createShare(siteId, { label: 'capped', slug: 'v15-cap', allowDownload: true, maxDownloads: 2 });
  const share = created.share;
  assert.equal(share.allowDownload, true);
  assert.equal(share.maxDownloads, 2);
  assert.equal(share.remainingDownloads, 2);
  assert.equal(share.downloadCount, 0);

  // Two successful downloads, then 410 for both GET and HEAD; the page stays public.
  let res = await fetch(`${baseUrl}/p/v15-cap/download`);
  assert.equal(res.status, 200);
  res = await fetch(`${baseUrl}/p/v15-cap/download`);
  assert.equal(res.status, 200);
  res = await fetch(`${baseUrl}/p/v15-cap/download`);
  await expectErrorResponse(res, 410, 'download_limit_reached');
  res = await fetch(`${baseUrl}/p/v15-cap/download`, { method: 'HEAD' });
  assert.equal(res.status, 410);
  assert.equal(await res.text(), '');
  res = await fetch(`${baseUrl}/p/v15-cap/`);
  assert.equal(res.status, 200);
  let listed = (await root.listShares({ siteId })).shares.find((s) => s.id === share.id);
  assert.equal(listed.downloadCount, 2);
  assert.equal(listed.maxDownloads, 2);
  assert.equal(listed.remainingDownloads, 0);

  // Invalid PATCH; clearing cap restores downloads; lowering below count blocks immediately.
  res = await fetch(`${baseUrl}/v1/sites/${siteId}/shares/${share.id}`, {
    method: 'PATCH',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ max_downloads: 0 }),
  });
  await expectErrorResponse(res, 400, 'invalid_max_downloads');
  let patched = await root.updateShare(siteId, share.id, { maxDownloads: null });
  assert.equal(patched.share.maxDownloads, null);
  assert.equal(patched.share.remainingDownloads, null);
  res = await fetch(`${baseUrl}/p/v15-cap/download`);
  assert.equal(res.status, 200);
  listed = (await root.listShares({ siteId })).shares.find((s) => s.id === share.id);
  assert.equal(listed.downloadCount, 3);
  patched = await root.updateShare(siteId, share.id, { maxDownloads: 2 });
  assert.equal(patched.share.remainingDownloads, 0);
  res = await fetch(`${baseUrl}/p/v15-cap/download`);
  await expectErrorResponse(res, 410, 'download_limit_reached');
  patched = await root.updateShare(siteId, share.id, { maxDownloads: 10 });
  assert.equal(patched.share.remainingDownloads, 7);

  // Clone copies maxDownloads as policy, resets count/remaining.
  const cloned = await root.cloneShare(siteId, share.id, { label: 'clone capped', slug: 'v15-clone' });
  assert.equal(cloned.share.maxDownloads, 10);
  assert.equal(cloned.share.remainingDownloads, 10);
  assert.equal(cloned.share.downloadCount, 0);

  // Batch set_access supports max_downloads; invalid value is rejected before partial updates.
  const capA = (await root.createShare(siteId, { label: 'cap-a', allowDownload: true })).share;
  const capB = (await root.createShare(siteId, { label: 'cap-b', allowDownload: true })).share;
  res = await fetch(`${baseUrl}/v1/shares/batch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set_access', share_ids: [capA.id], max_downloads: 'nope' }),
  });
  await expectErrorResponse(res, 400, 'invalid_max_downloads');
  const batch = await root.batchShares({ action: 'set_access', shareIds: [capA.id, capB.id, 'sh_missing'], maxDownloads: 1 });
  assert.equal(batch.total, 3);
  assert.equal(batch.succeeded, 2);
  assert.equal(batch.failed, 1);
  assert.equal(batch.results.find((r) => !r.ok).code, 'share_not_found');
  for (const row of batch.results.filter((r) => r.ok)) {
    assert.equal(row.share.maxDownloads, 1);
    assert.equal(row.share.remainingDownloads, 1);
  }
  const capALocal = `${baseUrl}/p/${capA.token}/download`;
  const capBLocal = `${baseUrl}/p/${capB.token}/download`;
  res = await fetch(capALocal);
  assert.equal(res.status, 200);
  res = await fetch(capALocal);
  await expectErrorResponse(res, 410, 'download_limit_reached');
  res = await fetch(capBLocal);
  assert.equal(res.status, 200);
  res = await fetch(capBLocal);
  await expectErrorResponse(res, 410, 'download_limit_reached');

  // Publish query supports allow_download + max_downloads.
  res = await fetch(`${baseUrl}/v1/publish?name=v15-publish&allow_download=1&max_downloads=2`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'text/html' },
    body: '<html><body>publish capped</body></html>',
  });
  assert.equal(res.status, 201);
  const pubBody = await res.json();
  assert.equal(pubBody.share.allowDownload, true);
  assert.equal(pubBody.share.maxDownloads, 2);
  assert.equal(pubBody.share.remainingDownloads, 2);
  assert.equal(pubBody.share.downloadUrl, `${pubBody.share.url}download`);

  // Share CSV now has 26 columns ending with max_downloads,remaining_downloads.
  const csv = await root.exportSharesCsv({ siteId, limit: 100 });
  const csvLines = csv.trimEnd().split('\n');
  const header = csvLines[0].split(',');
  assert.equal(header.length, 26);
  assert.equal(header[24], 'max_downloads');
  assert.equal(header[25], 'remaining_downloads');
  const capRow = csvLines.find((line) => line.startsWith(`${share.id},`)).split(',');
  assert.equal(capRow[22], 'true');
  assert.equal(capRow[23], '3');
  assert.equal(capRow[24], '10');
  assert.equal(capRow[25], '7');
  const cloneRow = csvLines.find((line) => line.startsWith(`${cloned.share.id},`)).split(',');
  assert.equal(cloneRow[24], '10');
  assert.equal(cloneRow[25], '10');
  const capARow = csvLines.find((line) => line.startsWith(`${capA.id},`)).split(',');
  assert.equal(capARow[24], '1');
  assert.equal(capARow[25], '0');

  // Current downloads: capped 3 + capA 1 + capB 1 = 5. Analytics exposes total + daily downloads.
  const statsBefore = (await root.stats()).shares.downloads;
  assert.equal(statsBefore, 5);
  const overview = await root.getAnalyticsOverview({ days: 7, siteId });
  assert.equal(overview.totals.downloads, 5);
  const today = new Date().toISOString().slice(0, 10);
  const todayRow = overview.daily.find((d) => d.day === today);
  assert.equal(todayRow.downloads, 5);
  assert.equal(overview.daily.reduce((sum, d) => sum + d.downloads, 0), 5);
  const overviewByShare = await root.getAnalyticsOverview({ days: 7, siteId, shareId: share.id });
  assert.equal(overviewByShare.totals.downloads, 3);
  const analyticsCsv = await root.exportAnalyticsCsv({ days: 7, siteId });
  assert.ok(analyticsCsv.includes(`summary,${overview.range.from}..${overview.range.to},downloads,5\n`));
  assert.ok(analyticsCsv.includes(`daily,${today},downloads,5\n`));
  const metricsText = await (await fetch(`${baseUrl}/metrics`)).text();
  assert.ok(metricsText.includes('fd_pages_share_downloads_total 5'));

  // Old daily download rows are filtered by range and removable via analytics retention.
  const hist = (await root.createShare(siteId, { label: 'hist' })).share;
  assert.equal(await store.recordDownload(hist.id, '2020-01-01'), 1);
  assert.deepEqual((await store.getDailyDownloads('2020-01-01', siteId, hist.id)), [{ day: '2020-01-01', downloads: 1 }]);
  const overviewHist = await root.getAnalyticsOverview({ days: 7, siteId, shareId: hist.id });
  assert.equal(overviewHist.totals.downloads, 0);
  const deleted = await store.deleteAnalyticsBefore('2020-01-02');
  assert.equal(deleted.downloads, 1);
  assert.deepEqual((await store.getDailyDownloads('2020-01-01', siteId, hist.id)), []);

  // Admin console exposes the new controls/labels and its inline script parses.
  const adminHtml = await (await fetch(`${baseUrl}/admin`)).text();
  for (const text of ['0.18.0', 'share-max-downloads', '下载上限', '剩余下载', '交付包下载', 'site-schedule', '设置定时发布', '取消定时']) {
    assert.ok(adminHtml.includes(text), `admin console missing ${text}`);
  }
  const scriptMatch = adminHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
  assert.ok(!adminHtml.includes(TEST_TOKEN));
});

test('v0.15 scheduled site version activation: validation, auto apply, cancel/replace/delete, retention and failures', async (t) => {
  const { baseUrl, store, app, dir } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const site = await root.uploadHtmlSite('<html><body><h1>sched v1</h1></body></html>', { name: 'v15-sched' });
  const siteId = site.site.id;
  await root.uploadHtmlVersion(siteId, '<html><body><h1>sched v2 draft</h1></body></html>', { activate: false, note: 'draft v2' });
  let detail = await root.getSite(siteId);
  assert.equal(detail.site.currentVersion, 1);
  assert.equal(detail.site.scheduledVersion, null);
  assert.equal(detail.site.scheduledActivateAt, null);

  const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
  const pastIso = new Date(Date.now() - 60 * 1000).toISOString();
  let res = await fetch(`${baseUrl}/v1/sites/${siteId}/versions/99/schedule`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ activate_at: futureIso }),
  });
  await expectErrorResponse(res, 404, 'version_not_found');
  for (const body of [{}, { activate_at: 'not-a-date' }, { activate_at: 123 }]) {
    res = await fetch(`${baseUrl}/v1/sites/${siteId}/versions/2/schedule`, {
      method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    await expectErrorResponse(res, 400, 'invalid_activate_at');
  }
  res = await fetch(`${baseUrl}/v1/sites/${siteId}/versions/2/schedule`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ activate_at: pastIso }),
  });
  await expectErrorResponse(res, 400, 'activate_at_in_past');
  res = await fetch(`${baseUrl}/v1/sites/${siteId}/versions/1/schedule`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ activate_at: futureIso }),
  });
  await expectErrorResponse(res, 400, 'version_already_current');
  await root.updateSite(siteId, { expiresAt: new Date(Date.now() + 1800 * 1000) });
  res = await fetch(`${baseUrl}/v1/sites/${siteId}/versions/2/schedule`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ activate_at: futureIso }),
  });
  await expectErrorResponse(res, 400, 'activate_at_after_site_expiry');
  await root.updateSite(siteId, { expiresAt: null });

  // Schedule v2 slightly in the future; not visible before the worker runs.
  const dueIso = new Date(Date.now() + 1500).toISOString();
  const scheduled = await root.scheduleVersion(siteId, 2, dueIso);
  assert.equal(scheduled.ok, true);
  assert.equal(scheduled.schedule.version, 2);
  assert.equal(scheduled.schedule.activateAt, dueIso);
  assert.equal(scheduled.site.scheduledVersion, 2);
  assert.equal(scheduled.site.scheduledActivateAt, dueIso);
  let audit = await root.listAudit({ action: 'site.version.schedule', subjectId: siteId, limit: 10 });
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].detail.version, 2);
  // Public check goes through a share created below.
  const share = (await root.createShare(siteId, { label: 'sched share' })).share;
  const shareLocal = `${baseUrl}/p/${share.token}/`;
  assert.ok((await (await fetch(shareLocal)).text()).includes('sched v1'));

  let tick = await app.schedules.runOnce(new Date(Date.now() + 500));
  assert.equal(tick.applied, 0);
  tick = await app.schedules.runOnce(new Date(Date.now() + 3000));
  assert.equal(tick.applied, 1);
  assert.deepEqual(tick.appliedSiteIds, [siteId]);
  detail = await root.getSite(siteId);
  assert.equal(detail.site.currentVersion, 2);
  assert.equal(detail.site.scheduledVersion, null);
  assert.equal(detail.site.scheduledActivateAt, null);
  assert.ok((await (await fetch(shareLocal)).text()).includes('sched v2 draft'));
  audit = await root.listAudit({ action: 'site.version.schedule_activate', subjectId: siteId, limit: 10 });
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].detail.auto, true);
  assert.equal(audit.events[0].detail.version, 2);
  assert.equal(app.schedules.getStatus().applied, 1);

  // A new activated upload supersedes and clears a pending schedule.
  await root.uploadHtmlVersion(siteId, '<html><body><h1>sched v3 draft</h1></body></html>', { activate: false });
  await root.scheduleVersion(siteId, 3, futureIso);
  const v4 = await root.uploadHtmlVersion(siteId, '<html><body><h1>sched v4 active</h1></body></html>');
  assert.equal(v4.activated, true);
  assert.equal(v4.site.currentVersion, 4);
  assert.equal(v4.site.scheduledVersion, null);
  assert.equal(v4.site.scheduledActivateAt, null);
  audit = await root.listAudit({ action: 'site.version.create', subjectId: siteId, limit: 20 });
  const v4Audit = audit.events.find((e) => e.detail.version === 4);
  assert.equal(v4Audit.detail.cancelledSchedule.version, 3);
  assert.equal(v4Audit.detail.cancelledSchedule.reason, 'new_version_activated');

  // Manual cancel is idempotent and audited.
  await root.uploadHtmlVersion(siteId, '<html><body><h1>sched v5 draft</h1></body></html>', { activate: false });
  await root.scheduleVersion(siteId, 5, futureIso);
  const cancelled = await root.cancelScheduledVersion(siteId);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.site.scheduledVersion, null);
  const cancelledAgain = await root.cancelScheduledVersion(siteId);
  assert.equal(cancelledAgain.cancelled, false);
  audit = await root.listAudit({ action: 'site.version.schedule_cancel', subjectId: siteId, limit: 10 });
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].detail.reason, 'manual');
  assert.equal(audit.events[0].detail.version, 5);

  // Deleting a scheduled version clears its pending schedule.
  await root.uploadHtmlVersion(siteId, '<html><body><h1>sched v6 draft</h1></body></html>', { activate: false });
  await root.scheduleVersion(siteId, 6, futureIso);
  await root.deleteVersion(siteId, 6);
  detail = await root.getSite(siteId);
  assert.equal(detail.site.scheduledVersion, null);
  audit = await root.listAudit({ action: 'site.version.schedule_cancel', subjectId: siteId, limit: 10 });
  assert.equal(audit.events.some((e) => e.detail.reason === 'version_deleted' && e.detail.version === 6), true);

  // Version retention keeps a scheduled version even when maxVersions would prune it.
  const site2 = await root.uploadHtmlSite('<html><body>ret v1</body></html>', { name: 'v15-sched-ret' });
  const site2Id = site2.site.id;
  await root.uploadHtmlVersion(site2Id, '<html><body>ret v2</body></html>');
  await root.uploadHtmlVersion(site2Id, '<html><body>ret v3</body></html>');
  await root.scheduleVersion(site2Id, 2, futureIso);
  await root.updateSite(site2Id, { maxVersions: 1 });
  const site2Versions = await root.listVersions(site2Id);
  assert.deepEqual(site2Versions.versions.map((v) => v.version), [3, 2]);
  assert.equal(site2Versions.versions.find((v) => v.version === 3).isCurrent, true);
  await expectApiError(root.getSiteManifest(site2Id, { version: 1 }), 404, 'version_not_found');
  await root.cancelScheduledVersion(site2Id);

  // Missing version files fail safely, clear the schedule and audit the failure.
  const site3 = await root.uploadHtmlSite('<html><body>fail v1</body></html>', { name: 'v15-sched-fail' });
  const site3Id = site3.site.id;
  await root.uploadHtmlVersion(site3Id, '<html><body>fail v2 draft</body></html>', { activate: false });
  await root.scheduleVersion(site3Id, 2, futureIso);
  await fsp.rm(path.join(dir, 'sites', site3Id, 'versions', 'v2'), { recursive: true, force: true });
  tick = await app.schedules.runOnce(new Date(Date.now() + 7200 * 1000));
  assert.ok(tick.failed >= 1);
  assert.ok(tick.failedSiteIds.includes(site3Id));
  detail = await root.getSite(site3Id);
  assert.equal(detail.site.scheduledVersion, null);
  assert.equal(detail.site.currentVersion, 1);
  audit = await root.listAudit({ action: 'site.version.schedule_failed', subjectId: site3Id, limit: 10 });
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].detail.error, 'version_files_missing');
  assert.equal(await store.getSite(siteId).then((s) => s.currentVersion), 4);
});

test('v0.15 deploy token rotation and draft deploy', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const site = await root.uploadHtmlSite('<html><body><h1>deploy v1</h1></body></html>', { name: 'v15-deploy' });
  const siteId = site.site.id;
  const share = (await root.createShare(siteId, { label: 'deploy share' })).share;
  const shareLocal = `${baseUrl}/p/${share.token}/`;
  assert.ok((await (await fetch(shareLocal)).text()).includes('deploy v1'));

  const tokenData = await root.createDeployToken(siteId, { label: 'ci' });
  const tokenId = tokenData.deployToken.id;
  const oldToken = tokenData.deployToken.token;

  // Draft deploy via deploy token: creates version 2 but keeps currentVersion 1.
  const draft = await root.deployHtml(oldToken, '<html><body><h1>deploy v2 draft</h1></body></html>', { note: 'draft ci', activate: false });
  assert.equal(draft.activated, false);
  assert.equal(draft.version.version, 2);
  assert.equal(draft.site.currentVersion, 1);
  assert.ok((await (await fetch(shareLocal)).text()).includes('deploy v1'));
  let uses = await root.listAudit({ action: 'deploy_token.use', subjectId: tokenId, limit: 10 });
  assert.equal(uses.events[0].detail.activated, false);
  assert.equal(uses.events[0].detail.version, 2);

  // Activate draft manually, then default deploy token deploy activates the next version.
  await root.activateVersion(siteId, 2);
  assert.ok((await (await fetch(shareLocal)).text()).includes('deploy v2 draft'));
  const prod = await root.deployHtml(oldToken, '<html><body><h1>deploy v3 prod</h1></body></html>');
  assert.equal(prod.activated, true);
  assert.equal(prod.version.version, 3);
  assert.equal(prod.site.currentVersion, 3);
  assert.ok((await (await fetch(shareLocal)).text()).includes('deploy v3 prod'));

  // Invalid activate flag is rejected.
  let res = await fetch(`${baseUrl}/deploy/${encodeURIComponent(oldToken)}?activate=maybe`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/html' },
    body: '<h1>bad</h1>',
  });
  await expectErrorResponse(res, 400, 'invalid_activate');

  // Rotate: old token stops working, new token deploys and audit carries no plaintext.
  const rotated = await root.rotateDeployToken(siteId, tokenId);
  const newToken = rotated.deployToken.token;
  assert.notEqual(newToken, oldToken);
  assert.equal(rotated.deployToken.id, tokenId);
  assert.equal(rotated.deployToken.deployUrl.includes(newToken), true);
  await expectApiError(root.deployHtml(oldToken, '<h1>old token</h1>'), 401, 'invalid_deploy_token');
  const afterRotate = await root.deployHtml(newToken, '<html><body><h1>deploy v4 rotated</h1></body></html>');
  assert.equal(afterRotate.activated, true);
  assert.equal(afterRotate.version.version, 4);
  assert.equal(afterRotate.site.currentVersion, 4);
  assert.ok((await (await fetch(shareLocal)).text()).includes('deploy v4 rotated'));
  const auditRes = await root.listAudit({ action: 'deploy_token.rotate', subjectId: tokenId, limit: 10 });
  assert.equal(auditRes.events.length, 1);
  assert.equal(auditRes.events[0].detail.hint, newToken.slice(-6));
  const auditJson = JSON.stringify(auditRes.events[0]);
  assert.equal(auditJson.includes(newToken), false);
  assert.equal(auditJson.includes(oldToken), false);

  // Revoked tokens cannot be rotated; missing tokens 404.
  await root.revokeDeployToken(siteId, tokenId);
  await expectApiError(root.rotateDeployToken(siteId, tokenId), 409, 'deploy_token_revoked');
  await expectApiError(root.rotateDeployToken(siteId, 'dpt_missing'), 404, 'deploy_token_not_found');
  const list = await root.listDeployTokens(siteId);
  assert.equal(list.deployTokens.find((d) => d.id === tokenId).hint, newToken.slice(-6));
  assert.equal(list.deployTokens.find((d) => d.id === tokenId).active, false);
});

test('v0.15 config env, meta and admin console v0.15 markers', async (t) => {
  const cfg = loadConfig({ DATABASE_URL: 'postgres://unused', PAGES_API_TOKEN: TEST_TOKEN, PAGES_SCHEDULE_INTERVAL_MS: '1234' });
  assert.equal(cfg.scheduleIntervalMs, 1234);
  const defaults = loadConfig({ DATABASE_URL: 'postgres://unused', PAGES_API_TOKEN: TEST_TOKEN });
  assert.equal(defaults.scheduleIntervalMs, 5000);
  assert.equal(defaults.version, '0.18.0');
  const { baseUrl } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const meta = await root.meta();
  assert.equal(meta.version, '0.18.0');
  assert.equal(meta.capabilities.length, 68);
  const admin = await (await fetch(`${baseUrl}/admin`)).text();
  assert.ok(admin.includes('0.18.0'));
  for (const text of ['share-max-downloads', '下载上限', '剩余下载', '交付包下载', 'site-schedule', '设置定时发布', '取消定时', '定时发布']) {
    assert.ok(admin.includes(text), `missing ${text}`);
  }
  assert.ok(admin.includes('/^\\d+$/.test(verText)'), 'served admin console schedule version regex must keep its backslash');
  assert.ok(!admin.includes('/^d+$/.test(verText)'), 'served admin console schedule version regex lost its backslash');
  const m = admin.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  assert.doesNotThrow(() => new Function(m[1]));
});

test('CLI v0.15: max-downloads, scheduled version, deploy rotate, draft deploy and analytics downloads', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const env = {
    FD_PAGES_URL: baseUrl,
    FD_PAGES_PUBLIC_URL: baseUrl,
    PAGES_API_TOKEN: TEST_TOKEN,
  };
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-v15-cli-'));
  t.after(async () => {
    await fsp.rm(tmp, { recursive: true, force: true });
  });
  const site = await root.uploadHtmlSite('<html><body><h1>cli v15 page</h1></body></html>', { name: 'cli-v15' });
  const siteId = site.site.id;
  const draft = await root.uploadHtmlVersion(siteId, '<html><body><h1>cli v15 draft</h1></body></html>', { activate: false });
  const htmlPath = path.join(tmp, 'page.html');
  await fsp.writeFile(htmlPath, '<html><body><h1>cli v15 deployed draft</h1></body></html>');

  let r = await runCli(['--version'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '0.18.0');
  r = await runCli(['meta', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).capabilities.length, 68);

  // Publish with download flags and hit the cap over public HTTP.
  r = await runCli(['publish', htmlPath, '--name', 'cli-v15-pub', '--allow-download', 'on', '--max-downloads', '2', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const pub = JSON.parse(r.stdout).share;
  assert.equal(pub.allowDownload, true);
  assert.equal(pub.maxDownloads, 2);
  assert.equal(pub.remainingDownloads, 2);
  const pubDownload = `${baseUrl}/p/${pub.token}/download`;
  assert.equal((await fetch(pubDownload)).status, 200);
  assert.equal((await fetch(pubDownload)).status, 200);
  let dl = await fetch(pubDownload);
  assert.equal(dl.status, 410);
  assert.equal((await dl.json()).error.code, 'download_limit_reached');

  // share create/update/clone with max-downloads.
  r = await runCli(['share', 'create', siteId, '--label', 'CLI cap', '--allow-download', 'on', '--max-downloads', '3', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const created = JSON.parse(r.stdout).share;
  assert.equal(created.maxDownloads, 3);
  assert.equal(created.remainingDownloads, 3);
  r = await runCli(['share', 'update', siteId, created.id, '--max-downloads', '1', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).share.maxDownloads, 1);
  assert.equal(JSON.parse(r.stdout).share.remainingDownloads, 1);
  r = await runCli(['share', 'update', siteId, created.id, '--max-downloads', 'none', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).share.maxDownloads, null);
  assert.equal(JSON.parse(r.stdout).share.remainingDownloads, null);
  r = await runCli(['share', 'update', siteId, created.id, '--max-downloads', 'abc'], env, tmp);
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes('--max-downloads'));
  await root.updateShare(siteId, created.id, { maxDownloads: 3 });
  r = await runCli(['share', 'clone', siteId, created.id, '--label', 'CLI cap clone', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).share.maxDownloads, 3);
  assert.equal(JSON.parse(r.stdout).share.remainingDownloads, 3);

  // version schedule / unschedule CLI.
  const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
  r = await runCli(['version', 'schedule', siteId, String(draft.version.version), futureIso, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).site.scheduledVersion, 2);
  assert.equal(JSON.parse(r.stdout).schedule.activateAt, futureIso);
  r = await runCli(['version', 'schedule', siteId, 'abc', futureIso, '--json'], env, tmp);
  assert.notEqual(r.status, 0);
  r = await runCli(['version', 'unschedule', siteId, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).cancelled, true);
  assert.equal(JSON.parse(r.stdout).site.scheduledVersion, null);
  r = await runCli(['version', 'unschedule', siteId, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).cancelled, false);

  // deploy-token rotate + deploy --no-activate.
  r = await runCli(['deploy-token', 'create', siteId, '--label', 'CLI token', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const tokenData = JSON.parse(r.stdout).deployToken;
  const tokenId = tokenData.id;
  const oldToken = tokenData.token;
  r = await runCli(['deploy-token', 'rotate', siteId, tokenId, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const rotated = JSON.parse(r.stdout).deployToken;
  assert.notEqual(rotated.token, oldToken);
  assert.equal(rotated.id, tokenId);

  r = await runCli(['deploy', rotated.token, htmlPath, '--note', 'cli draft', '--no-activate', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const deployedDraft = JSON.parse(r.stdout);
  assert.equal(deployedDraft.activated, false);
  assert.equal(deployedDraft.site.currentVersion, 1);
  assert.equal(deployedDraft.version.version, 3);
  r = await runCli(['deploy', rotated.token, htmlPath, '--note', 'cli prod', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const deployedProd = JSON.parse(r.stdout);
  assert.equal(deployedProd.activated, true);
  assert.equal(deployedProd.site.currentVersion, 4);

  // CLI analytics exposes downloads in text and JSON; CSV contains download rows.
  await fetch(`${baseUrl}/p/${created.token}/download`);
  r = await runCli(['analytics', '--days', '7', '--site', siteId, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const analytics = JSON.parse(r.stdout);
  assert.equal(analytics.totals.downloads, 1);
  assert.equal(analytics.daily[analytics.daily.length - 1].downloads, 1);
  r = await runCli(['analytics', '--days', '7', '--site', siteId], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('downloads=1'));
  r = await runCli(['analytics', '--days', '7', '--site', siteId, '--csv'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(',downloads,1'));

  r = await runCli(['delete', siteId], env, tmp);
  assert.equal(r.status, 0, r.stderr);
});