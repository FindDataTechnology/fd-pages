import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
import { extractZip } from '../src/zip.js';
import { makeZip, startTestServer, TEST_TOKEN, uploadZip } from './helpers.js';

const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}` };
const jsonHeaders = { ...authHeaders, 'Content-Type': 'application/json' };

async function createShare(baseUrl, siteId, body = {}) {
  const res = await fetch(`${baseUrl}/v1/sites/${siteId}/shares`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(body),
  });
  return { res, body: await res.json() };
}

async function uploadAndSite(baseUrl, entries, opts = {}) {
  const res = await uploadZip(baseUrl, entries, opts);
  assert.equal(res.status, 201);
  return (await res.json()).site;
}

test('share slug aliases serve under /p/<slug>/ with validation, rename and clear', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const entries = {
    'index.html': '<html><head><link rel="stylesheet" href="/style.css"></head><body><h1>slug site</h1></body></html>',
    'style.css': 'h1 { color: #224466; }',
    '404.html': '<html><body>custom missing</body></html>',
  };
  const site = await uploadAndSite(baseUrl, entries, { name: 'slug-site' });

  const invalidSlugs = ['ab', 'UPPER', 'under_score', '-lead', 'trail-', 'a'.repeat(49), 'has space'];
  for (const slug of invalidSlugs) {
    const bad = await createShare(baseUrl, site.id, { ttl_hours: 24, slug });
    assert.equal(bad.res.status, 400, `slug ${JSON.stringify(slug)} should be rejected`);
    assert.equal(bad.body.error.code, 'invalid_slug');
  }
  const badType = await createShare(baseUrl, site.id, { ttl_hours: 24, slug: 123 });
  assert.equal(badType.res.status, 400);
  assert.equal(badType.body.error.code, 'invalid_slug');

  const created = await createShare(baseUrl, site.id, { ttl_hours: 24, slug: 'erp-demo', label: 'ERP Demo' });
  assert.equal(created.res.status, 201);
  const share = created.body.share;
  assert.equal(share.slug, 'erp-demo');
  assert.equal(share.url, 'https://pages.finddatatech.cloud/p/erp-demo/');
  assert.match(share.token, /^[A-Za-z0-9_-]{32}$/);
  assert.equal((await createShare(baseUrl, site.id, { slug: null })).body.share.slug, null);
  const other = await createShare(baseUrl, site.id, { ttl_hours: 24, slug: 'second-slug', label: 'Second' });
  assert.equal(other.res.status, 201);
  const share2 = other.body.share;

  // Duplicate slug on create and update.
  const dupCreate = await createShare(baseUrl, site.id, { ttl_hours: 24, slug: 'erp-demo' });
  assert.equal(dupCreate.res.status, 409);
  assert.equal(dupCreate.body.error.code, 'slug_taken');
  const dupPatch = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share2.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ slug: 'erp-demo' }),
  });
  assert.equal(dupPatch.status, 409);
  assert.equal((await dupPatch.json()).error.code, 'slug_taken');

  // Public slug page, rewritten root-relative asset URLs and badge report token.
  let r = await fetch(`${baseUrl}/p/erp-demo/`);
  assert.equal(r.status, 200);
  let html = await r.text();
  assert.match(html, /slug site/);
  assert.ok(html.includes('/p/erp-demo/style.css'));
  assert.ok(html.includes(`/report?token=${encodeURIComponent(share.token)}`));
  r = await fetch(`${baseUrl}/p/erp-demo/style.css`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /#224466/);
  // Token path remains a valid fallback alias for the same share.
  r = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /slug site/);
  assert.equal((await fetch(`${baseUrl}/p/no-such-slug/`)).status, 404);

  // PATCH rename: old slug stops working immediately, new slug works.
  let patch = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share2.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ slug: 'third-slug' }),
  });
  assert.equal(patch.status, 200);
  let patched = (await patch.json()).share;
  assert.equal(patched.slug, 'third-slug');
  assert.equal(patched.url, 'https://pages.finddatatech.cloud/p/third-slug/');
  assert.equal((await fetch(`${baseUrl}/p/second-slug/`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/p/third-slug/`)).status, 200);
  // Same slug in PATCH is a no-op, not a conflict.
  patch = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share2.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ slug: 'third-slug', label: 'Third' }),
  });
  assert.equal(patch.status, 200);
  assert.equal((await patch.json()).share.slug, 'third-slug');

  // Clearing slug via empty string returns to the token URL.
  patch = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share2.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ slug: '' }),
  });
  assert.equal(patch.status, 200);
  patched = (await patch.json()).share;
  assert.equal(patched.slug, null);
  assert.equal(patched.url, `https://pages.finddatatech.cloud/p/${share2.token}/`);
  assert.equal((await fetch(`${baseUrl}/p/third-slug/`)).status, 404);

  // Invalid PATCH slug rejected.
  patch = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share2.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ slug: 'Bad Slug' }),
  });
  assert.equal(patch.status, 400);
  assert.equal((await patch.json()).error.code, 'invalid_slug');

  // SDK publish supports slug; a duplicate slug fails before ingesting a site.
  const pages = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const publishZip = makeZip({ 'index.html': '<html><body>sdk slug</body></html>' });
  const published = await pages.publish(publishZip, { name: 'sdk-slug-site', slug: 'sdk-publish-slug' });
  assert.equal(published.share.slug, 'sdk-publish-slug');
  assert.equal(published.share.url, 'https://pages.finddatatech.cloud/p/sdk-publish-slug/');
  assert.equal((await fetch(`${baseUrl}/p/sdk-publish-slug/`)).status, 200);
  const sitesBefore = (await pages.listSites()).sites.length;
  let err = null;
  try {
    await pages.publish(publishZip, { name: 'dup-slug-site', slug: 'sdk-publish-slug' });
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof PagesApiError && err.status === 409 && err.code === 'slug_taken');
  assert.equal((await pages.listSites()).sites.length, sitesBefore);

  // Deleting the site removes slug resolution too.
  await pages.deleteSite(site.id);
  assert.equal((await fetch(`${baseUrl}/p/erp-demo/`)).status, 404);
  assert.equal(await store.getShareBySlug('erp-demo'), null);
});

test('slug shares keep access code, max_views, Range and report resolution working', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const entries = {
    'index.html': '<html><body><h1>protected slug</h1></body></html>',
    'media.bin': Buffer.from('0123456789'),
  };
  const site = await uploadAndSite(baseUrl, entries, { name: 'protected-slug' });
  const created = await createShare(baseUrl, site.id, {
    ttl_hours: 24,
    slug: 'secret-demo',
    access_code: '2468',
    max_views: 2,
    label: 'Secret',
  });
  assert.equal(created.res.status, 201);
  const share = created.body.share;
  assert.equal(share.slug, 'secret-demo');
  assert.equal(share.hasAccessCode, true);
  assert.equal(share.maxViews, 2);

  let r = await fetch(`${baseUrl}/p/secret-demo/`);
  assert.equal(r.status, 401);
  let html = await r.text();
  assert.ok(html.includes('action="/p/secret-demo/unlock"'));

  r = await fetch(`${baseUrl}/p/secret-demo/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: '0000' }),
  });
  assert.equal(r.status, 401);
  assert.equal((await r.json()).error.code, 'invalid_access_code');

  r = await fetch(`${baseUrl}/p/secret-demo/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: '2468' }),
  });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.share.slug, 'secret-demo');
  assert.equal(body.share.token, undefined);
  const setCookie = r.headers.getSetCookie().find((c) => c.startsWith('fd_pages_unlock='));
  assert.ok(setCookie);
  assert.match(setCookie, /Path=\/p\/secret-demo(?:;|$)/);
  const cookie = setCookie.split(';')[0];

  r = await fetch(`${baseUrl}/p/secret-demo/`, { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /protected slug/);
  r = await fetch(`${baseUrl}/p/secret-demo/`, { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  await r.text();
  // max_views is shared across slug/token aliases.
  r = await fetch(`${baseUrl}/p/secret-demo/`, { headers: { Cookie: cookie } });
  assert.equal(r.status, 410);
  await r.text();
  r = await fetch(`${baseUrl}/p/${share.token}/`, { headers: { Cookie: cookie } });
  assert.equal(r.status, 410);

  // Static assets still work at the limit, including Range under the slug path.
  r = await fetch(`${baseUrl}/p/secret-demo/media.bin`, {
    headers: { Cookie: cookie, Range: 'bytes=2-4' },
  });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await r.text(), '234');

  // Lock clear-cookie path matches the slug path.
  r = await fetch(`${baseUrl}/p/secret-demo/lock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
  });
  assert.equal(r.status, 200);
  const clearCookie = r.headers.getSetCookie().find((c) => c.startsWith('fd_pages_unlock='));
  assert.match(clearCookie, /Path=\/p\/secret-demo(?:;|$)/);
  assert.match(clearCookie, /Max-Age=0/);

  // Report submitted with the slug still maps to the site.
  r = await fetch(`${baseUrl}/v1/reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'secret-demo', reason: 'slug report' }),
  });
  assert.equal(r.status, 201);
  const reportId = (await r.json()).report.id;
  const report = await (await fetch(`${baseUrl}/v1/reports/${reportId}`, { headers: authHeaders })).json();
  assert.equal(report.report.siteId, site.id);

  // Token-specific unlock page uses the requested identifier in form action & cookie path.
  r = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(r.status, 401);
  assert.ok((await r.text()).includes(`action="/p/${share.token}/unlock"`));
});

test('global shares q search matches metadata case-insensitively and escapes LIKE wildcards', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const pages = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const siteA = await uploadAndSite(baseUrl, { 'index.html': '<html><body>A</body></html>' }, { name: 'Alpha ERP' });
  const siteB = await uploadAndSite(baseUrl, { 'index.html': '<html><body>B</body></html>' }, { name: 'Beta Docs' });
  await fetch(`${baseUrl}/v1/sites/${siteA.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ owner: 'tenant-search', projectId: 'prj-search', taskId: 'task-1', source: 'wanxing' }),
  });
  await fetch(`${baseUrl}/v1/sites/${siteB.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ owner: 'tenant-other', projectId: 'prj-docs', taskId: 'task-2', source: 'facet' }),
  });
  const a1 = (await createShare(baseUrl, siteA.id, { ttl_hours: 24, slug: 'erp-shop-one', label: '客户 A 预览' })).body.share;
  const a2 = (await createShare(baseUrl, siteA.id, { ttl_hours: 24, slug: 'landing-page', label: 'Spring Campaign' })).body.share;
  const b1 = (await createShare(baseUrl, siteB.id, { ttl_hours: 24, slug: 'beta-docs', label: 'Docs' })).body.share;

  // Record one view on a1 so share analytics exposes the slug.
  assert.equal((await fetch(`${baseUrl}/p/erp-shop-one/`)).status, 200);

  const search = async (params) => (await pages.listShares(params));
  assert.deepEqual((await search({ q: 'erp-shop' })).shares.map((s) => s.id), [a1.id]);
  const alpha = await search({ q: 'alpha' });
  assert.equal(alpha.total, 2);
  assert.deepEqual(alpha.shares.map((s) => s.id).sort(), [a1.id, a2.id].sort());
  assert.equal(alpha.shares[0].site.name, 'Alpha ERP');
  assert.deepEqual((await search({ q: 'tenant-other' })).shares.map((s) => s.id), [b1.id]);
  assert.deepEqual((await search({ q: 'beta-docs' })).shares.map((s) => s.id), [b1.id]);
  assert.deepEqual((await search({ q: 'SPRING' })).shares.map((s) => s.id), [a2.id]);
  assert.deepEqual((await search({ q: 'prj-docs' })).shares.map((s) => s.id), [b1.id]);
  assert.deepEqual((await search({ q: 'facet' })).shares.map((s) => s.id), [b1.id]);
  assert.equal((await search({ q: '%' })).total, 0);
  assert.equal((await search({ q: '_nomatch_' })).total, 0);
  assert.equal((await search({ q: 'no-such-share-xyz' })).total, 0);
  // Combined filters + pagination.
  const combined = await search({ q: 'alpha', owner: 'tenant-search', limit: 1, offset: 0 });
  assert.equal(combined.total, 2);
  assert.equal(combined.shares.length, 1);
  assert.equal(combined.limit, 1);
  assert.equal((await search({ q: 'erp-shop', status: 'revoked' })).total, 0);
  // Escaped wildcards also work in the store directly.
  const direct = await store.listAllShares({ q: 'erp-shop' });
  assert.equal(direct.total, 1);
  assert.equal(direct.rows[0].slug, 'erp-shop-one');

  // Share analytics includes the slug.
  const analytics = await pages.getShareAnalytics({ days: 7, siteId: siteA.id });
  const row = analytics.shares.find((s) => s.shareId === a1.id);
  assert.equal(row.slug, 'erp-shop-one');
  assert.equal(row.views, 1);
});

test('batch share revoke and renew report per-item results and audit entries', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const pages = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const site = await uploadAndSite(baseUrl, { 'index.html': '<html><body>batch</body></html>' }, { name: 'batch-site' });
  const make = async (label, slug) => {
    const { res, body } = await createShare(baseUrl, site.id, { ttl_hours: 24, label, slug });
    assert.equal(res.status, 201);
    return body.share;
  };
  const a = await make('Batch A', 'batch-a');
  const b = await make('Batch B', 'batch-b');
  const c = await make('Batch C', 'batch-c');

  // Batch revoke: duplicate id deduped, missing id reported, already-revoked reported.
  let res = await pages.batchShares({ action: 'revoke', shareIds: [a.id, b.id, a.id, 'sh_missing_xyz'] });
  assert.equal(res.action, 'revoke');
  assert.equal(res.total, 3);
  assert.equal(res.succeeded, 2);
  assert.equal(res.failed, 1);
  assert.deepEqual(res.results, [
    { shareId: a.id, ok: true },
    { shareId: b.id, ok: true },
    { shareId: 'sh_missing_xyz', ok: false, code: 'share_not_found' },
  ]);
  res = await pages.batchShares({ action: 'revoke', shareIds: [a.id] });
  assert.equal(res.succeeded, 0);
  assert.equal(res.failed, 1);
  assert.equal(res.results[0].code, 'already_revoked');
  assert.equal((await fetch(`${baseUrl}/p/batch-a/`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/p/batch-b/`)).status, 404);

  // Batch renew: active and expired shares are renewed, revoked/missing fail.
  const active = await make('Batch Active', 'batch-active');
  const expired = await make('Batch Expired', 'batch-expired');
  const revoked = await make('Batch Revoked', 'batch-revoked');
  await store.updateShare(site.id, expired.id, { expiresAt: new Date(Date.now() - 60_000) });
  await pages.revokeShare(site.id, revoked.id);
  const before = Date.now();
  res = await pages.batchShares({
    action: 'renew',
    shareIds: [active.id, expired.id, revoked.id, 'sh_missing_xyz'],
    ttlHours: 48,
  });
  const after = Date.now();
  assert.equal(res.action, 'renew');
  assert.equal(res.total, 4);
  assert.equal(res.succeeded, 2);
  assert.equal(res.failed, 2);
  const byId = new Map(res.results.map((r) => [r.shareId, r]));
  assert.equal(byId.get(active.id).ok, true);
  assert.ok(byId.get(active.id).share.expiresAt);
  const activeExp = new Date(byId.get(active.id).share.expiresAt).getTime();
  assert.ok(activeExp >= before + 48 * 3600_000 - 1000 && activeExp <= after + 48 * 3600_000 + 1000);
  assert.equal(byId.get(expired.id).ok, true);
  assert.ok(new Date(byId.get(expired.id).share.expiresAt).getTime() > Date.now());
  assert.equal(byId.get(revoked.id).ok, false);
  assert.equal(byId.get(revoked.id).code, 'share_revoked');
  assert.equal(byId.get('sh_missing_xyz').code, 'share_not_found');
  assert.equal((await fetch(`${baseUrl}/p/batch-expired/`)).status, 200);

  // Audit trail includes per-item events with batch flag and a summary event.
  const audit = await pages.listAudit({ action: 'shares.batch', limit: 10 });
  const batchEvents = audit.events || [];
  assert.ok(batchEvents.length >= 2);
  assert.equal(batchEvents[0].detail.succeeded, 2);
  const revokeAudit = await pages.listAudit({ action: 'share.revoke', limit: 20 });
  assert.ok(revokeAudit.events.some((e) => e.subjectId === a.id && e.detail.batch === true));
  const updateAudit = await pages.listAudit({ action: 'share.update', limit: 20 });
  assert.ok(updateAudit.events.some((e) => e.subjectId === active.id && e.detail.ttlHours === 48 && e.detail.batch === true));

  // Validation.
  const bad = async (body) => {
    const r = await fetch(`${baseUrl}/v1/shares/batch`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  assert.equal((await bad({ action: 'delete', share_ids: [a.id] })).body.error.code, 'invalid_action');
  assert.equal((await bad({ action: 'revoke' })).body.error.code, 'invalid_share_ids');
  assert.equal((await bad({ action: 'revoke', share_ids: [] })).body.error.code, 'invalid_share_ids');
  assert.equal((await bad({ action: 'revoke', share_ids: 'sh_x' })).body.error.code, 'invalid_share_ids');
  assert.equal((await bad({ action: 'revoke', share_ids: [123] })).body.error.code, 'invalid_share_ids');
  assert.equal((await bad({ action: 'revoke', share_ids: ['bad id!'] })).body.error.code, 'invalid_share_ids');
  assert.equal((await bad({ action: 'renew', share_ids: [active.id] })).body.error.code, 'invalid_ttl');
  assert.equal((await bad({ action: 'renew', share_ids: [active.id], ttl_hours: 0 })).body.error.code, 'invalid_ttl');
  assert.equal((await bad({ action: 'renew', share_ids: [active.id], ttl_hours: 5000 })).body.error.code, 'invalid_ttl');
  const tooMany = Array.from({ length: 101 }, (_, i) => `sh_${String(i).padStart(4, '0')}`);
  assert.equal((await bad({ action: 'revoke', share_ids: tooMany })).body.error.code, 'invalid_share_ids');
  assert.equal(c.slug, 'batch-c');
});

test('site export returns stored zip for chosen version, supports SDK, and meta exposes capabilities', async (t) => {
  const { baseUrl, store, dir } = await startTestServer(t);
  const pages = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const entriesV1 = {
    'index.html': '<html><body>export v1</body></html>',
    'assets/app.js': 'console.log("v1");',
  };
  const site = await uploadAndSite(baseUrl, entriesV1, { name: 'Export Demo' });

  const raw = await fetch(`${baseUrl}/v1/sites/${site.id}/export`, { headers: authHeaders });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get('content-type'), 'application/zip');
  assert.equal(raw.headers.get('content-disposition'), 'attachment; filename="Export_Demo-v1.zip"');
  const buffer = Buffer.from(await raw.arrayBuffer());
  assert.equal(buffer.subarray(0, 4).toString('hex'), '504b0304');

  const verifyZip = async (buf, expected) => {
    const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-export-test-'));
    t.after(() => fsp.rm(work, { recursive: true, force: true }));
    const zipPath = path.join(work, 'out.zip');
    await fsp.writeFile(zipPath, buf);
    const extracted = await extractZip(zipPath, {
      workRoot: work,
      limits: { maxFileBytes: 25 * 1024 * 1024, maxFiles: 2000, maxSiteBytes: 100 * 1024 * 1024 },
    });
    for (const [rel, content] of Object.entries(expected)) {
      const actual = await fsp.readFile(path.join(extracted.stageDir, ...rel.split('/')));
      assert.equal(actual.toString('utf8'), content, `exported ${rel} should match`);
    }
  };
  await verifyZip(buffer, entriesV1);

  const v2Entries = {
    'index.html': '<html><body>export v2</body></html>',
    'nested/deep/file.txt': 'deep content',
  };
  const up2 = await pages.uploadVersion(site.id, makeZip(v2Entries), { note: 'v2' });
  assert.equal(up2.site ? up2.site.currentVersion : up2.version, 2);

  const latest = await pages.exportSite(site.id);
  assert.equal(Buffer.isBuffer(latest), true);
  await verifyZip(latest, v2Entries);
  const v1 = await pages.exportSite(site.id, { version: 1 });
  await verifyZip(v1, entriesV1);

  const rawLatest = await fetch(`${baseUrl}/v1/sites/${site.id}/export`, { headers: authHeaders });
  assert.equal(rawLatest.headers.get('content-disposition'), 'attachment; filename="Export_Demo-v2.zip"');

  // Legacy flat site (currentVersion=0) export also works.
  const legacy = await store.createSite({
    id: 'sit_legacy_export',
    name: 'Legacy Flat',
    sha256: 'a'.repeat(64),
    fileCount: 1,
    totalBytes: 5,
    currentVersion: 0,
  });
  await fsp.mkdir(path.join(dir, 'sites', legacy.id), { recursive: true });
  await fsp.writeFile(path.join(dir, 'sites', legacy.id, 'index.html'), 'legacy body');
  const legacyBuf = await pages.exportSite(legacy.id);
  await verifyZip(legacyBuf, { 'index.html': 'legacy body' });
  const legacyRaw = await fetch(`${baseUrl}/v1/sites/${legacy.id}/export`, { headers: authHeaders });
  assert.equal(legacyRaw.headers.get('content-disposition'), 'attachment; filename="Legacy_Flat.zip"');

  // Export errors.
  let err = null;
  try {
    await pages.exportSite(site.id, { version: 99 });
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof PagesApiError && err.status === 404 && err.code === 'version_not_found');
  for (const badVersion of ['0', 'abc', '-1']) {
    const r = await fetch(`${baseUrl}/v1/sites/${site.id}/export?version=${badVersion}`, { headers: authHeaders });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, 'invalid_version');
  }
  err = null;
  try {
    await pages.exportSite('sit_missing_xyz');
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof PagesApiError && err.status === 404 && err.code === 'site_not_found');

  // Audit records exports for both sites.
  const auditV1 = await pages.listAudit({ action: 'site.export', subjectId: site.id, limit: 10 });
  assert.ok((auditV1.events || []).length >= 1);
  assert.ok(auditV1.events.some((e) => e.detail.version === 1 && e.detail.fileCount === 2));
  assert.ok(auditV1.events.some((e) => e.detail.version === 2 && e.detail.fileCount === 2));
  const auditLegacy = await pages.listAudit({ action: 'site.export', subjectId: legacy.id, limit: 10 });
  assert.equal((auditLegacy.events || [])[0].detail.fileCount, 1);

  // Meta endpoint (auth required) and SDK meta().
  assert.equal((await fetch(`${baseUrl}/v1/meta`)).status, 401);
  const meta = await pages.meta();
  assert.equal(meta.name, 'fd-pages');
  assert.equal(meta.version, '0.18.0');
  assert.ok(meta.capabilities.includes('shares.slug'));
  assert.ok(meta.capabilities.includes('sites.export'));
  assert.ok(meta.capabilities.includes('shares.batch'));
  assert.ok(meta.capabilities.includes('shares.search'));
  assert.equal(typeof meta.limits.maxSiteBytes, 'number');
});