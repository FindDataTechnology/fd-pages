import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
import { makeZip, startTestServer, TEST_TOKEN, uploadZip } from './helpers.js';

const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}` };
const jsonHeaders = { ...authHeaders, 'Content-Type': 'application/json' };

async function uploadHtml(baseUrl, html, qs = '') {
  return fetch(`${baseUrl}/v1/sites${qs ? `?${qs}` : ''}`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'text/html; charset=utf-8' },
    body: html,
  });
}

async function publishHtml(baseUrl, html, qs = '') {
  return fetch(`${baseUrl}/v1/publish${qs ? `?${qs}` : ''}`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'text/html; charset=utf-8' },
    body: html,
  });
}

async function createShare(baseUrl, siteId, body = {}) {
  const res = await fetch(`${baseUrl}/v1/sites/${siteId}/shares`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(body),
  });
  return { res, body: await res.json() };
}

test('single-file HTML upload, publish, and version update work with or without SDK', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });

  const html = '<html><head><link rel="stylesheet" href="/style.css"></head><body><h1>html upload v1</h1></body></html>';
  const res = await uploadHtml(baseUrl, html, 'name=html-site&owner=html-owner&spa=1');
  assert.equal(res.status, 201);
  const created = await res.json();
  const site = created.site;
  assert.equal(site.name, 'html-site');
  assert.equal(site.currentVersion, 1);
  assert.equal(site.fileCount, 1);
  assert.equal(site.totalBytes, Buffer.byteLength(html));
  assert.equal(site.spa, true);
  assert.equal(site.owner, 'html-owner');

  const share = (await createShare(baseUrl, site.id, { ttl_hours: 24 })).body.share;
  let r = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(r.status, 200);
  let body = await r.text();
  assert.ok(body.includes('html upload v1'));
  assert.ok(body.includes(`/p/${share.token}/style.css`), 'HTML URL rewrite applies to single-file upload');
  assert.ok(body.includes('AI 辅助创建'));

  const v2html = '<html><body><h1>html upload v2</h1></body></html>';
  const versionRes = await fetch(`${baseUrl}/v1/sites/${site.id}/versions?note=html-v2`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'text/html' },
    body: v2html,
  });
  assert.equal(versionRes.status, 201);
  const versionBody = await versionRes.json();
  assert.equal(versionBody.site.currentVersion, 2);
  assert.equal(versionBody.version.version, 2);
  assert.equal(versionBody.version.note, 'html-v2');
  assert.equal(versionBody.version.fileCount, 1);
  r = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.ok((await r.text()).includes('html upload v2'));

  const pub = await publishHtml(baseUrl, '<html><body><h1>published raw html</h1></body></html>',
    'name=raw-html&slug=raw-html-demo&ttl_hours=24&label=Raw');
  assert.equal(pub.status, 201);
  const pubBody = await pub.json();
  assert.equal(pubBody.share.slug, 'raw-html-demo');
  assert.equal(pubBody.share.label, 'Raw');
  assert.equal(pubBody.site.fileCount, 1);
  r = await fetch(`${baseUrl}/p/raw-html-demo/`);
  assert.equal(r.status, 200);
  assert.ok((await r.text()).includes('published raw html'));

  const empty = await uploadHtml(baseUrl, '');
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).error.code, 'empty_site');

  const wrongType = await fetch(`${baseUrl}/v1/sites?name=bad`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'text/plain' },
    body: 'not html',
  });
  assert.equal(wrongType.status, 415);
  assert.equal((await wrongType.json()).error.code, 'unsupported_media_type');

  const sdkSite = await client.uploadHtmlSite('<html><body><h1>sdk html site</h1></body></html>', { name: 'sdk-html' });
  assert.equal(sdkSite.site.fileCount, 1);
  const sdkVersion = await client.uploadHtmlVersion(sdkSite.site.id, '<html><body><h1>sdk html v2</h1></body></html>', { note: 'sdk-v2' });
  assert.equal(sdkVersion.site.currentVersion, 2);
  const sdkPub = await client.publishHtml('<html><body><h1>sdk html publish</h1></body></html>', {
    name: 'sdk-html-pub', slug: 'sdk-html-pub', ttlHours: 12, label: 'SDK HTML',
  });
  assert.equal(sdkPub.share.slug, 'sdk-html-pub');
  assert.equal(sdkPub.site.fileCount, 1);
  r = await fetch(`${baseUrl}/p/sdk-html-pub/`);
  assert.equal(r.status, 200);
  assert.ok((await r.text()).includes('sdk html publish'));

  const audit = await client.listAudit({ action: 'site.create', limit: 20 });
  assert.ok(audit.events.some((e) => e.subjectId === site.id && e.detail?.totalBytes === Buffer.byteLength(html)));
});

test('share QR SVG endpoint supports slug/token, size, HEAD, and revoked/expired 404', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const upload = await uploadZip(baseUrl, { 'index.html': '<html><body><h1>qr-site</h1></body></html>' }, { name: 'qr-site' });
  const site = (await upload.json()).site;
  const created = await createShare(baseUrl, site.id, { ttl_hours: 24, slug: 'qr-demo', label: 'QR' });
  assert.equal(created.res.status, 201);
  const share = created.body.share;

  let r = await fetch(`${baseUrl}/p/qr-demo/qr.svg`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /^image\/svg\+xml/);
  assert.match(r.headers.get('content-disposition') || '', /^inline; filename="qr-demo-qr\.svg"$/);
  let svg = await r.text();
  assert.ok(svg.includes('<svg'));
  assert.match(svg, /width="240"/);

  r = await fetch(`${baseUrl}/p/qr-demo/qr.svg?size=128`);
  assert.equal(r.status, 200);
  svg = await r.text();
  assert.match(svg, /width="128"/);

  r = await fetch(`${baseUrl}/p/${share.token}/qr.svg?size=160`, { method: 'HEAD' });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '');

  r = await fetch(`${baseUrl}/p/qr-demo/qr.svg?size=50`);
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, 'invalid_size');
  r = await fetch(`${baseUrl}/p/qr-demo/qr.svg?size=abc`);
  assert.equal(r.status, 400);

  const protectedShare = (await createShare(baseUrl, site.id, { ttl_hours: 24, slug: 'qr-protected', access_code: '4321' })).body.share;
  r = await fetch(`${baseUrl}/p/qr-protected/qr.svg`);
  assert.equal(r.status, 200, 'QR only encodes the link and stays available for protected shares');

  await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${protectedShare.id}`, { method: 'DELETE', headers: authHeaders });
  r = await fetch(`${baseUrl}/p/qr-protected/qr.svg`);
  assert.equal(r.status, 404);

  store.shares.get(share.id).expiresAt = new Date(Date.now() - 1000);
  r = await fetch(`${baseUrl}/p/qr-demo/qr.svg`);
  assert.equal(r.status, 404);
});

test('rotate-token invalidates old token and cookies while preserving slug and settings', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const upload = await uploadZip(baseUrl, { 'index.html': '<html><body><h1>rotate-site</h1></body></html>' }, { name: 'rotate-site' });
  const site = (await upload.json()).site;

  const created = await createShare(baseUrl, site.id, {
    ttl_hours: 24, slug: 'rotate-demo', label: 'Rotate Me', access_code: '2468', max_views: 5,
  });
  const share = created.body.share;
  const oldToken = share.token;

  const unlock = await fetch(`${baseUrl}/p/rotate-demo/unlock`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '2468' }),
  });
  assert.equal(unlock.status, 200);
  const cookie = unlock.headers.getSetCookie()[0].split(';')[0];
  let r = await fetch(`${baseUrl}/p/rotate-demo/`, { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);

  const rotated = await client.rotateShareToken(site.id, share.id);
  assert.equal(rotated.share.id, share.id);
  assert.notEqual(rotated.share.token, oldToken);
  assert.equal(rotated.share.slug, 'rotate-demo');
  assert.equal(rotated.share.label, 'Rotate Me');
  assert.equal(rotated.share.hasAccessCode, true);
  assert.equal(rotated.share.maxViews, 5);
  assert.equal(rotated.share.url, 'https://pages.finddatatech.cloud/p/rotate-demo/');

  r = await fetch(`${baseUrl}/p/${oldToken}/`);
  assert.equal(r.status, 404, 'old token is dead even with a slug present');
  r = await fetch(`${baseUrl}/p/rotate-demo/`);
  assert.equal(r.status, 401);
  r = await fetch(`${baseUrl}/p/rotate-demo/`, { headers: { Cookie: cookie } });
  assert.equal(r.status, 401, 'old unlock cookie is bound to the old token');
  r = await fetch(`${baseUrl}/p/${rotated.share.token}/`, { headers: { Cookie: cookie } });
  assert.equal(r.status, 401);

  const unlockNew = await fetch(`${baseUrl}/p/${rotated.share.token}/unlock`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '2468' }),
  });
  assert.equal(unlockNew.status, 200);
  const newCookie = unlockNew.headers.getSetCookie()[0].split(';')[0];
  r = await fetch(`${baseUrl}/p/${rotated.share.token}/`, { headers: { Cookie: newCookie } });
  assert.equal(r.status, 200);
  assert.ok((await r.text()).includes('rotate-site'));

  const plain = (await createShare(baseUrl, site.id, { ttl_hours: 24, label: 'No Slug' })).body.share;
  const rotatedPlain = await client.rotateShareToken(site.id, plain.id);
  assert.notEqual(rotatedPlain.share.token, plain.token);
  assert.equal(rotatedPlain.share.slug, null);
  assert.equal(rotatedPlain.share.url, `https://pages.finddatatech.cloud/p/${rotatedPlain.share.token}/`);
  assert.equal((await fetch(`${baseUrl}/p/${plain.token}/`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/p/${rotatedPlain.share.token}/`)).status, 200);

  let missing = null;
  try {
    await client.rotateShareToken(site.id, 'sh_missing_rotate');
  } catch (err) {
    missing = err;
  }
  assert.ok(missing instanceof PagesApiError);
  assert.equal(missing.status, 404);
  assert.equal(missing.code, 'share_not_found');

  await client.revokeShare(site.id, share.id);
  let revoked = null;
  try {
    await client.rotateShareToken(site.id, share.id);
  } catch (err) {
    revoked = err;
  }
  assert.equal(revoked?.status, 409);
  assert.equal(revoked?.code, 'share_revoked');

  const audit = await client.listAudit({ action: 'share.rotate_token', subjectId: share.id, limit: 10 });
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].detail.hadSlug, true);
  assert.equal(audit.events[0].detail.slug, 'rotate-demo');
  assert.ok(!JSON.stringify(audit.events[0]).includes(rotated.share.token), 'audit never logs the token');
});

test('clone site copies only the current version into a new v1 with metadata preserved', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  let upload = await uploadZip(baseUrl, {
    'index.html': '<html><body><h1>clone source v1</h1></body></html>',
    'old.txt': 'old',
  }, { name: 'clone-src' });
  let site = (await upload.json()).site;
  await fetch(`${baseUrl}/v1/sites/${site.id}`, {
    method: 'PATCH', headers: jsonHeaders,
    body: JSON.stringify({ spa: true, owner: 'clone-owner', projectId: 'clone-prj', taskId: 'clone-task', source: 'clone-source' }),
  });
  const v2zip = makeZip({
    'index.html': '<html><head><link rel="stylesheet" href="/style.css"></head><body><h1>clone source v2</h1></body></html>',
    'style.css': 'h1 { color: #0b5394; }',
    'blob.bin': 'abcdef',
  });
  const v2res = await fetch(`${baseUrl}/v1/sites/${site.id}/versions?note=v2`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/zip' }, body: v2zip,
  });
  assert.equal(v2res.status, 201);
  const sourceAfterV2 = await client.getSite(site.id);
  await createShare(baseUrl, site.id, { ttl_hours: 24 });

  const clonedRes = await fetch(`${baseUrl}/v1/sites/${site.id}/clone`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ name: 'Clone Copy' }),
  });
  assert.equal(clonedRes.status, 201);
  const cloned = await clonedRes.json();
  assert.notEqual(cloned.site.id, site.id);
  assert.equal(cloned.site.name, 'Clone Copy');
  assert.equal(cloned.site.currentVersion, 1);
  assert.equal(cloned.site.spa, true);
  assert.equal(cloned.site.owner, 'clone-owner');
  assert.equal(cloned.site.projectId, 'clone-prj');
  assert.equal(cloned.site.taskId, 'clone-task');
  assert.equal(cloned.site.source, 'clone-source');
  assert.equal(cloned.site.fileCount, sourceAfterV2.site.fileCount);
  assert.equal(cloned.site.totalBytes, sourceAfterV2.site.totalBytes);
  assert.deepEqual(cloned.source, { siteId: site.id, version: 2 });

  const detail = await client.getSite(cloned.site.id);
  assert.equal(detail.shares.length, 0, 'clone does not copy shares');
  assert.equal(detail.versions.length, 1);
  assert.equal(detail.versions[0].version, 1);
  assert.equal(detail.versions[0].note, `cloned from ${site.id}@v2`);
  assert.equal(detail.versions[0].totalBytes, cloned.site.totalBytes);

  const share = (await createShare(baseUrl, cloned.site.id, { ttl_hours: 24 })).body.share;
  let r = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(r.status, 200);
  let html = await r.text();
  assert.ok(html.includes('clone source v2'));
  assert.ok(html.includes(`/p/${share.token}/style.css`));
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/style.css`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/old.txt`)).status, 404);

  // Updating the source later leaves the clone untouched.
  const v3 = await fetch(`${baseUrl}/v1/sites/${site.id}/versions`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: makeZip({ 'index.html': '<html><body><h1>clone source v3</h1></body></html>' }),
  });
  assert.equal(v3.status, 201);
  html = await (await fetch(`${baseUrl}/p/${share.token}/`)).text();
  assert.ok(html.includes('clone source v2'));

  const defaultClone = await client.cloneSite(site.id);
  assert.equal(defaultClone.site.name, 'clone-src copy');
  assert.equal(defaultClone.source.version, 3);
  const clonedAudit = await client.listAudit({ action: 'site.clone', subjectId: cloned.site.id, limit: 5 });
  assert.equal(clonedAudit.events.length, 1);
  assert.equal(clonedAudit.events[0].detail.sourceSiteId, site.id);
  assert.equal(clonedAudit.events[0].detail.sourceVersion, 2);

  const missing = await fetch(`${baseUrl}/v1/sites/sit_missing_clone/clone`, {
    method: 'POST', headers: jsonHeaders, body: '{}',
  });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, 'site_not_found');
});

test('sites listing supports q search, sort, pagination and metadata filters', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const defs = [
    { name: 'Alpha Shop', owner: 'team-a', project: 'prj-a', task: 'task-a', source: 'facet', pad: 180 },
    { name: 'Beta Docs', owner: 'team-b', project: 'prj-b', task: 'task-b', source: 'tide', pad: 20 },
    { name: 'Gamma Portal', owner: 'team-a', project: 'prj-a', task: 'task-c', source: 'wanxing', pad: 400 },
  ];
  const ids = {};
  for (const d of defs) {
    const html = `<html><body><h1>${d.name}</h1>${'x'.repeat(d.pad)}</body></html>`;
    const res = await uploadHtml(baseUrl, html, new URLSearchParams({
      name: d.name, owner: d.owner, project_id: d.project, task_id: d.task, source: d.source,
    }).toString());
    assert.equal(res.status, 201);
    ids[d.name] = (await res.json()).site.id;
  }

  let r = await fetch(`${baseUrl}/v1/sites?q=ALPHA`, { headers: authHeaders });
  assert.equal(r.status, 200);
  let body = await r.json();
  assert.equal(body.total, 1);
  assert.equal(body.sites[0].id, ids['Alpha Shop']);
  assert.equal(body.limit, 50);
  assert.equal(body.offset, 0);
  assert.equal(body.sort, 'created');

  body = await (await fetch(`${baseUrl}/v1/sites?q=${encodeURIComponent('team-a')}`, { headers: authHeaders })).json();
  assert.equal(body.total, 2);
  body = await (await fetch(`${baseUrl}/v1/sites?q=prj-b`, { headers: authHeaders })).json();
  assert.equal(body.total, 1);
  assert.equal(body.sites[0].name, 'Beta Docs');
  body = await (await fetch(`${baseUrl}/v1/sites?q=task-c`, { headers: authHeaders })).json();
  assert.equal(body.total, 1);
  assert.equal(body.sites[0].name, 'Gamma Portal');
  body = await (await fetch(`${baseUrl}/v1/sites?q=wanxing`, { headers: authHeaders })).json();
  assert.equal(body.total, 1);
  body = await (await fetch(`${baseUrl}/v1/sites?q=${encodeURIComponent('zzz_nomatch')}`, { headers: authHeaders })).json();
  assert.equal(body.total, 0);
  body = await (await fetch(`${baseUrl}/v1/sites?q=${encodeURIComponent('%')}`, { headers: authHeaders })).json();
  assert.equal(body.total, 0, 'LIKE wildcard is treated literally');

  body = await (await fetch(`${baseUrl}/v1/sites?sort=name`, { headers: authHeaders })).json();
  assert.deepEqual(body.sites.map((s) => s.name), ['Alpha Shop', 'Beta Docs', 'Gamma Portal']);
  assert.equal(body.total, 3);
  body = await (await fetch(`${baseUrl}/v1/sites?sort=bytes`, { headers: authHeaders })).json();
  assert.deepEqual(body.sites.map((s) => s.name), ['Gamma Portal', 'Alpha Shop', 'Beta Docs']);
  body = await (await fetch(`${baseUrl}/v1/sites?sort=files`, { headers: authHeaders })).json();
  assert.equal(body.total, 3);

  body = await (await fetch(`${baseUrl}/v1/sites?sort=name&limit=1&offset=1`, { headers: authHeaders })).json();
  assert.equal(body.total, 3);
  assert.equal(body.limit, 1);
  assert.equal(body.offset, 1);
  assert.deepEqual(body.sites.map((s) => s.name), ['Beta Docs']);

  body = await (await fetch(`${baseUrl}/v1/sites?q=team-a&sort=name&limit=10`, { headers: authHeaders })).json();
  assert.equal(body.total, 2);
  assert.deepEqual(body.sites.map((s) => s.name), ['Alpha Shop', 'Gamma Portal']);
  body = await (await fetch(`${baseUrl}/v1/sites?owner=team-b&source=tide`, { headers: authHeaders })).json();
  assert.equal(body.total, 1);
  assert.equal(body.sites[0].name, 'Beta Docs');

  r = await fetch(`${baseUrl}/v1/sites?sort=bogus`, { headers: authHeaders });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, 'invalid_sort');

  const sdk = await client.listSites({ q: 'team-a', sort: 'name', limit: 1, offset: 0 });
  assert.equal(sdk.total, 2);
  assert.equal(sdk.sites.length, 1);
  assert.equal(sdk.sites[0].name, 'Alpha Shop');
  assert.equal(sdk.limit, 1);
  assert.equal(sdk.offset, 0);
  assert.equal(sdk.sort, 'name');

  const meta = await client.meta();
  assert.equal(meta.version, '0.16.0');
  for (const cap of ['upload.html', 'shares.qr', 'shares.rotate_token', 'sites.clone', 'sites.search']) {
    assert.ok(meta.capabilities.includes(cap), `meta exposes ${cap}`);
  }
});