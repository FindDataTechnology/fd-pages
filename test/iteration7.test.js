import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
import { injectPreviewMeta } from '../src/serve.js';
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

test('deploy tokens: create/list/revoke, public HTML+zip deploy, expiry, audit and SDK', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });

  const meta = await client.meta();
  assert.equal(meta.version, '0.18.0');
  for (const cap of ['sites.expire', 'sites.batch', 'sites.deploy_tokens', 'shares.preview', 'shares.qr_png']) {
    assert.ok(meta.capabilities.includes(cap), `meta capabilities include ${cap}`);
  }
  const stats = await client.stats();
  assert.equal(stats.gc.expiredSiteRetentionHours, 24);

  const uploadRes = await uploadHtml(baseUrl, '<html><head></head><body><h1>deploy v1</h1></body></html>', 'name=deploy-site');
  assert.equal(uploadRes.status, 201);
  const site = (await uploadRes.json()).site;

  const createdRes = await fetch(`${baseUrl}/v1/sites/${site.id}/deploy-tokens`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ label: 'CI pipeline', ttl_hours: 24 }),
  });
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json();
  const plainToken = created.deployToken.token;
  assert.match(plainToken, /^fdp_[A-Za-z0-9_-]{32}$/);
  assert.equal(created.deployToken.hint, plainToken.slice(-6));
  assert.equal(created.deployToken.label, 'CI pipeline');
  assert.ok(created.deployToken.deployUrl.endsWith(`/deploy/${plainToken}`));
  assert.ok(created.deployToken.expiresAt);
  assert.equal(created.deployToken.tokenHash, undefined);
  assert.equal(created.deployToken.active, true);

  const listed = await client.listDeployTokens(site.id);
  assert.equal(listed.deployTokens.length, 1);
  assert.equal(listed.deployTokens[0].id, created.deployToken.id);
  assert.equal(listed.deployTokens[0].token, undefined);
  assert.equal(listed.deployTokens[0].lastUsedAt, null);

  // Public deploy without Authorization header (HTML).
  let r = await fetch(`${baseUrl}/deploy/${plainToken}?note=ci-html&spa=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
    body: '<html><head></head><body><h1>deploy html v2</h1></body></html>',
  });
  assert.equal(r.status, 201);
  const deployedV2 = await r.json();
  assert.equal(deployedV2.ok, true);
  assert.equal(deployedV2.site.currentVersion, 2);
  assert.equal(deployedV2.site.spa, true);
  assert.equal(deployedV2.version.note, 'ci-html');
  assert.equal(deployedV2.version.version, 2);

  const share = (await createShare(baseUrl, site.id, { ttl_hours: 24 })).body.share;
  let page = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.ok((await page.text()).includes('deploy html v2'));

  // Token metadata updated after use.
  const listedAfter = await client.listDeployTokens(site.id);
  assert.ok(listedAfter.deployTokens[0].lastUsedAt);

  // Zip deploy via public token (SDK, no Bearer sent by deployZip).
  const zip = makeZip({
    'index.html': '<html><head></head><body><h1>deploy zip v3</h1></body></html>',
    'app.js': 'console.log("v3")',
  });
  r = await fetch(`${baseUrl}/deploy/${plainToken}?note=ci-zip&spa=0`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: zip,
  });
  assert.equal(r.status, 201);
  const deployedV3 = await r.json();
  assert.equal(deployedV3.site.currentVersion, 3);
  assert.equal(deployedV3.site.spa, false);
  assert.equal(deployedV3.version.note, 'ci-zip');
  page = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.ok((await page.text()).includes('deploy zip v3'));
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/app.js`)).status, 200);

  // SDK deployHtml on a second token.
  const sdkToken = (await client.createDeployToken(site.id, { label: 'sdk' })).deployToken;
  const sdkDeploy = await client.deployHtml(sdkToken.token, '<html><head></head><body><h1>sdk deploy v4</h1></body></html>', { note: 'sdk-html' });
  assert.equal(sdkDeploy.site.currentVersion, 4);
  assert.equal(sdkDeploy.version.note, 'sdk-html');
  const sdkZipDeploy = await client.deployZip(sdkToken.token, zip, { note: 'sdk-zip', spa: true });
  assert.equal(sdkZipDeploy.site.currentVersion, 5);
  assert.equal(sdkZipDeploy.site.spa, true);

  // Invalid, expired, revoked tokens are 401.
  await expectErrorResponse(await fetch(`${baseUrl}/deploy/fdp_doesnotexist000000000000000000000000`, {
    method: 'POST', headers: { 'Content-Type': 'text/html' }, body: '<h1>x</h1>',
  }), 401, 'invalid_deploy_token');

  const expiredPlain = 'fdp_expiredtoken000000000000000000000000';
  await store.createDeployToken({
    id: 'dpt_expired_test',
    siteId: site.id,
    tokenHash: crypto.createHash('sha256').update(expiredPlain).digest('hex'),
    tokenHint: expiredPlain.slice(-6),
    label: 'expired',
    expiresAt: new Date(Date.now() - 1000),
  });
  await expectErrorResponse(await fetch(`${baseUrl}/deploy/${expiredPlain}`, {
    method: 'POST', headers: { 'Content-Type': 'text/html' }, body: '<h1>x</h1>',
  }), 401, 'invalid_deploy_token');

  const revokeRes = await client.revokeDeployToken(site.id, created.deployToken.id);
  assert.equal(revokeRes.ok, true);
  assert.ok(revokeRes.deployToken.revokedAt);
  assert.equal(revokeRes.deployToken.active, false);
  await expectErrorResponse(await fetch(`${baseUrl}/deploy/${plainToken}`, {
    method: 'POST', headers: { 'Content-Type': 'text/html' }, body: '<h1>x</h1>',
  }), 401, 'invalid_deploy_token');
  const again = await client.revokeDeployToken(site.id, created.deployToken.id);
  assert.equal(again.alreadyRevoked, true);

  // Audit records exist and never contain plaintext tokens.
  const { events } = await client.listAudit({ limit: 200 });
  const actions = events.map((e) => e.action);
  assert.ok(actions.includes('deploy_token.create'));
  assert.ok(actions.includes('deploy_token.use'));
  assert.ok(actions.includes('deploy_token.revoke'));
  const auditText = JSON.stringify(events);
  assert.equal(auditText.includes(plainToken), false);
  assert.equal(auditText.includes(expiredPlain), false);
  const useEvent = events.find((e) => e.action === 'deploy_token.use');
  assert.equal(useEvent.detail.siteId, site.id);
  assert.equal(useEvent.detail.version >= 2, true);

  // Site-level deploy token routes 404 for unknown site / token.
  await expectErrorResponse(await fetch(`${baseUrl}/v1/sites/sit_missing/deploy-tokens`, { headers: authHeaders }), 404, 'site_not_found');
  await expectApiError(client.revokeDeployToken(site.id, 'dpt_missing'), 404, 'deploy_token_not_found');
});

test('site expiry lifecycle: metadata, public hiding, clone and GC purge', async (t) => {
  const { baseUrl, store, app } = await startTestServer(t, { gcExpiredSiteRetentionHours: 0 });
  const future = new Date(Date.now() + 3600 * 1000).toISOString();
  const past = new Date(Date.now() - 3600 * 1000).toISOString();

  const pubRes = await publishHtml(
    baseUrl,
    '<html><head></head><body><h1>expiry site</h1></body></html>',
    `name=expiry-site&slug=expiry-demo&ttl_hours=24&expires_at=${encodeURIComponent(future)}`,
  );
  assert.equal(pubRes.status, 201);
  const pub = await pubRes.json();
  assert.equal(pub.site.expiresAt, future);
  assert.equal(pub.site.expired, false);
  assert.equal(pub.share.slug, 'expiry-demo');

  // Public page visible before expiry.
  assert.equal((await fetch(`${baseUrl}/p/expiry-demo/`)).status, 200);

  // Create a deploy token before expiry, to verify deploy returns 410 after.
  let r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}/deploy-tokens`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ label: 'expiry-token' }),
  });
  assert.equal(r.status, 201);
  const deployToken = (await r.json()).deployToken.token;

  // PATCH validation and set/clear.
  r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}`, {
    method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ expires_at: 'not-a-date' }),
  });
  await expectErrorResponse(r, 400, 'invalid_expires_at');
  r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}`, {
    method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ expires_at: 12345 }),
  });
  await expectErrorResponse(r, 400, 'invalid_expires_at');

  r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}`, {
    method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ expires_at: null }),
  });
  assert.equal(r.status, 200);
  let patched = await r.json();
  assert.equal(patched.site.expiresAt, null);
  assert.equal(patched.site.expired, false);

  r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}`, {
    method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ expires_at: future }),
  });
  assert.equal(r.status, 200);
  patched = await r.json();
  assert.equal(patched.site.expiresAt, future);

  // Clone retains expiry.
  r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}/clone`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ name: 'expiry clone' }),
  });
  assert.equal(r.status, 201);
  const cloned = await r.json();
  assert.equal(cloned.site.expiresAt, future);
  assert.notEqual(cloned.site.id, pub.site.id);

  // Expire the original site -> public routes become 404, deploy becomes 410.
  r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}`, {
    method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ expires_at: past }),
  });
  assert.equal(r.status, 200);
  patched = await r.json();
  assert.equal(patched.site.expired, true);

  assert.equal((await fetch(`${baseUrl}/p/expiry-demo/`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/p/${pub.share.token}/qr.svg`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/p/${pub.share.token}/qr.png`)).status, 404);
  r = await fetch(`${baseUrl}/p/expiry-demo/unlock`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({}),
  });
  await expectErrorResponse(r, 404, 'share_not_found');
  r = await fetch(`${baseUrl}/deploy/${deployToken}`, {
    method: 'POST', headers: { 'Content-Type': 'text/html' }, body: '<h1>too late</h1>',
  });
  await expectErrorResponse(r, 410, 'site_expired');

  // GC purges the expired site (retention 0) and records audit.
  const gcResult = await app.gc.runOnce();
  assert.ok(gcResult.expiredSitesDeleted >= 1);
  assert.ok(gcResult.expiredSiteIds.includes(pub.site.id));
  assert.equal(await store.getSite(pub.site.id), null);
  assert.ok(await store.getSite(cloned.site.id), 'unexpired clone remains');
  const { events } = await (await fetch(`${baseUrl}/v1/audit?action=gc.site.expire`, { headers: authHeaders })).json();
  assert.ok(events.some((e) => e.subjectId === pub.site.id));
});

test('sites batch operations: set/clear expiry and delete with partial results and audit', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const html = '<html><head></head><body><h1>bulk</h1></body></html>';
  const ids = [];
  for (const name of ['bulk-a', 'bulk-b', 'bulk-c']) {
    const res = await uploadHtml(baseUrl, html, `name=${name}`);
    assert.equal(res.status, 201);
    ids.push((await res.json()).site.id);
  }
  const [a, b, c] = ids;
  const future = new Date(Date.now() + 2 * 3600 * 1000).toISOString();

  let r = await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ action: 'set_expires', site_ids: [a, b, 'sit_missing', a], expires_at: future }),
  });
  assert.equal(r.status, 200);
  let data = await r.json();
  assert.equal(data.action, 'set_expires');
  assert.equal(data.total, 3, 'duplicate ids are deduped');
  assert.equal(data.succeeded, 2);
  assert.equal(data.failed, 1);
  assert.equal(data.results.find((x) => x.siteId === a).ok, true);
  assert.equal(data.results.find((x) => x.siteId === 'sit_missing').code, 'site_not_found');
  assert.equal(data.results.find((x) => x.siteId === a).site.expiresAt, future);
  assert.equal((await store.getSite(a)).expiresAt.toISOString(), future);
  assert.equal((await store.getSite(c)).expiresAt, null);

  r = await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ action: 'clear_expires', site_ids: [a, c] }),
  });
  assert.equal(r.status, 200);
  data = await r.json();
  assert.equal(data.succeeded, 2);
  assert.equal((await store.getSite(a)).expiresAt, null);
  assert.equal((await store.getSite(c)).expiresAt, null);

  r = await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ action: 'delete', site_ids: [b, 'sit_missing'] }),
  });
  assert.equal(r.status, 200);
  data = await r.json();
  assert.equal(data.succeeded, 1);
  assert.equal(data.failed, 1);
  assert.equal(await store.getSite(b), null);
  assert.ok(await store.getSite(a));
  assert.ok(await store.getSite(c));

  // Validation failures.
  await expectErrorResponse(await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ action: 'nope', site_ids: [a] }),
  }), 400, 'invalid_action');
  await expectErrorResponse(await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ action: 'delete', site_ids: [] }),
  }), 400, 'invalid_site_ids');
  await expectErrorResponse(await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ action: 'delete', site_ids: ['bad id!'] }),
  }), 400, 'invalid_site_ids');
  await expectErrorResponse(await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ action: 'set_expires', site_ids: [a] }),
  }), 400, 'invalid_expires_at');
  await expectErrorResponse(await fetch(`${baseUrl}/v1/sites/batch`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ action: 'set_expires', site_ids: [a], expires_at: 'bad' }),
  }), 400, 'invalid_expires_at');

  // Audit has batch flags and summary.
  const { events } = await client.listAudit({ limit: 200 });
  assert.ok(events.some((e) => e.action === 'sites.batch' && e.detail.action === 'set_expires'));
  assert.ok(events.some((e) => e.action === 'site.update' && e.detail.batch === true));
  assert.ok(events.some((e) => e.action === 'site.delete' && e.detail.batch === true));

  // SDK batchSites + updateSite expiry.
  const sdkSite = (await client.uploadHtmlSite(html, { name: 'sdk-bulk', expiresAt: future })).site;
  assert.equal(sdkSite.expiresAt, future);
  const updated = (await client.updateSite(sdkSite.id, { expiresAt: null })).site;
  assert.equal(updated.expiresAt, null);
  const batch = await client.batchSites({ action: 'set_expires', siteIds: [sdkSite.id], expiresAt: future });
  assert.equal(batch.succeeded, 1);
  const batchDel = await client.batchSites({ action: 'delete', siteIds: [sdkSite.id] });
  assert.equal(batchDel.succeeded, 1);
  assert.equal(await store.getSite(sdkSite.id), null);
});

test('share QR PNG endpoint: bytes, headers, size validation, expired/revoked 404', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  const uploadRes = await uploadHtml(baseUrl, '<html><head></head><body><h1>qr png</h1></body></html>', 'name=qr-png');
  const site = (await uploadRes.json()).site;
  const { body: shareBody } = await createShare(baseUrl, site.id, {
    ttl_hours: 24, slug: 'qr-png-demo', label: 'QR', access_code: '1234',
  });
  const share = shareBody.share;

  let r = await fetch(`${baseUrl}/p/qr-png-demo/qr.png?size=128`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('content-disposition'), 'inline; filename="qr-png-demo-qr.png"');
  const png = Buffer.from(await r.arrayBuffer());
  assert.deepEqual(png.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  assert.equal(Number(r.headers.get('content-length')), png.length);

  // HEAD returns headers but no body.
  r = await fetch(`${baseUrl}/p/qr-png-demo/qr.png?size=256`, { method: 'HEAD' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal((await r.arrayBuffer()).byteLength, 0);

  // Token identifier works too; filename uses share id when no slug.
  r = await fetch(`${baseUrl}/p/${share.token}/qr.png?size=96`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-disposition'), 'inline; filename="qr-png-demo-qr.png"');

  // Invalid sizes rejected for both png and svg.
  for (const size of ['95', '1025', 'abc']) {
    await expectErrorResponse(await fetch(`${baseUrl}/p/qr-png-demo/qr.png?size=${size}`), 400, 'invalid_size');
    await expectErrorResponse(await fetch(`${baseUrl}/p/qr-png-demo/qr.svg?size=${size}`), 400, 'invalid_size');
  }

  // Revoked share hides QR PNG.
  await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, { method: 'DELETE', headers: authHeaders });
  assert.equal((await fetch(`${baseUrl}/p/qr-png-demo/qr.png`)).status, 404);

  // Expired share hides QR PNG (simulates clock advancing).
  const second = (await createShare(baseUrl, site.id, { ttl_hours: 24, slug: 'qr-expired' })).body.share;
  assert.equal((await fetch(`${baseUrl}/p/qr-expired/qr.png`)).status, 200);
  await store.updateShare(site.id, second.id, { expiresAt: new Date(Date.now() - 1000) });
  assert.equal((await fetch(`${baseUrl}/p/qr-expired/qr.png`)).status, 404);
});

test('share preview metadata: title/description CRUD, HTML injection/escape, invalid input', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });

  const html = '<html><head><title>Original</title></head><body><h1>preview body</h1></body></html>';
  const pubRes = await publishHtml(
    baseUrl, html,
    `name=preview-site&slug=preview-demo&ttl_hours=24&title=${encodeURIComponent('A & B "quote" <tag>')}&description=${encodeURIComponent('Line1 & "Line2"')}`,
  );
  assert.equal(pubRes.status, 201);
  const pub = await pubRes.json();
  assert.equal(pub.share.title, 'A & B "quote" <tag>');
  assert.equal(pub.share.description, 'Line1 & "Line2"');

  let page = await (await fetch(`${baseUrl}/p/preview-demo/`)).text();
  assert.ok(page.includes('<meta name="title" content="A &amp; B &quot;quote&quot; &lt;tag&gt;">'));
  assert.ok(page.includes('<meta property="og:title" content="A &amp; B &quot;quote&quot; &lt;tag&gt;">'));
  assert.ok(page.includes('<meta name="description" content="Line1 &amp; &quot;Line2&quot;">'));
  assert.ok(page.includes('<meta property="og:description" content="Line1 &amp; &quot;Line2&quot;">'));
  assert.ok(page.includes(`<meta property="og:url" content="${pub.share.url}">`));
  assert.ok(page.includes('<meta property="og:type" content="website">'));
  assert.ok(page.indexOf('property="og:title"') < page.indexOf('</head>'));
  assert.ok(page.includes('preview body'));

  // PATCH share preview fields and clear with null.
  let r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}/shares/${pub.share.id}`, {
    method: 'PATCH', headers: jsonHeaders,
    body: JSON.stringify({ title: 'New title', description: 'New description' }),
  });
  assert.equal(r.status, 200);
  let updated = await r.json();
  assert.equal(updated.share.title, 'New title');
  assert.equal(updated.share.description, 'New description');
  page = await (await fetch(`${baseUrl}/p/preview-demo/`)).text();
  assert.ok(page.includes('<meta property="og:title" content="New title">'));
  assert.equal(page.includes('A & B'), false);

  r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}/shares/${pub.share.id}`, {
    method: 'PATCH', headers: jsonHeaders,
    body: JSON.stringify({ title: null, description: null }),
  });
  assert.equal(r.status, 200);
  updated = await r.json();
  assert.equal(updated.share.title, '');
  assert.equal(updated.share.description, '');
  page = await (await fetch(`${baseUrl}/p/preview-demo/`)).text();
  assert.equal(page.includes('property="og:title"'), false);
  assert.equal(page.includes('name="description"'), false);
  assert.ok(page.includes('preview body'));

  // Create share via SDK with preview fields, then update.
  const sdkSite = (await client.uploadHtmlSite(html, { name: 'sdk-preview' })).site;
  const sdkShare = (await client.createShare(sdkSite.id, {
    ttlHours: 24, title: 'SDK title', description: 'SDK description',
  })).share;
  assert.equal(sdkShare.title, 'SDK title');
  assert.equal(sdkShare.description, 'SDK description');
  const sdkUpdated = (await client.updateShare(sdkSite.id, sdkShare.id, { title: 'SDK v2' })).share;
  assert.equal(sdkUpdated.title, 'SDK v2');
  assert.equal(sdkUpdated.description, 'SDK description');

  // Invalid lengths/types.
  r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}/shares/${pub.share.id}`, {
    method: 'PATCH', headers: jsonHeaders,
    body: JSON.stringify({ title: 'x'.repeat(121) }),
  });
  await expectErrorResponse(r, 400, 'invalid_title');
  r = await fetch(`${baseUrl}/v1/sites/${pub.site.id}/shares/${pub.share.id}`, {
    method: 'PATCH', headers: jsonHeaders,
    body: JSON.stringify({ description: 'x'.repeat(301) }),
  });
  await expectErrorResponse(r, 400, 'invalid_description');
  r = await fetch(`${baseUrl}/v1/sites/${sdkSite.id}/shares`, {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ ttl_hours: 24, title: 42 }),
  });
  await expectErrorResponse(r, 400, 'invalid_title');
  const tooLong = await publishHtml(baseUrl, html, `name=too-long&title=${'t'.repeat(121)}`);
  await expectErrorResponse(tooLong, 400, 'invalid_title');

  // Helper fallback when HTML has no <head>.
  const noHead = injectPreviewMeta('<html><body><h1>x</h1></body></html>', { title: 'T', description: 'D', url: 'https://x/' });
  assert.ok(noHead.startsWith('<meta name="title" content="T">'));
  assert.ok(noHead.endsWith('<html><body><h1>x</h1></body></html>'));
});
