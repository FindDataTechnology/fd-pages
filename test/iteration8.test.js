import assert from 'node:assert/strict';
import test from 'node:test';

import { loadConfig } from '../src/config.js';
import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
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

async function patchSite(baseUrl, siteId, body) {
  return fetch(`${baseUrl}/v1/sites/${siteId}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify(body),
  });
}

test('site rules: redirects, custom headers, validation, protected share and clone', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const uploadRes = await uploadZip(baseUrl, {
    'index.html': '<html><head></head><body><h1>rules home</h1></body></html>',
    'new/index.html': '<html><body><h1>new target</h1></body></html>',
    'assets/app.js': 'console.log("rules")',
    '404.html': '<html><body><h1>custom not found</h1></body></html>',
  }, { name: 'rules-site' });
  assert.equal(uploadRes.status, 201);
  const site = (await uploadRes.json()).site;
  assert.deepEqual(site.redirects, []);
  assert.deepEqual(site.headers, []);

  const share = (await client.createShare(site.id, { ttlHours: 24 })).share;
  const redirects = [
    { from: '/legacy/', to: '/new', status: 301 },
    { from: '/old/*', to: '/new/:splat', status: 302 },
    { from: '/ext/*', to: 'https://example.com/docs/:splat', status: 307 },
    { from: '/default', to: '/new' },
  ];
  const headers = [
    { source: '/*', headers: { 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' } },
    {
      source: '/assets/*',
      headers: { 'Cross-Origin-Resource-Policy': 'cross-origin', 'Content-Security-Policy': "default-src 'self'" },
    },
  ];
  const patched = await client.updateSite(site.id, { redirects, headers });
  assert.equal(patched.site.redirects.length, 4);
  assert.deepEqual(patched.site.redirects[0], { from: '/legacy', to: '/new', status: 301 });
  assert.deepEqual(patched.site.redirects[3], { from: '/default', to: '/new', status: 302 });
  assert.deepEqual(patched.site.headers[0].headers, { 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
  assert.equal(patched.site.headers[1].source, '/assets/*');

  const root = `${baseUrl}/p/${share.token}`;
  let res = await fetch(`${root}/legacy?x=1`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/p/${share.token}/new?x=1`);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'same-origin');
  assert.equal(res.headers.get('cache-control'), 'no-store');

  res = await fetch(`${root}/old/a/b.js?q=1`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), `/p/${share.token}/new/a/b.js?q=1`);

  res = await fetch(`${root}/ext/my%20page`, { redirect: 'manual' });
  assert.equal(res.status, 307);
  assert.equal(res.headers.get('location'), 'https://example.com/docs/my%20page');

  res = await fetch(`${root}/default`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), `/p/${share.token}/new`);

  res = await fetch(`${root}/assets/app.js`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.equal(res.headers.get('content-security-policy'), "default-src 'self'");

  res = await fetch(`${root}/does-not-exist`);
  assert.equal(res.status, 404);
  assert.ok((await res.text()).includes('custom not found'));
  assert.equal(res.headers.get('x-frame-options'), 'DENY');

  res = await fetch(`${root}/legacy`, { method: 'HEAD', redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/p/${share.token}/new`);

  // Validation rejects unsafe / malformed rules with stable error codes.
  let r = await patchSite(baseUrl, site.id, { redirects: {} });
  await expectErrorResponse(r, 400, 'invalid_redirects');
  r = await patchSite(baseUrl, site.id, { redirects: [{ from: 'legacy', to: '/new' }] });
  await expectErrorResponse(r, 400, 'invalid_redirects');
  r = await patchSite(baseUrl, site.id, { redirects: [{ from: '/a', to: '/b' }, { from: '/a', to: '/c' }] });
  await expectErrorResponse(r, 400, 'invalid_redirects');
  r = await patchSite(baseUrl, site.id, { redirects: [{ from: '/a', to: '/b', status: 200 }] });
  await expectErrorResponse(r, 400, 'invalid_redirects');
  r = await patchSite(baseUrl, site.id, { redirects: [{ from: '/a', to: '/b/:splat' }] });
  await expectErrorResponse(r, 400, 'invalid_redirects');
  r = await patchSite(baseUrl, site.id, { redirects: [{ from: '/a', to: 'ftp://example.com' }] });
  await expectErrorResponse(r, 400, 'invalid_redirects');
  r = await patchSite(baseUrl, site.id, { redirects: [{ from: '/a', to: '//evil.example' }] });
  await expectErrorResponse(r, 400, 'invalid_redirects');
  r = await patchSite(baseUrl, site.id, { headers: {} });
  await expectErrorResponse(r, 400, 'invalid_headers');
  r = await patchSite(baseUrl, site.id, { headers: [{ source: '/*', headers: { 'Cache-Control': 'public, max-age=999' } }] });
  await expectErrorResponse(r, 400, 'invalid_headers');
  r = await patchSite(baseUrl, site.id, { headers: [{ source: '/*', headers: { 'X-Frame-Options': 'DENY\r\nX-Evil: 1' } }] });
  await expectErrorResponse(r, 400, 'invalid_headers');
  r = await patchSite(baseUrl, site.id, { headers: [{ source: 'bad', headers: { 'X-Frame-Options': 'DENY' } }] });
  await expectErrorResponse(r, 400, 'invalid_headers');

  // Rules are enforced after the protected-share unlock gate.
  const protectedShare = (await client.createShare(site.id, { ttlHours: 24, accessCode: 'secret-pass' })).share;
  res = await fetch(`${baseUrl}/p/${protectedShare.token}/legacy`, { redirect: 'manual' });
  assert.equal(res.status, 401);
  const unlockRes = await fetch(`${baseUrl}/p/${protectedShare.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'secret-pass' }),
  });
  assert.equal(unlockRes.status, 200);
  const cookie = unlockRes.headers.get('set-cookie').split(';')[0];
  res = await fetch(`${baseUrl}/p/${protectedShare.token}/legacy`, {
    headers: { Cookie: cookie },
    redirect: 'manual',
  });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/p/${protectedShare.token}/new`);

  // Clone copies redirects and headers.
  const cloned = await client.cloneSite(site.id, { name: 'rules clone' });
  assert.deepEqual(cloned.site.redirects, patched.site.redirects);
  assert.deepEqual(cloned.site.headers, patched.site.headers);
  const cloneShare = (await client.createShare(cloned.site.id, { ttlHours: 24 })).share;
  res = await fetch(`${baseUrl}/p/${cloneShare.token}/legacy`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/p/${cloneShare.token}/new`);

  // Clearing rules takes effect immediately.
  const cleared = await client.updateSite(site.id, { redirects: [], headers: [] });
  assert.deepEqual(cleared.site.redirects, []);
  assert.deepEqual(cleared.site.headers, []);
  res = await fetch(`${root}/legacy`, { redirect: 'manual' });
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('x-frame-options'), null);

  // SDK updateSite no-op still requires at least one field server-side.
  r = await patchSite(baseUrl, site.id, {});
  await expectErrorResponse(r, 400, 'empty_update');
});

test('publish preflight: structure, link checks, strict mode, SDK and audit', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const zip = makeZip({
    'index.html': '<html><head><link rel="stylesheet" href="/assets/app.css"><script src="assets/app.js"></script></head>'
      + '<body><a href="/about">About</a><a href="https://example.com/x">External</a>'
      + '<img src="missing.png"><a href="#top">Top</a><a href="mailto:a@b.com">Mail</a></body></html>',
    'about/index.html': '<html><body><a href="../">home</a></body></html>',
    'assets/app.css': 'body{}',
    'assets/app.js': 'console.log(1)',
  });
  const preflight = async (query = '', body = zip, contentType = 'application/zip') => fetch(
    `${baseUrl}/v1/sites/preflight${query}`,
    { method: 'POST', headers: { ...authHeaders, 'Content-Type': contentType }, body },
  );

  let r = await preflight();
  assert.equal(r.status, 200);
  let report = await r.json();
  assert.equal(report.ok, true);
  assert.equal(report.strict, false);
  assert.deepEqual(report.errors, []);
  assert.ok(report.warnings.some((w) => w.code === 'broken_local_link' && w.target === 'missing.png'));
  assert.deepEqual(report.links.broken, [{ file: 'index.html', target: 'missing.png' }]);
  assert.equal(report.summary.fileCount, 4);
  assert.equal(report.summary.htmlFiles, 2);
  assert.equal(report.summary.assetFiles, 2);
  assert.equal(report.summary.indexPresent, true);
  assert.equal(report.summary.brokenLinks, 1);
  assert.equal(report.summary.localLinksChecked, 5);
  assert.equal(report.summary.rootRelativeRefs, 2);
  assert.ok(report.summary.largestFile.bytes > 0);
  assert.match(report.summary.largestFile.path, /^index\.html$|^assets\//);
  assert.equal(report.upload.sha256.length, 64);
  assert.equal(report.upload.fileCount, 4);
  assert.equal(report.upload.totalBytes, report.summary.totalBytes);

  // Preflight never creates a site or share.
  assert.equal((await store.getStats()).sites, 0);
  const audit = await client.listAudit({ action: 'site.preflight', limit: 20 });
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].detail.ok, true);
  assert.equal(audit.events[0].detail.brokenLinks, 1);

  // Strict mode fails on warnings while keeping errors separate.
  r = await preflight('?strict=1');
  assert.equal(r.status, 200);
  report = await r.json();
  assert.equal(report.strict, true);
  assert.equal(report.ok, false);
  assert.deepEqual(report.errors, []);
  assert.ok(report.warnings.length >= 1);

  // Missing lowercase index.html is an error; a case-only mismatch warns.
  r = await preflight('', makeZip({ 'about.html': '<h1>no index</h1>' }));
  report = await r.json();
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.code === 'missing_index'));
  r = await preflight('', makeZip({ 'Index.html': '<h1>case</h1>' }));
  report = await r.json();
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.code === 'missing_index'));
  assert.ok(report.warnings.some((w) => w.code === 'index_case_mismatch' && w.file === 'Index.html'));

  // Single HTML preflight via SDK.
  const htmlReport = await client.preflightHtml('<html><body><img src="nope.png"></body></html>');
  assert.equal(htmlReport.ok, true);
  assert.equal(htmlReport.summary.indexPresent, true);
  assert.equal(htmlReport.summary.brokenLinks, 1);
  const strictHtml = await client.preflightHtml('<html><body><img src="nope.png"></body></html>', { strict: true });
  assert.equal(strictHtml.ok, false);
});

test('traffic analytics: visitors, paths, referrers, CSV export and GC retention', async (t) => {
  const { baseUrl, store, app } = await startTestServer(t, { analyticsRetentionDays: 0 });
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const uploadRes = await uploadZip(baseUrl, {
    'index.html': '<html><body><h1>analytics</h1></body></html>',
    'about/index.html': '<html><body><h1>about</h1></body></html>',
    'style.css': 'body { color: #222; }',
  }, { name: 'analytics-site' });
  const site = (await uploadRes.json()).site;
  const share = (await client.createShare(site.id, { ttlHours: 24 })).share;
  const root = `${baseUrl}/p/${share.token}/`;

  await fetch(root, { headers: { 'User-Agent': 'ua-alpha' } });
  await fetch(root, { headers: { 'User-Agent': 'ua-alpha' } });
  await fetch(root, { headers: { 'User-Agent': 'ua-beta' } });
  await fetch(`${root}about?utm=1`, {
    headers: { 'User-Agent': 'ua-gamma', Referer: 'https://www.google.com/search?q=erp' },
  });
  await fetch(`${root}about`, {
    headers: { 'User-Agent': 'ua-gamma', Referer: `${baseUrl}/p/${share.token}/` },
  });
  // HEAD, QR and non-HTML assets do not count as page views.
  await fetch(root, { method: 'HEAD', headers: { 'User-Agent': 'ua-new' } });
  await fetch(`${baseUrl}/p/${share.token}/qr.svg`);
  await fetch(`${root}style.css`);

  const overview = await client.getAnalyticsOverview({ days: 7, siteId: site.id });
  assert.equal(overview.totals.views, 5);
  assert.equal(overview.totals.uniqueVisitors, 3);
  assert.equal(overview.daily.length, 7);
  const today = new Date().toISOString().slice(0, 10);
  assert.deepEqual(overview.daily[overview.daily.length - 1], { day: today, views: 5, visitors: 3, downloads: 0 });
  assert.deepEqual(overview.topPaths, [{ path: '/', views: 3 }, { path: '/about', views: 2 }]);
  assert.deepEqual(overview.topReferrers, [
    { referrer: 'direct', views: 3 },
    { referrer: 'internal', views: 1 },
    { referrer: 'www.google.com', views: 1 },
  ]);

  const byShare = await client.getAnalyticsOverview({ days: 7, shareId: share.id, limit: 1 });
  assert.equal(byShare.totals.views, 5);
  assert.equal(byShare.totals.uniqueVisitors, 3);
  assert.equal(byShare.topPaths.length, 1);
  const otherShare = await client.getAnalyticsOverview({ days: 7, shareId: 'sh_missing' });
  assert.equal(otherShare.totals.views, 0);
  assert.equal(otherShare.totals.uniqueVisitors, 0);
  assert.deepEqual(otherShare.topPaths, []);

  const csv = await client.exportAnalyticsCsv({ days: 7, siteId: site.id });
  assert.ok(csv.startsWith('section,period,dimension,value\n'));
  assert.ok(csv.includes(`summary,${overview.range.from}..${overview.range.to},views,5`));
  assert.ok(csv.includes(`summary,${overview.range.from}..${overview.range.to},unique_visitors,3`));
  assert.ok(csv.includes(`path,${overview.range.from}..${overview.range.to},/,3`));
  assert.ok(csv.includes(`referrer,${overview.range.from}..${overview.range.to},www.google.com,1`));

  let r = await fetch(`${baseUrl}/v1/analytics/export?days=7&site_id=${site.id}`, { headers: authHeaders });
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('content-type').startsWith('text/csv'));
  assert.match(r.headers.get('content-disposition'), /^attachment; filename="fd-pages-analytics-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.ok((await r.text()).includes('summary,'));
  r = await fetch(`${baseUrl}/v1/analytics/export?format=json`, { headers: authHeaders });
  await expectErrorResponse(r, 400, 'invalid_format');

  // GC prunes detailed analytics rows older than retention cutoff.
  const oldDay = '2000-01-01';
  for (const map of [store.pathDaily, store.referrerDaily, store.dailyVisitors]) {
    for (const [key, row] of [...map.entries()]) {
      map.delete(key);
      row.day = oldDay;
      const parts = key.split('\u0000');
      parts[1] = oldDay;
      map.set(parts.join('\u0000'), row);
    }
  }
  const gcResult = await app.gc.runOnce(new Date());
  assert.equal(gcResult.analyticsRowsDeleted, 8);
  const after = await client.getAnalyticsOverview({ days: 7, siteId: site.id });
  assert.equal(after.totals.views, 5); // daily share views are separate from detailed traffic
  assert.equal(after.totals.uniqueVisitors, 0);
  assert.deepEqual(after.topPaths, []);
  assert.deepEqual(after.topReferrers, []);
  const gcAudit = await client.listAudit({ action: 'gc.analytics', limit: 10 });
  assert.equal(gcAudit.events.length, 1);
  assert.equal(gcAudit.events[0].detail.paths, 2);
  assert.equal(gcAudit.events[0].detail.referrers, 3);
  assert.equal(gcAudit.events[0].detail.visitors, 3);
});

test('version diff: added, removed, changed, unchanged and validation', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const v1Entries = {
    'index.html': Buffer.from('<h1>diff v1</h1>'),
    'old.txt': Buffer.from('old file'),
    'assets/app.js': Buffer.from('console.log("same")'),
  };
  const v2Entries = {
    'index.html': Buffer.from('<h1>diff v2 changed</h1>'),
    'new.txt': Buffer.from('new file'),
    'assets/app.js': Buffer.from('console.log("same")'),
  };
  const uploadRes = await uploadZip(baseUrl, v1Entries, { name: 'diff-site' });
  assert.equal(uploadRes.status, 201);
  const site = (await uploadRes.json()).site;

  let r = await fetch(`${baseUrl}/v1/sites/${site.id}/versions?note=v2`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: makeZip(v2Entries),
  });
  assert.equal(r.status, 201);
  const v2 = await r.json();
  assert.equal(v2.site.currentVersion, 2);

  const diff = await client.diffVersions(site.id, { from: 1, to: 2 });
  assert.equal(diff.siteId, site.id);
  assert.equal(diff.from.version, 1);
  assert.equal(diff.to.version, 2);
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.summary.removed, 1);
  assert.equal(diff.summary.changed, 1);
  assert.equal(diff.summary.unchanged, 1);
  const fromBytes = v1Entries['index.html'].length + v1Entries['old.txt'].length + v1Entries['assets/app.js'].length;
  const toBytes = v2Entries['index.html'].length + v2Entries['new.txt'].length + v2Entries['assets/app.js'].length;
  assert.equal(diff.summary.fromTotalBytes, fromBytes);
  assert.equal(diff.summary.toTotalBytes, toBytes);
  assert.equal(diff.summary.totalDeltaBytes, toBytes - fromBytes);
  assert.deepEqual(diff.added.map((f) => f.path), ['new.txt']);
  assert.deepEqual(diff.removed.map((f) => f.path), ['old.txt']);
  assert.deepEqual(diff.changed.map((f) => f.path), ['index.html']);
  const changed = diff.changed[0];
  assert.equal(changed.fromBytes, v1Entries['index.html'].length);
  assert.equal(changed.toBytes, v2Entries['index.html'].length);
  assert.match(changed.fromSha256, /^[a-f0-9]{64}$/);
  assert.match(changed.toSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(changed.fromSha256, changed.toSha256);
  assert.equal(diff.truncated, false);

  await expectApiError(client.diffVersions(site.id, { from: 'abc', to: 2 }), 400, 'invalid_version');
  await expectApiError(client.diffVersions(site.id, { from: 1, to: 0 }), 400, 'invalid_version');
  await expectApiError(client.diffVersions(site.id, { from: 1, to: 9 }), 404, 'version_not_found');
  await expectApiError(client.diffVersions('sit_missing', { from: 1, to: 2 }), 404, 'site_not_found');
});

test('v0.8 meta, limits, config env and stats', async (t) => {
  const { baseUrl } = await startTestServer(t, { analyticsRetentionDays: 45 });
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const meta = await client.meta();
  assert.equal(meta.version, '0.17.0');
  for (const cap of [
    'sites.redirects',
    'sites.headers',
    'sites.preflight',
    'sites.version_diff',
    'analytics.traffic',
    'analytics.export',
  ]) {
    assert.ok(meta.capabilities.includes(cap), `meta capabilities include ${cap}`);
  }
  assert.equal(meta.limits.maxRedirects, 100);
  assert.equal(meta.limits.maxHeaderRules, 20);
  assert.equal(meta.limits.analyticsRetentionDays, 45);
  const stats = await client.stats();
  assert.equal(stats.gc.analyticsRetentionDays, 45);

  const cfg = loadConfig({
    DATABASE_URL: 'postgres://unused',
    PAGES_API_TOKEN: 'token',
    PAGES_ANALYTICS_RETENTION_DAYS: '30',
  });
  assert.equal(cfg.analyticsRetentionDays, 30);
  assert.equal(cfg.version, '0.17.0');
  const cfgDefault = loadConfig({ DATABASE_URL: 'postgres://unused', PAGES_API_TOKEN: 'token' });
  assert.equal(cfgDefault.analyticsRetentionDays, 90);
});