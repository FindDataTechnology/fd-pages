import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { createSiteWithShare, makeZip, startTestServer, TEST_TOKEN, uploadZip } from './helpers.js';

const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}` };

test('health, root, robots and report page respond publicly', async (t) => {
  const { baseUrl } = await startTestServer(t);

  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.service, 'fd-pages');

  const robots = await fetch(`${baseUrl}/robots.txt`);
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Disallow: \//);

  const root = await fetch(`${baseUrl}/`);
  assert.equal(root.status, 200);
  assert.match(await root.text(), /fd-pages/);

  const report = await fetch(`${baseUrl}/report?token=abc`);
  assert.equal(report.status, 200);
  assert.match(await report.text(), /举报此页面/);
});

test('management API requires a valid bearer token', async (t) => {
  const { baseUrl } = await startTestServer(t);

  const noAuth = await fetch(`${baseUrl}/v1/sites`);
  assert.equal(noAuth.status, 401);
  assert.equal((await noAuth.json()).error.code, 'unauthorized');

  const wrong = await fetch(`${baseUrl}/v1/sites`, { headers: { Authorization: 'Bearer nope' } });
  assert.equal(wrong.status, 401);

  const noAuthReport = await fetch(`${baseUrl}/v1/reports`);
  assert.equal(noAuthReport.status, 401);
});

test('upload requires zip content type', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const res = await fetch(`${baseUrl}/v1/sites?name=x`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });
  assert.equal(res.status, 415);
  assert.equal((await res.json()).error.code, 'unsupported_media_type');
});

test('upload, share and serve a site with clean URLs, headers, badge and 404 page', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const { site, share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<!doctype html><html><body><h1>Hello fd-pages</h1></body></html>',
    'about.html': '<html><body>About page</body></html>',
    'app.js': 'console.log("app");',
    'assets/style.css': 'body{color:red}',
    '404.html': '<html><body>Custom missing page</body></html>',
  }, { ttlHours: 12 });

  assert.equal(site.name, 'demo');
  assert.equal(site.fileCount, 5);
  assert.ok(site.totalBytes > 0);
  assert.match(site.sha256, /^[0-9a-f]{64}$/);
  assert.match(share.token, /^[A-Za-z0-9_-]{20,}$/);
  assert.equal(share.url, `https://pages.finddatatech.cloud/p/${share.token}/`);
  assert.equal(share.viewCount, 0);

  const page = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const html = await page.text();
  assert.match(html, /Hello fd-pages/);
  assert.match(html, /id="fd-pages-badge"/);
  assert.match(html, new RegExp(`/report\\?token=${share.token}`));
  assert.match(html, /AI 辅助创建/);

  // /p/<token> without trailing slash also serves the site
  const noSlash = await fetch(`${baseUrl}/p/${share.token}`);
  assert.equal(noSlash.status, 200);
  assert.match(await noSlash.text(), /Hello fd-pages/);

  const js = await fetch(`${baseUrl}/p/${share.token}/app.js`);
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(await js.text(), 'console.log("app");');

  const css = await fetch(`${baseUrl}/p/${share.token}/assets/style.css`);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');

  const clean = await fetch(`${baseUrl}/p/${share.token}/about`);
  assert.equal(clean.status, 200);
  assert.match(await clean.text(), /About page/);

  const missing = await fetch(`${baseUrl}/p/${share.token}/no-such-page`);
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /Custom missing page/);

  const etag = page.headers.get('etag');
  assert.ok(etag);
  const notModified = await fetch(`${baseUrl}/p/${share.token}/`, { headers: { 'If-None-Match': etag } });
  assert.equal(notModified.status, 304);

  const head = await fetch(`${baseUrl}/p/${share.token}/app.js`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String('console.log("app");'.length));
  assert.equal(await head.text(), '');

  const post = await fetch(`${baseUrl}/p/${share.token}/`, { method: 'POST' });
  assert.equal(post.status, 405);

  const storedShare = await store.getShareByToken(share.token);
  assert.equal(storedShare.viewCount, 3); // three HTML document views above
  assert.ok(storedShare.lastViewedAt);

  const list = await fetch(`${baseUrl}/v1/sites`, { headers: authHeaders });
  assert.equal(list.status, 200);
  const listBody = await list.json();
  assert.equal(listBody.sites.length, 1);
  assert.equal(listBody.sites[0].shares.length, 1);
  assert.equal(listBody.sites[0].shares[0].url, share.url);
});

test('a single wrapping top-level directory is unwrapped', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const { share } = await createSiteWithShare(t, baseUrl, {
    'dist/index.html': '<html><body>wrapped site</body></html>',
    'dist/assets/main.js': 'window.ok = true;',
  });
  const page = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /wrapped site/);
  const asset = await fetch(`${baseUrl}/p/${share.token}/assets/main.js`);
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), 'window.ok = true;');
});

test('zip-slip paths and absolute paths are rejected', async (t) => {
  const { baseUrl, dir } = await startTestServer(t);
  const evil = await uploadZip(baseUrl, {
    'index.html': '<html><body>ok</body></html>',
    '../escape.txt': 'pwned',
  });
  assert.equal(evil.status, 400);
  assert.equal((await evil.json()).error.code, 'bad_entry');

  const absolute = await uploadZip(baseUrl, {
    '/etc/evil.txt': 'pwned',
  });
  assert.equal(absolute.status, 400);

  const win = await uploadZip(baseUrl, {
    'C:\\evil.txt': 'pwned',
  });
  assert.equal(win.status, 400);

  const sitesDir = path.join(dir, 'sites');
  const entries = await fsp.readdir(sitesDir).catch(() => []);
  assert.deepEqual(entries, []);
});

test('invalid, empty and oversized bundles are rejected', async (t) => {
  const { baseUrl } = await startTestServer(t);

  const notZip = await fetch(`${baseUrl}/v1/sites`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: Buffer.from('definitely not a zip'),
  });
  assert.equal(notZip.status, 400);
  assert.equal((await notZip.json()).error.code, 'invalid_zip');

  const empty = await uploadZip(baseUrl, { 'only-dir/': '' });
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).error.code, 'empty_site');

  const small = await startTestServer(t, { maxSiteBytes: 64 });
  const tooBig = await uploadZip(small.baseUrl, {
    'index.html': 'x'.repeat(200),
  });
  assert.equal(tooBig.status, 413);
  assert.equal((await tooBig.json()).error.code, 'too_large');
});

test('path traversal in the public URL is rejected', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const { share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>safe</body></html>',
  });
  for (const attack of [
    `%2e%2e/%2e%2e/etc/passwd`,
    `..%2f..%2fetc%2fpasswd`,
    `%2e%2e%5c%2e%2e%5cetc%5cpasswd`,
  ]) {
    const res = await fetch(`${baseUrl}/p/${share.token}/${attack}`);
    assert.equal(res.status, 404, `attack should 404: ${attack}`);
  }
});

test('shares can be revoked, expire, and coexist', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const { site, share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>v1</body></html>',
  });

  const secondRes = await fetch(`${baseUrl}/v1/sites/${site.id}/shares`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl_hours: 1, label: 'second' }),
  });
  assert.equal(secondRes.status, 201);
  const { share: second } = await secondRes.json();
  assert.notEqual(second.token, share.token);

  const badTtl = await fetch(`${baseUrl}/v1/sites/${site.id}/shares`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl_hours: 100000 }),
  });
  assert.equal(badTtl.status, 400);
  assert.equal((await badTtl.json()).error.code, 'invalid_ttl');

  const revoke = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${second.id}`, {
    method: 'DELETE',
    headers: authHeaders,
  });
  assert.equal(revoke.status, 200);
  const revoked = await fetch(`${baseUrl}/p/${second.token}/`);
  assert.equal(revoked.status, 404);

  const revokeAgain = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${second.id}`, {
    method: 'DELETE',
    headers: authHeaders,
  });
  assert.equal(revokeAgain.status, 404);

  const stillOk = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(stillOk.status, 200);

  const stored = await store.getShareByToken(share.token);
  stored.expiresAt = new Date(Date.now() - 1000);
  store.shares.get(share.id).expiresAt = stored.expiresAt;
  const expired = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(expired.status, 404);

  const badToken = await fetch(`${baseUrl}/p/not-a-valid-token/`);
  assert.equal(badToken.status, 404);
});

test('deleting a site removes its files and invalidates shares', async (t) => {
  const { baseUrl, dir } = await startTestServer(t);
  const { site, share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>bye</body></html>',
  });
  const siteDir = path.join(dir, 'sites', site.id);
  await fsp.stat(siteDir);

  const del = await fetch(`${baseUrl}/v1/sites/${site.id}`, { method: 'DELETE', headers: authHeaders });
  assert.equal(del.status, 200);
  assert.equal((await del.json()).ok, true);

  const page = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(page.status, 404);
  await assert.rejects(fsp.stat(siteDir));

  const get = await fetch(`${baseUrl}/v1/sites/${site.id}`, { headers: authHeaders });
  assert.equal(get.status, 404);
  const delAgain = await fetch(`${baseUrl}/v1/sites/${site.id}`, { method: 'DELETE', headers: authHeaders });
  assert.equal(delAgain.status, 404);
});

test('reports can be filed publicly and triaged by an admin', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const { share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>report me</body></html>',
  });

  const invalid = await fetch(`${baseUrl}/v1/reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: share.token }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, 'invalid_reason');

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
  const createdBody = await created.json();
  assert.match(createdBody.report.id, /^rep_/);
  assert.equal(createdBody.report.status, 'open');

  const list = await fetch(`${baseUrl}/v1/reports?status=open`, { headers: authHeaders });
  assert.equal(list.status, 200);
  const { reports } = await list.json();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].reason, '诈骗/钓鱼');
  assert.equal(reports[0].siteId, share.siteId);
  assert.equal(reports[0].detail, '冒充银行登录页');

  const badStatus = await fetch(`${baseUrl}/v1/reports/${reports[0].id}`, {
    method: 'PATCH',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'bogus' }),
  });
  assert.equal(badStatus.status, 400);

  const updated = await fetch(`${baseUrl}/v1/reports/${reports[0].id}`, {
    method: 'PATCH',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'actioned' }),
  });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).report.status, 'actioned');

  const actioned = await fetch(`${baseUrl}/v1/reports?status=actioned`, { headers: authHeaders });
  assert.equal((await actioned.json()).reports.length, 1);
  const open = await fetch(`${baseUrl}/v1/reports`, { headers: authHeaders });
  assert.equal((await open.json()).reports.length, 1);
});

test('public report submissions are rate limited per client', async (t) => {
  const { baseUrl } = await startTestServer(t, { reportLimitPerWindow: 2, reportWindowMs: 60_000 });
  const body = JSON.stringify({ reason: '其他' });
  for (let i = 0; i < 2; i += 1) {
    const res = await fetch(`${baseUrl}/v1/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9' },
      body,
    });
    assert.equal(res.status, 201);
  }
  const third = await fetch(`${baseUrl}/v1/reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9' },
    body,
  });
  assert.equal(third.status, 429);
  assert.equal((await third.json()).error.code, 'rate_limited');
});

test('audit log captures lifecycle events', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const { site, share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>audit</body></html>',
  });
  await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'DELETE',
    headers: authHeaders,
  });
  await fetch(`${baseUrl}/v1/sites/${site.id}`, { method: 'DELETE', headers: authHeaders });
  const actions = store.auditLog.map((e) => e.action);
  assert.deepEqual(actions, ['site.create', 'share.create', 'share.revoke', 'site.delete']);
});

test('makeZip helper produces a buffer accepted by upload', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const zip = makeZip({ 'index.html': '<html><body>helper</body></html>' });
  assert.ok(Buffer.isBuffer(zip));
  const res = await uploadZip(baseUrl, { 'index.html': '<html><body>helper</body></html>' });
  assert.equal(res.status, 201);
});
test('root-absolute URLs in HTML and CSS are rewritten under the share prefix', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const { share } = await createSiteWithShare(t, baseUrl, {
    'index.html':
      '<html><head><link rel="stylesheet" href="/assets/app.css"></head>' +
      '<body><img src="/assets/bg.png"><script type="module" src="/assets/app.js"></script></body></html>',
    'assets/app.css': 'body{background:url(/assets/bg.png)}',
    'assets/app.js': 'console.log("vite")',
    'assets/bg.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  });
  const html = await (await fetch(`${baseUrl}/p/${share.token}/`)).text();
  assert.match(html, new RegExp(`href="/p/${share.token}/assets/app.css"`));
  assert.match(html, new RegExp(`src="/p/${share.token}/assets/app.js"`));
  assert.match(html, new RegExp(`src="/p/${share.token}/assets/bg.png"`));
  // the platform badge keeps its own unprefixed report link
  assert.match(html, new RegExp(`href="/report\\?token=${share.token}"`));

  const css = await (await fetch(`${baseUrl}/p/${share.token}/assets/app.css`)).text();
  assert.equal(css, `body{background:url(/p/${share.token}/assets/bg.png)}`);

  const js = await fetch(`${baseUrl}/p/${share.token}/assets/app.js`);
  assert.equal(await js.text(), 'console.log("vite")');
  const png = await fetch(`${baseUrl}/p/${share.token}/assets/bg.png`);
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('content-type'), 'image/png');
});

test('spa=1 makes unknown extensionless routes fall back to index.html', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const up = await uploadZip(baseUrl, {
    'index.html': '<html><body>spa shell</body></html>',
    'assets/app.js': 'console.log("spa")',
  }, { name: 'spa-site', spa: true });
  assert.equal(up.status, 201);
  const { site } = await up.json();
  assert.equal(site.spa, true);
  const shareRes = await fetch(`${baseUrl}/v1/sites/${site.id}/shares`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const { share } = await shareRes.json();

  const deep = await fetch(`${baseUrl}/p/${share.token}/dashboard/settings`);
  assert.equal(deep.status, 200);
  assert.match(await deep.text(), /spa shell/);

  const missingAsset = await fetch(`${baseUrl}/p/${share.token}/assets/missing.js`);
  assert.equal(missingAsset.status, 404);
});
