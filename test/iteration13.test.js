import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
import { bannerHtml, injectBanner } from '../src/serve.js';
import { MAX_WEBHOOK_SITE_IDS, WebhookConfigError, normalizeWebhookSiteIds } from '../src/webhooks.js';
import { shareStateOf } from '../src/store-util.js';
import { startTestServer, TEST_TOKEN } from './helpers.js';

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

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i += 1; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

test('banner injection and webhook site-id helpers', () => {
  assert.equal(bannerHtml(''), '');
  assert.equal(bannerHtml('   '), '');
  const html = '<html><body class="x"><h1>Hello</h1></body></html>';
  const injected = injectBanner(html, 'Review <b>A</b> & "B"');
  assert.ok(injected.startsWith('<html><body class="x"><div id="fd-pages-banner"'));
  assert.ok(injected.includes('Review &lt;b&gt;A&lt;/b&gt; &amp; &quot;B&quot;'));
  assert.ok(injected.includes('</div><h1>Hello</h1>'));
  assert.ok(injected.includes('pointer-events:none'));
  assert.equal(injectBanner(html, ''), html);
  const noBody = injectBanner('<html><h1>x</h1></html>', 'banner');
  assert.ok(noBody.startsWith('<div id="fd-pages-banner"'));

  assert.equal(shareStateOf({}), 'active');
  assert.equal(shareStateOf({ startsAt: new Date(Date.now() + 60000) }), 'scheduled');
  assert.equal(shareStateOf({ startsAt: new Date(Date.now() - 60000) }), 'active');
  assert.equal(shareStateOf({ startsAt: new Date(Date.now() + 60000), expiresAt: new Date(Date.now() - 1000) }), 'expired');
  assert.equal(shareStateOf({ revokedAt: new Date() }), 'revoked');

  assert.equal(normalizeWebhookSiteIds(undefined), undefined);
  assert.deepEqual(normalizeWebhookSiteIds(null), []);
  assert.deepEqual(normalizeWebhookSiteIds(''), []);
  assert.deepEqual(normalizeWebhookSiteIds('sit_a,sit_b, sit_a'), ['sit_a', 'sit_b']);
  assert.throws(() => normalizeWebhookSiteIds(['bad id!']), (e) => e instanceof WebhookConfigError && e.code === 'invalid_site_ids');
  assert.throws(() => normalizeWebhookSiteIds([42]), (e) => e.code === 'invalid_site_ids');
  const many = Array.from({ length: MAX_WEBHOOK_SITE_IDS + 1 }, (_, i) => `sit_${i}`);
  assert.throws(() => normalizeWebhookSiteIds(many), (e) => e.code === 'too_many_site_ids');
});

test('scheduled shares: starts_at visibility, banner injection, validation, batch and CSV', async (t) => {
  const { baseUrl, store } = await startTestServer(t, { trustProxy: true });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const meta = await root.meta();
  assert.equal(meta.version, '0.14.0');
  assert.equal(meta.capabilities.length, 50);
  for (const cap of ['shares.schedule', 'shares.review_banner', 'webhooks.site_filter', 'sites.version_retention', 'audit.time_range', 'audit.pagination']) {
    assert.ok(meta.capabilities.includes(cap), `missing ${cap}`);
  }
  assert.equal(meta.limits.maxBannerTextLength, 200);
  assert.equal(meta.limits.maxSiteVersionLimit, 100);
  assert.equal(meta.limits.maxWebhookSiteIds, 20);

  // Upload a site with a custom 404 page to verify banner injection there too.
  const site = await root.uploadHtmlSite('<html><body><h1>review page</h1></body></html>', { name: 'schedule-site' });
  const siteId = site.site.id;
  await root.uploadHtmlVersion(siteId, '<html><body><h1>review page v2</h1></body></html>');

  const future = new Date(Date.now() + 3600 * 1000).toISOString();
  await expectApiError(root.createShare(siteId, { ttlHours: 1, startsAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString() }), 400, 'starts_at_after_expiry');
  await expectApiError(root.createShare(siteId, { startsAt: 'not-a-date' }), 400, 'invalid_starts_at');
  await expectApiError(root.createShare(siteId, { bannerText: 'x'.repeat(201) }), 400, 'invalid_banner_text');
  const badBannerRes = await fetch(`${baseUrl}/v1/sites/${siteId}/shares`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ banner_text: 123 }),
  });
  await expectErrorResponse(badBannerRes, 400, 'invalid_banner_text');

  const banner = 'Review <b>only</b> & "final"';
  const scheduled = await root.createShare(siteId, { label: 'sched', startsAt: future, bannerText: banner });
  const schedToken = scheduled.share.token;
  assert.equal(scheduled.share.status, 'scheduled');
  assert.equal(scheduled.share.startsAt, new Date(future).toISOString());
  assert.equal(scheduled.share.bannerText, banner);
  assert.ok(scheduled.share.url.includes(`/p/${scheduled.share.slug || schedToken}/`));
  assert.equal(scheduled.share.viewCount, 0);

  // Before starts_at: HTML, SPA path, QR and unlock are 404 and do not record views.
  let res = await fetch(`${baseUrl}/p/${schedToken}/`);
  assert.equal(res.status, 404);
  res = await fetch(`${baseUrl}/p/${schedToken}/deep/route`);
  assert.equal(res.status, 404);
  res = await fetch(`${baseUrl}/p/${schedToken}/qr.svg`);
  assert.equal(res.status, 404);
  res = await fetch(`${baseUrl}/p/${schedToken}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'abcd' }),
  });
  await expectErrorResponse(res, 404, 'share_not_found');
  const listed = await root.listShares({ status: 'scheduled' });
  assert.equal(listed.shares.length, 1);
  assert.equal(listed.shares[0].id, scheduled.share.id);
  assert.equal(listed.shares[0].viewCount, 0);
  assert.equal((await root.listShares({ status: 'active' })).shares.length, 0);
  assert.equal((await store.getShareById(scheduled.share.id)).viewCount, 0);

  // PATCH invalid / after expiry rejected.
  await expectApiError(root.updateShare(siteId, scheduled.share.id, { startsAt: 'nope' }), 400, 'invalid_starts_at');
  await expectApiError(root.updateShare(siteId, scheduled.share.id, { startsAt: new Date(Date.now() + 100 * 3600 * 1000).toISOString() }), 400, 'starts_at_after_expiry');
  await expectApiError(root.updateShare(siteId, scheduled.share.id, { bannerText: 'y'.repeat(201) }), 400, 'invalid_banner_text');

  // PATCH to the past makes it active immediately, with banner injected after <body>.
  const past = new Date(Date.now() - 5000).toISOString();
  const activated = await root.updateShare(siteId, scheduled.share.id, { startsAt: past });
  assert.equal(activated.share.status, 'active');
  assert.equal(activated.share.url, scheduled.share.url);
  res = await fetch(`${baseUrl}/p/${schedToken}/`);
  assert.equal(res.status, 200);
  let html = await res.text();
  assert.ok(html.includes('<h1>review page v2</h1>'));
  assert.ok(html.includes('id="fd-pages-banner"'));
  assert.ok(html.includes('Review &lt;b&gt;only&lt;/b&gt; &amp; &quot;final&quot;'));
  assert.ok(html.indexOf('<body') < html.indexOf('id="fd-pages-banner"'));
  assert.ok(html.indexOf('id="fd-pages-banner"') < html.indexOf('<h1>'));
  assert.equal((await root.listShares({ status: 'active' })).shares.length, 1);
  assert.equal((await store.getShareById(scheduled.share.id)).viewCount, 1);

  // Clearing banner removes it; clearing starts_at keeps it active.
  const cleared = await root.updateShare(siteId, scheduled.share.id, { bannerText: null, startsAt: null });
  assert.equal(cleared.share.bannerText, '');
  assert.equal(cleared.share.startsAt, null);
  assert.equal(cleared.share.status, 'active');
  res = await fetch(`${baseUrl}/p/${schedToken}/`);
  html = await res.text();
  assert.equal(res.status, 200);
  assert.ok(!html.includes('id="fd-pages-banner"'));

  // Protected scheduled share: unlock is 404 before start; after start unlock page also carries banner.
  const protectedShare = await root.createShare(siteId, {
    label: 'protected-sched',
    accessCode: 'open-sesame',
    startsAt: new Date(Date.now() + 60000).toISOString(),
    bannerText: 'Protected banner',
  });
  res = await fetch(`${baseUrl}/p/${protectedShare.share.token}/`);
  assert.equal(res.status, 404);
  await root.updateShare(siteId, protectedShare.share.id, { startsAt: new Date(Date.now() - 1000).toISOString() });
  res = await fetch(`${baseUrl}/p/${protectedShare.share.token}/`);
  assert.equal(res.status, 401);
  html = await res.text();
  assert.ok(html.includes('id="fd-pages-banner"'));
  assert.ok(html.includes('Protected banner'));
  const unlockRes = await fetch(`${baseUrl}/p/${protectedShare.share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'open-sesame' }),
  });
  assert.equal(unlockRes.status, 200);
  const unlockCookie = unlockRes.headers.get('set-cookie').split(';')[0];
  res = await fetch(`${baseUrl}/p/${protectedShare.share.token}/`, { headers: { Cookie: unlockCookie } });
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes('id="fd-pages-banner"'));

  // Batch set_access supports starts_at (including per-item expiry check); renew checks starts_at.
  const a = await root.createShare(siteId, { label: 'batch-a' });
  const b = await root.createShare(siteId, { label: 'batch-b', ttlHours: 1 });
  const batchFuture = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  await expectApiError(root.batchShares({ action: 'set_access', shareIds: [a.share.id] }), 400, 'empty_update');
  const partial = await root.batchShares({
    action: 'set_access',
    shareIds: [a.share.id, b.share.id, 'sh_missing'],
    startsAt: batchFuture,
  });
  assert.equal(partial.total, 3);
  assert.equal(partial.succeeded, 1);
  assert.equal(partial.failed, 2);
  assert.equal(partial.results.find((r) => r.shareId === a.share.id).ok, true);
  assert.equal(partial.results.find((r) => r.shareId === b.share.id).code, 'starts_at_after_expiry');
  assert.equal(partial.results.find((r) => r.shareId === 'sh_missing').code, 'share_not_found');
  assert.equal((await store.getShareById(a.share.id)).startsAt.toISOString(), batchFuture);
  assert.equal((await fetch(`${baseUrl}/p/${a.share.token}/`)).status, 404);
  const clearedBatch = await root.batchShares({ action: 'set_access', shareIds: [a.share.id], startsAt: null });
  assert.equal(clearedBatch.succeeded, 1);
  assert.equal((await store.getShareById(a.share.id)).startsAt, null);
  assert.equal((await fetch(`${baseUrl}/p/${a.share.token}/`)).status, 200);
  const renewConflict = await root.batchShares({ action: 'renew', shareIds: [a.share.id], ttlHours: 1 });
  assert.equal(renewConflict.succeeded, 1);
  const d = await root.createShare(siteId, { label: 'batch-d', ttlHours: 24 });
  await root.updateShare(siteId, d.share.id, { startsAt: new Date(Date.now() + 5 * 3600 * 1000).toISOString() });
  const renewFail = await root.batchShares({ action: 'renew', shareIds: [d.share.id], ttlHours: 1 });
  assert.equal(renewFail.failed, 1);
  assert.equal(renewFail.results[0].code, 'starts_at_after_expiry');

  // CSV: 22 columns, scheduled status, url only for active, starts_at & banner_text present and escaped.
  const sched2 = await root.createShare(siteId, { label: 'csv scheduled, with "quote"', startsAt: new Date(Date.now() + 7200 * 1000).toISOString(), bannerText: 'CSV "banner", here' });
  const csv = await root.exportSharesCsv({ q: 'schedule-site', limit: 100 });
  const lines = csv.trimEnd().split('\n').map(parseCsvLine);
  assert.equal(lines[0].length, 24);
  assert.equal(lines[0][20], 'starts_at');
  assert.equal(lines[0][21], 'banner_text');
  const header = lines[0];
  const idx = (name) => header.indexOf(name);
  const rowSched = lines.find((r) => r[idx('id')] === sched2.share.id);
  assert.ok(rowSched);
  assert.equal(rowSched[idx('status')], 'scheduled');
  assert.equal(rowSched[idx('url')], '');
  assert.equal(rowSched[idx('starts_at')], new Date(sched2.share.startsAt).toISOString());
  assert.equal(rowSched[idx('banner_text')], 'CSV "banner", here');
  assert.equal(rowSched[idx('label')], 'csv scheduled, with "quote"');
  const rowActive = lines.find((r) => r[idx('id')] === a.share.id);
  assert.equal(rowActive[idx('status')], 'active');
  assert.ok(rowActive[idx('url')].includes('/p/'));

  // Admin console surface and inline script syntax.
  const adminRes = await fetch(`${baseUrl}/admin`);
  assert.equal(adminRes.status, 200);
  const adminHtml = await adminRes.text();
  assert.ok(adminHtml.includes('v0.14.0'));
  assert.ok(adminHtml.includes('<option value="scheduled">待生效</option>'));
  assert.ok(adminHtml.includes('data-action="share-edit"'));
  assert.ok(adminHtml.includes('定时'));
  assert.ok(adminHtml.includes('横幅'));
  const scriptMatch = adminHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
});

test('webhook site_ids filter: skip other sites, updates, PATCH/clear, test bypass and validation', async (t) => {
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

  const { baseUrl, store } = await startTestServer(t, { trustProxy: true, webhookIntervalMs: 20 });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const siteA = await root.uploadHtmlSite('<html><body>A</body></html>', { name: 'site-a' });
  const siteB = await root.uploadHtmlSite('<html><body>B</body></html>', { name: 'site-b' });
  const idA = siteA.site.id;
  const idB = siteB.site.id;

  await expectApiError(root.createWebhook({ url: webhookUrl, events: ['*'], siteIds: ['bad id!'] }), 400, 'invalid_site_ids');
  await expectApiError(root.createWebhook({ url: webhookUrl, events: ['*'], siteIds: Array.from({ length: 21 }, (_, i) => `sit_${i}`) }), 400, 'too_many_site_ids');
  await expectApiError(root.createWebhook({ url: webhookUrl, events: ['*'], siteIds: 5 }), 400, 'invalid_site_ids');

  const filtered = await root.createWebhook({ url: webhookUrl, description: 'only-a', events: ['site.created', 'share.created', 'share.updated'], siteIds: [idA] });
  assert.deepEqual(filtered.webhook.siteIds, [idA]);
  const global = await root.createWebhook({ url: webhookUrl, description: 'global', events: ['site.created', 'share.created', 'share.updated'] });
  assert.deepEqual(global.webhook.siteIds, []);

  // Site updates/shares on A deliver to filtered; B only to global.
  await root.updateSite(idA, { tags: ['filtered'] });
  const shareA = await root.createShare(idA, { label: 'A-share' });
  const shareB = await root.createShare(idB, { label: 'B-share' });
  await root.updateShare(idA, shareA.share.id, { label: 'A-share-updated' });
  await waitFor(async () => {
    const da = await store.listWebhookDeliveries(filtered.webhook.id);
    const dg = await store.listWebhookDeliveries(global.webhook.id);
    return da.length >= 2 && dg.length >= 3;
  });
  const delA = await store.listWebhookDeliveries(filtered.webhook.id);
  const delG = await store.listWebhookDeliveries(global.webhook.id);
  // siteA was uploaded before the webhooks existed, so filtered sees new share + update only.
  assert.equal(delA.length, 2);
  assert.deepEqual(delA.map((d) => d.event).sort(), ['share.created', 'share.updated']);
  assert.deepEqual(delG.map((d) => d.event).sort(), ['share.created', 'share.created', 'share.updated']);
  for (const d of delA) assert.equal(d.payload.data.share.siteId, idA);
  assert.ok(delG.some((d) => d.payload.data.share?.siteId === idB));

  // PATCH site_ids to B: A events no longer delivered, B events are.
  const patched = await root.updateWebhook(filtered.webhook.id, { siteIds: [idB] });
  assert.deepEqual(patched.webhook.siteIds, [idB]);
  const shareA2 = await root.createShare(idA, { label: 'A2' });
  const shareB2 = await root.createShare(idB, { label: 'B2' });
  await waitFor(async () => {
    const d = await store.listWebhookDeliveries(filtered.webhook.id);
    return d.some((x) => x.payload.data.share?.id === shareB2.share.id);
  });
  const delA2 = await store.listWebhookDeliveries(filtered.webhook.id);
  assert.ok(!delA2.some((d) => d.payload.data.share?.id === shareA2.share.id));
  assert.ok(delA2.some((d) => d.payload.data.share?.id === shareB2.share.id));

  // Explicit webhook test bypasses the site filter.
  const testDelivery = await root.testWebhook(filtered.webhook.id);
  assert.equal(testDelivery.delivery.event, 'webhook.test');

  // Clear filter -> all sites delivered again.
  const cleared = await root.updateWebhook(filtered.webhook.id, { siteIds: [] });
  assert.deepEqual(cleared.webhook.siteIds, []);
  const shareA3 = await root.createShare(idA, { label: 'A3' });
  await waitFor(async () => {
    const d = await store.listWebhookDeliveries(filtered.webhook.id);
    return d.some((x) => x.payload.data.share?.id === shareA3.share.id);
  });

  // String comma input accepted and deduped on create; GET serializes siteIds.
  const csvFiltered = await root.createWebhook({ url: webhookUrl, events: ['share.created'], siteIds: `${idA}, ${idA}, ${idB}` });
  assert.deepEqual(csvFiltered.webhook.siteIds, [idA, idB]);
  const listed = await root.listWebhooks();
  assert.deepEqual(listed.webhooks.find((w) => w.id === csvFiltered.webhook.id).siteIds, [idA, idB]);
  assert.deepEqual(listed.webhooks.find((w) => w.id === global.webhook.id).siteIds, []);

  // Admin console carries site filter controls and script parses.
  const adminHtml = await (await fetch(`${baseUrl}/admin`)).text();
  assert.ok(adminHtml.includes('id="webhook-site-ids"'));
  assert.ok(adminHtml.includes('data-action="webhook-sites"'));
  const scriptMatch = adminHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
});

test('per-site max_versions retention: PATCH pruning, pinned/scheduled protection, inheritance and clone', async (t) => {
  const { baseUrl, store } = await startTestServer(t, { trustProxy: true, maxSiteVersions: 2 });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const site = await root.uploadHtmlSite('<html><body>v1</body></html>', { name: 'retention-site' });
  const siteId = site.site.id;
  assert.equal(site.site.maxVersions, null);
  await root.uploadHtmlVersion(siteId, '<html><body>v2</body></html>');
  await root.uploadHtmlVersion(siteId, '<html><body>v3</body></html>');
  let versions = (await root.listVersions(siteId)).versions.map((v) => v.version).sort((a, b) => b - a);
  assert.deepEqual(versions, [3, 2]); // global default 2 applied on upload

  // Invalid values rejected.
  for (const bad of [0, -1, 101, 1.5, 'abc', true]) {
    await expectApiError(root.updateSite(siteId, { maxVersions: bad }), 400, 'invalid_max_versions');
  }

  // Override 3: next uploads keep 3 versions even though global is 2.
  const set3 = await root.updateSite(siteId, { maxVersions: 3 });
  assert.equal(set3.site.maxVersions, 3);
  await root.uploadHtmlVersion(siteId, '<html><body>v4</body></html>');
  versions = (await root.listVersions(siteId)).versions.map((v) => v.version).sort((a, b) => b - a);
  assert.deepEqual(versions, [4, 3, 2]);

  // Lowering to 2 prunes immediately (v2 removed).
  const set2 = await root.updateSite(siteId, { max_versions: 2 });
  assert.equal(set2.site.maxVersions, 2);
  versions = (await root.listVersions(siteId)).versions.map((v) => v.version).sort((a, b) => b - a);
  assert.deepEqual(versions, [4, 3]);
  assert.equal(await store.getSiteVersion(siteId, 2), null);

  // Active pinned share protects its version beyond the site limit.
  const pinned = await root.createShare(siteId, { label: 'pin v3', pinnedVersion: 3 });
  await root.uploadHtmlVersion(siteId, '<html><body>v5</body></html>');
  versions = (await root.listVersions(siteId)).versions.map((v) => v.version).sort((a, b) => b - a);
  assert.deepEqual(versions, [5, 4, 3]);

  // Scheduled pinned share also protects its pinned version before it starts.
  const scheduledPin = await root.createShare(siteId, {
    label: 'scheduled pin v4',
    pinnedVersion: 4,
    startsAt: new Date(Date.now() + 3600 * 1000).toISOString(),
  });
  await root.uploadHtmlVersion(siteId, '<html><body>v6</body></html>');
  versions = (await root.listVersions(siteId)).versions.map((v) => v.version).sort((a, b) => b - a);
  assert.deepEqual(versions, [6, 5, 4, 3]);

  // Revoking both pins lets the next upload prune back to the top 2 + current.
  await root.revokeShare(siteId, pinned.share.id);
  await root.revokeShare(siteId, scheduledPin.share.id);
  await root.uploadHtmlVersion(siteId, '<html><body>v7</body></html>');
  versions = (await root.listVersions(siteId)).versions.map((v) => v.version).sort((a, b) => b - a);
  assert.deepEqual(versions, [7, 6]);

  // maxVersions=1 keeps only the current version; null inherits global 2 again.
  const set1 = await root.updateSite(siteId, { maxVersions: 1 });
  assert.equal(set1.site.maxVersions, 1);
  versions = (await root.listVersions(siteId)).versions.map((v) => v.version).sort((a, b) => b - a);
  assert.deepEqual(versions, [7]);
  const cleared = await root.updateSite(siteId, { maxVersions: null });
  assert.equal(cleared.site.maxVersions, null);
  await root.uploadHtmlVersion(siteId, '<html><body>v8</body></html>');
  await root.uploadHtmlVersion(siteId, '<html><body>v9</body></html>');
  versions = (await root.listVersions(siteId)).versions.map((v) => v.version).sort((a, b) => b - a);
  assert.deepEqual(versions, [9, 8]);

  // Clone preserves the site-level maxVersions setting.
  await root.updateSite(siteId, { maxVersions: 3 });
  const cloned = await root.cloneSite(siteId);
  assert.equal(cloned.site.maxVersions, 3);
  assert.equal((await root.getSite(cloned.site.id)).site.maxVersions, 3);
  const listed = await root.listSites({ q: 'retention-site' });
  assert.ok(listed.sites.every((s) => s.maxVersions === 3));

  // Admin console site detail carries version-retention control; script parses.
  const adminHtml = await (await fetch(`${baseUrl}/admin`)).text();
  assert.ok(adminHtml.includes('data-action="site-version-limit"'));
  assert.ok(adminHtml.includes('设置版本保留'));
  const scriptMatch = adminHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
});

test('audit time range, offset pagination, CSV export metadata and metrics uptime', async (t) => {
  const { baseUrl, store } = await startTestServer(t, { trustProxy: true });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const site = await root.uploadHtmlSite('<html><body>audit</body></html>', { name: 'audit-site' });
  const share = await root.createShare(site.site.id, { label: 'audit-share' });
  await root.revokeShare(site.site.id, share.share.id);

  // Add two synthetic audit rows at deterministic timestamps.
  await store.audit('synthetic.old', 'system', 'old-1', { month: 'jan' });
  await store.audit('synthetic.june', 'system', 'june-1', { month: 'jun' });
  store.auditLog[store.auditLog.length - 2].at = new Date('2026-01-15T10:00:00.000Z');
  store.auditLog[store.auditLog.length - 1].at = new Date('2026-06-15T10:00:00.000Z');

  const page1 = await root.listAudit({ limit: 2, offset: 0 });
  assert.equal(page1.limit, 2);
  assert.equal(page1.offset, 0);
  assert.equal(page1.from, null);
  assert.equal(page1.to, null);
  assert.ok(page1.total >= 5);
  assert.equal(page1.events.length, 2);
  const page2 = await root.listAudit({ limit: 2, offset: 2 });
  const page3 = await root.listAudit({ limit: 2, offset: 4 });
  const ids = [...page1.events, ...page2.events, ...page3.events].map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, Math.min(5, page1.total));
  assert.equal((await root.listAudit({ limit: 100, offset: 10000 })).events.length, 0);
  assert.equal((await root.listAudit({ limit: 100, offset: 10000 })).total, page1.total);

  // Time range filters: precise ISO, date-only, action + range combinations.
  const june = await root.listAudit({ from: '2026-06-01T00:00:00Z', to: '2026-06-30T23:59:59.999Z' });
  assert.equal(june.total, 1);
  assert.equal(june.events[0].action, 'synthetic.june');
  assert.equal(june.from, '2026-06-01T00:00:00.000Z');
  assert.equal(june.to, '2026-06-30T23:59:59.999Z');
  const janDateOnly = await root.listAudit({ action: 'synthetic.old', from: '2026-01-01', to: '2026-01-31' });
  assert.equal(janDateOnly.total, 1);
  assert.equal(janDateOnly.events[0].action, 'synthetic.old');
  assert.equal(janDateOnly.from, '2026-01-01T00:00:00.000Z');
  assert.equal(janDateOnly.to, '2026-01-31T23:59:59.999Z');
  const future = await root.listAudit({ from: '2099-01-01' });
  assert.equal(future.total, 0);
  assert.equal(future.events.length, 0);
  const past = await root.listAudit({ to: '2000-01-01' });
  assert.equal(past.total, 0);
  const today = new Date().toISOString().slice(0, 10);
  const recent = await root.listAudit({ from: today, to: today, limit: 100 });
  assert.ok(recent.total >= 3);
  assert.equal((await root.listAudit({ from: '2026-06-15T10:00:00Z', to: '2026-06-15T10:00:00Z' })).total, 1);

  await expectApiError(root.listAudit({ from: 'nope' }), 400, 'invalid_time_range');
  await expectApiError(root.listAudit({ to: 'not-a-date' }), 400, 'invalid_time_range');
  await expectApiError(root.listAudit({ from: '2026-06-01', to: '2026-01-01' }), 400, 'invalid_time_range');

  // CSV export honors from/to/offset and returns X-Total-Count.
  const exportRes = await fetch(`${baseUrl}/v1/audit/export?from=2026-01-01&to=2026-01-31&format=csv`, { headers: authHeaders });
  assert.equal(exportRes.status, 200);
  assert.equal(exportRes.headers.get('x-total-count'), '1');
  const csvLines = (await exportRes.text()).trimEnd().split('\n');
  assert.equal(csvLines[0], 'id,at,action,subject_type,subject_id,detail');
  assert.equal(csvLines.length, 2);
  assert.ok(csvLines[1].includes('synthetic.old'));
  const exportJune = await fetch(`${baseUrl}/v1/audit/export?from=2026-06-01T00:00:00Z&to=2026-06-30T23:59:59Z&offset=1&format=csv`, { headers: authHeaders });
  assert.equal(exportJune.headers.get('x-total-count'), '1');
  assert.equal((await exportJune.text()).trimEnd().split('\n').length, 1);
  const badExport = await fetch(`${baseUrl}/v1/audit/export?from=bad`, { headers: authHeaders });
  await expectErrorResponse(badExport, 400, 'invalid_time_range');

  // Admin audit controls and script parse.
  const adminHtml = await (await fetch(`${baseUrl}/admin`)).text();
  assert.ok(adminHtml.includes('id="audit-from"'));
  assert.ok(adminHtml.includes('id="audit-to"'));
  assert.ok(adminHtml.includes('id="audit-offset"'));
  const scriptMatch = adminHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  // /metrics uptime is process uptime, not per-request duration.
  const first = await (await fetch(`${baseUrl}/metrics`)).text();
  const uptimeOf = (text) => Number(/^fd_pages_uptime_seconds (\d+)$/m.exec(text)[1]);
  assert.ok(uptimeOf(first) >= 0);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const second = await (await fetch(`${baseUrl}/metrics`)).text();
  assert.ok(uptimeOf(second) >= 1, `expected uptime >= 1, got ${uptimeOf(second)}`);
});