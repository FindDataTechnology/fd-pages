import assert from 'node:assert/strict';
import test from 'node:test';

import { createPagesClient } from '../sdk/fd-pages-client.js';
import { createSiteWithShare, makeZip, startTestServer, TEST_TOKEN, uploadZip } from './helpers.js';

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

async function getSiteDetail(baseUrl, siteId) {
  return (await fetch(`${baseUrl}/v1/sites/${siteId}`, { headers: authHeaders })).json();
}

test('share max_views caps document views, ignores HEAD/assets, and can be edited or cleared', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const uploadRes = await uploadZip(baseUrl, {
    'index.html': '<html><body>limited content</body></html>',
    'style.css': 'body { color: #111; }',
    'app.js': 'console.log("asset")',
  });
  assert.equal(uploadRes.status, 201);
  const { site } = await uploadRes.json();

  const invalidZero = await createShare(baseUrl, site.id, { max_views: 0 });
  assert.equal(invalidZero.res.status, 400);
  assert.equal(invalidZero.body.error.code, 'invalid_max_views');
  const invalidFloat = await createShare(baseUrl, site.id, { max_views: 1.5 });
  assert.equal(invalidFloat.res.status, 400);
  assert.equal(invalidFloat.body.error.code, 'invalid_max_views');
  const invalidString = await createShare(baseUrl, site.id, { max_views: 'ten' });
  assert.equal(invalidString.res.status, 400);

  const created = await createShare(baseUrl, site.id, { ttl_hours: 24, label: 'limited', max_views: 2 });
  assert.equal(created.res.status, 201);
  const share = created.body.share;
  assert.equal(share.maxViews, 2);
  assert.equal(share.remainingViews, 2);
  assert.equal(share.viewCount, 0);

  // HEAD does not consume a view.
  const head1 = await fetch(`${baseUrl}/p/${share.token}/`, { method: 'HEAD' });
  assert.equal(head1.status, 200);
  let detail = await getSiteDetail(baseUrl, site.id);
  assert.equal(detail.shares[0].viewCount, 0);
  assert.equal(detail.shares[0].remainingViews, 2);

  const view1 = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(view1.status, 200);
  assert.match(await view1.text(), /limited content/);
  const view2 = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(view2.status, 200);
  detail = await getSiteDetail(baseUrl, site.id);
  assert.equal(detail.shares[0].viewCount, 2);
  assert.equal(detail.shares[0].remainingViews, 0);

  const view3 = await fetch(`${baseUrl}/p/${share.token}/`);
  assert.equal(view3.status, 410);
  const limitedHtml = await view3.text();
  assert.match(limitedHtml, /访问次数已达上限/);
  assert.equal(limitedHtml.includes('limited content'), false);
  const head2 = await fetch(`${baseUrl}/p/${share.token}/`, { method: 'HEAD' });
  assert.equal(head2.status, 410);

  // Assets of the last rendered page remain reachable after the document limit.
  const asset = await fetch(`${baseUrl}/p/${share.token}/app.js`);
  assert.equal(asset.status, 200);
  assert.match(await asset.text(), /console\.log/);
  const css = await fetch(`${baseUrl}/p/${share.token}/style.css`);
  assert.equal(css.status, 200);

  // Clearing max_views reopens the link, then lowering it below viewCount locks again.
  const clearRes = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ max_views: null }),
  });
  assert.equal(clearRes.status, 200);
  const cleared = (await clearRes.json()).share;
  assert.equal(cleared.maxViews, null);
  assert.equal(cleared.remainingViews, null);
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/`)).status, 200);

  const tighten = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ max_views: 1 }),
  });
  assert.equal(tighten.status, 200);
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/`)).status, 410);

  const raise = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ max_views: 5 }),
  });
  assert.equal(raise.status, 200);
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/`)).status, 200); // count 4
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/`)).status, 200); // count 5
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/`)).status, 410);

  const badPatch = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ max_views: -2 }),
  });
  assert.equal(badPatch.status, 400);
  assert.equal((await badPatch.json()).error.code, 'invalid_max_views');

  const audit = await (await fetch(`${baseUrl}/v1/audit?action=share.update&subject_id=${share.id}`, {
    headers: authHeaders,
  })).json();
  assert.ok(audit.events.some((e) => e.detail.maxViews === 5));

  // One-shot publish supports max_views too.
  const publishZip = makeZip({ 'index.html': '<html><body>publish limited</body></html>' });
  const publishRes = await fetch(`${baseUrl}/v1/publish?name=publimit&ttl_hours=12&max_views=1`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: publishZip,
  });
  assert.equal(publishRes.status, 201);
  const published = await publishRes.json();
  assert.equal(published.share.maxViews, 1);
  assert.equal((await fetch(`${baseUrl}/p/${published.share.token}/`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/p/${published.share.token}/`)).status, 410);
  const badPublish = await fetch(`${baseUrl}/v1/publish?name=bad&max_views=abc`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: makeZip({ 'index.html': '<html><body>bad</body></html>' }),
  });
  assert.equal(badPublish.status, 400);
  assert.equal((await badPublish.json()).error.code, 'invalid_max_views');
});

test('static files support HTTP Range requests, 416 and conditional 304', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const payload = '0123456789abcdefghijklmnopqrstuvwxyz'; // 36 bytes
  const { share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>range site</body></html>',
    'data.txt': payload,
  });
  const url = `${baseUrl}/p/${share.token}/data.txt`;

  const full = await fetch(url);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(await full.text(), payload);
  const etag = full.headers.get('etag');
  assert.ok(etag);

  const part = await fetch(url, { headers: { Range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 0-9/36');
  assert.equal(part.headers.get('content-length'), '10');
  assert.equal(await part.text(), '0123456789');

  const open = await fetch(url, { headers: { Range: 'bytes=30-' } });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get('content-range'), 'bytes 30-35/36');
  assert.equal(await open.text(), 'uvwxyz');

  const suffix = await fetch(url, { headers: { Range: 'bytes=-5' } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes 31-35/36');
  assert.equal(await suffix.text(), 'vwxyz');

  const clamped = await fetch(url, { headers: { Range: 'bytes=0-999' } });
  assert.equal(clamped.status, 206);
  assert.equal(clamped.headers.get('content-range'), 'bytes 0-35/36');
  assert.equal(await clamped.text(), payload);

  const outOfRange = await fetch(url, { headers: { Range: 'bytes=99-' } });
  assert.equal(outOfRange.status, 416);
  assert.equal(outOfRange.headers.get('content-range'), 'bytes */36');
  assert.equal((await outOfRange.text()).length, 0);

  const malformed = await fetch(url, { headers: { Range: 'bytes=abc' } });
  assert.equal(malformed.status, 416);

  const multi = await fetch(url, { headers: { Range: 'bytes=0-1,4-5' } });
  assert.equal(multi.status, 200);
  assert.equal(await multi.text(), payload);

  const headRange = await fetch(url, { method: 'HEAD', headers: { Range: 'bytes=0-3' } });
  assert.equal(headRange.status, 206);
  assert.equal(headRange.headers.get('content-range'), 'bytes 0-3/36');
  assert.equal((await headRange.text()).length, 0);

  const notModified = await fetch(url, { headers: { 'If-None-Match': etag } });
  assert.equal(notModified.status, 304);
});

test('unlock endpoint accepts JSON and lock clears the unlock cookie', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const { site, share } = await createSiteWithShare(t, baseUrl, {
    'index.html': '<html><body>json unlock secret</body></html>',
  });
  const patch = await fetch(`${baseUrl}/v1/sites/${site.id}/shares/${share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ access_code: 'json-code' }),
  });
  assert.equal(patch.status, 200);

  const wrong = await fetch(`${baseUrl}/p/${share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'bad-code' }),
  });
  assert.equal(wrong.status, 401);
  assert.match(wrong.headers.get('content-type'), /application\/json/);
  const wrongBody = await wrong.json();
  assert.equal(wrongBody.error.code, 'invalid_access_code');

  const ok = await fetch(`${baseUrl}/p/${share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ code: 'json-code' }),
  });
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.unlocked, true);
  assert.equal(okBody.share.id, share.id);
  assert.equal(okBody.share.token, undefined);
  assert.equal(okBody.share.accessCodeHash, undefined);
  const setCookie = ok.headers.get('set-cookie') || '';
  assert.match(setCookie, /fd_pages_unlock=/);
  assert.match(setCookie, /HttpOnly/);
  const cookie = setCookie.split(';')[0];
  const page = await fetch(`${baseUrl}/p/${share.token}/`, { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /json unlock secret/);

  const lock = await fetch(`${baseUrl}/p/${share.token}/lock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(lock.status, 200);
  const lockBody = await lock.json();
  assert.equal(lockBody.ok, true);
  assert.equal(lockBody.locked, true);
  const clearCookie = lock.headers.get('set-cookie') || '';
  assert.match(clearCookie, /fd_pages_unlock=;/);
  assert.match(clearCookie, /Max-Age=0/);
  assert.match(clearCookie, new RegExp(`Path=/p/${share.token}`));
  assert.equal((await fetch(`${baseUrl}/p/${share.token}/`)).status, 401);

  const htmlLock = await fetch(`${baseUrl}/p/${share.token}/lock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: '',
    redirect: 'manual',
  });
  assert.equal(htmlLock.status, 303);
  assert.equal(htmlLock.headers.get('location'), `/p/${share.token}/`);
  assert.match(htmlLock.headers.get('set-cookie'), /Max-Age=0/);

  // Unprotected share JSON unlock returns ok without needing a code; invalid token returns JSON 404.
  const pub = await fetch(`${baseUrl}/v1/publish?name=unlocked`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: makeZip({ 'index.html': '<html><body>open</body></html>' }),
  });
  const pubBody = await pub.json();
  const noCode = await fetch(`${baseUrl}/p/${pubBody.share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(noCode.status, 200);
  assert.equal((await noCode.json()).ok, true);
  const missing = await fetch(`${baseUrl}/p/${'a'.repeat(32)}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'whatever' }),
  });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, 'share_not_found');

  // JSON rate limit returns a JSON error instead of the HTML page.
  const limitedServer = await startTestServer(t, { unlockLimitPerWindow: 1, unlockWindowMs: 60_000 });
  const limited = await createSiteWithShare(t, limitedServer.baseUrl, {
    'index.html': '<html><body>limited unlock</body></html>',
  });
  await fetch(`${limitedServer.baseUrl}/v1/sites/${limited.site.id}/shares/${limited.share.id}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({ access_code: 'abcd' }),
  });
  const first = await fetch(`${limitedServer.baseUrl}/p/${limited.share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'nope' }),
  });
  assert.equal(first.status, 401);
  const second = await fetch(`${limitedServer.baseUrl}/p/${limited.share.token}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'abcd' }),
  });
  assert.equal(second.status, 429);
  assert.equal((await second.json()).error.code, 'rate_limited');
});

test('analytics exposes per-site and per-share leaderboards with site filtering', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const uploadA = await fetch(`${baseUrl}/v1/sites?name=alpha-site&owner=team-a&project_id=prj-a&source=facet`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: makeZip({ 'index.html': '<html><body>alpha</body></html>' }),
  });
  const siteA = (await uploadA.json()).site;
  const uploadB = await fetch(`${baseUrl}/v1/sites?name=beta-site&owner=team-b&project_id=prj-b&source=tide`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/zip' },
    body: makeZip({ 'index.html': '<html><body>beta</body></html>' }),
  });
  const siteB = (await uploadB.json()).site;
  const shareA = (await createShare(baseUrl, siteA.id, { label: 'alpha-share', ttl_hours: 24 })).body.share;
  const shareB = (await createShare(baseUrl, siteB.id, { label: 'beta-share', ttl_hours: 24 })).body.share;

  for (let i = 0; i < 2; i += 1) assert.equal((await fetch(`${baseUrl}/p/${shareA.token}/`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/p/${shareB.token}/`)).status, 200);
  const today = new Date().toISOString().slice(0, 10);

  const viewsA = await (await fetch(`${baseUrl}/v1/analytics/views?days=7&site_id=${siteA.id}`, {
    headers: authHeaders,
  })).json();
  assert.equal(viewsA.siteId, siteA.id);
  assert.equal(viewsA.totalViews, 2);
  assert.equal(viewsA.days.length, 7);
  assert.equal(viewsA.days[6].day, today);
  assert.equal(viewsA.days[6].views, 2);
  const viewsAll = await (await fetch(`${baseUrl}/v1/analytics/views?days=7`, { headers: authHeaders })).json();
  assert.equal(viewsAll.totalViews, 3);

  const sitesRes = await fetch(`${baseUrl}/v1/analytics/sites?days=7&limit=10`, { headers: authHeaders });
  assert.equal(sitesRes.status, 200);
  const sitesBody = await sitesRes.json();
  assert.equal(sitesBody.range.days, 7);
  assert.equal(sitesBody.range.to, today);
  assert.equal(sitesBody.sites.length, 2);
  assert.equal(sitesBody.sites[0].siteId, siteA.id);
  assert.equal(sitesBody.sites[0].name, 'alpha-site');
  assert.equal(sitesBody.sites[0].owner, 'team-a');
  assert.equal(sitesBody.sites[0].projectId, 'prj-a');
  assert.equal(sitesBody.sites[0].source, 'facet');
  assert.equal(sitesBody.sites[0].views, 2);
  assert.equal(sitesBody.sites[0].shares, 1);
  assert.equal(sitesBody.sites[1].siteId, siteB.id);
  assert.equal(sitesBody.sites[1].views, 1);
  const limited = await (await fetch(`${baseUrl}/v1/analytics/sites?days=7&limit=1`, { headers: authHeaders })).json();
  assert.equal(limited.sites.length, 1);
  assert.equal(limited.sites[0].siteId, siteA.id);

  const sharesRes = await fetch(`${baseUrl}/v1/analytics/shares?days=7&site_id=${siteA.id}`, {
    headers: authHeaders,
  });
  assert.equal(sharesRes.status, 200);
  const sharesBody = await sharesRes.json();
  assert.equal(sharesBody.siteId, siteA.id);
  assert.equal(sharesBody.shares.length, 1);
  assert.equal(sharesBody.shares[0].shareId, shareA.id);
  assert.equal(sharesBody.shares[0].siteId, siteA.id);
  assert.equal(sharesBody.shares[0].label, 'alpha-share');
  assert.equal(sharesBody.shares[0].siteName, 'alpha-site');
  assert.equal(sharesBody.shares[0].views, 2);
  assert.equal(sharesBody.shares[0].viewCount, 2);
  const allSharesAnalytics = await (await fetch(`${baseUrl}/v1/analytics/shares?days=7`, {
    headers: authHeaders,
  })).json();
  assert.equal(allSharesAnalytics.shares.length, 2);
  assert.equal(allSharesAnalytics.shares[0].shareId, shareA.id);

  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const sdkSites = await client.getSiteAnalytics({ days: 7, limit: 5 });
  assert.equal(sdkSites.sites[0].siteId, siteA.id);
  const sdkShares = await client.getShareAnalytics({ days: 7, siteId: siteB.id });
  assert.equal(sdkShares.shares[0].shareId, shareB.id);
  const sdkViews = await client.getDailyViews({ days: 3, siteId: siteA.id });
  assert.equal(sdkViews.totalViews, 2);
});

test('global shares endpoint filters by status, metadata and paginates', async (t) => {
  const { baseUrl, store } = await startTestServer(t);
  async function publish(name, meta) {
    const qs = new URLSearchParams({ name, ...meta });
    const res = await fetch(`${baseUrl}/v1/sites?${qs.toString()}`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/zip' },
      body: makeZip({ 'index.html': `<html><body>${name}</body></html>` }),
    });
    const data = await res.json();
    return data.site.id;
  }
  const siteA = await publish('global-a', { owner: 'team-a', project_id: 'prj-1', task_id: 'task-1', source: 'facet' });
  const shareA1 = (await createShare(baseUrl, siteA, { label: 'a-active', ttl_hours: 24, max_views: 9 })).body.share;
  const shareA2 = (await createShare(baseUrl, siteA, { label: 'a-revoked', ttl_hours: 24 })).body.share;
  await fetch(`${baseUrl}/v1/sites/${siteA}/shares/${shareA2.id}`, { method: 'DELETE', headers: authHeaders });
  const siteB = await publish('global-b', { owner: 'team-b', source: 'tide' });
  const shareB = (await createShare(baseUrl, siteB, { label: 'b-expired', ttl_hours: 24 })).body.share;
  store.shares.get(shareB.id).expiresAt = new Date(Date.now() - 60_000);

  const all = await fetch(`${baseUrl}/v1/shares`, { headers: authHeaders });
  assert.equal(all.status, 200);
  const allBody = await all.json();
  assert.equal(allBody.total, 3);
  assert.equal(allBody.shares.length, 3);
  assert.equal(allBody.limit, 50);
  assert.equal(allBody.offset, 0);
  const foundA1 = allBody.shares.find((s) => s.id === shareA1.id);
  assert.ok(foundA1);
  assert.equal(foundA1.maxViews, 9);
  assert.equal(foundA1.remainingViews, 9);
  assert.equal(foundA1.site.id, siteA);
  assert.equal(foundA1.site.name, 'global-a');
  assert.equal(foundA1.site.owner, 'team-a');
  assert.equal(foundA1.site.projectId, 'prj-1');
  assert.equal(foundA1.site.taskId, 'task-1');
  assert.equal(foundA1.site.source, 'facet');
  const foundRevoked = allBody.shares.find((s) => s.id === shareA2.id);
  assert.ok(foundRevoked.revokedAt);
  assert.equal(foundRevoked.url, undefined);
  const foundExpired = allBody.shares.find((s) => s.id === shareB.id);
  assert.equal(foundExpired.site.owner, 'team-b');

  const active = await (await fetch(`${baseUrl}/v1/shares?status=active`, { headers: authHeaders })).json();
  assert.deepEqual(active.shares.map((s) => s.id), [shareA1.id]);
  assert.equal(active.total, 1);
  const revoked = await (await fetch(`${baseUrl}/v1/shares?status=revoked`, { headers: authHeaders })).json();
  assert.deepEqual(revoked.shares.map((s) => s.id), [shareA2.id]);
  const expired = await (await fetch(`${baseUrl}/v1/shares?status=expired`, { headers: authHeaders })).json();
  assert.deepEqual(expired.shares.map((s) => s.id), [shareB.id]);
  const allExplicit = await (await fetch(`${baseUrl}/v1/shares?status=all`, { headers: authHeaders })).json();
  assert.equal(allExplicit.total, 3);

  const byOwner = await (await fetch(`${baseUrl}/v1/shares?owner=team-a`, { headers: authHeaders })).json();
  assert.equal(byOwner.total, 2);
  assert.ok(byOwner.shares.every((s) => s.siteId === siteA));
  const bySite = await (await fetch(`${baseUrl}/v1/shares?site_id=${siteB}`, { headers: authHeaders })).json();
  assert.equal(bySite.total, 1);
  assert.equal(bySite.shares[0].id, shareB.id);
  const bySource = await (await fetch(`${baseUrl}/v1/shares?source=tide`, { headers: authHeaders })).json();
  assert.equal(bySource.total, 1);
  const byProjectTask = await (await fetch(`${baseUrl}/v1/shares?project_id=prj-1&task_id=task-1`, {
    headers: authHeaders,
  })).json();
  assert.equal(byProjectTask.total, 2);

  const page1 = await (await fetch(`${baseUrl}/v1/shares?limit=1&offset=0`, { headers: authHeaders })).json();
  assert.equal(page1.total, 3);
  assert.equal(page1.shares.length, 1);
  assert.equal(page1.limit, 1);
  const page2 = await (await fetch(`${baseUrl}/v1/shares?limit=1&offset=1`, { headers: authHeaders })).json();
  assert.equal(page2.total, 3);
  assert.equal(page2.shares.length, 1);
  assert.notEqual(page2.shares[0].id, page1.shares[0].id);
  const pastEnd = await (await fetch(`${baseUrl}/v1/shares?limit=10&offset=99`, { headers: authHeaders })).json();
  assert.equal(pastEnd.total, 3);
  assert.equal(pastEnd.shares.length, 0);

  const badStatus = await fetch(`${baseUrl}/v1/shares?status=weird`, { headers: authHeaders });
  assert.equal(badStatus.status, 400);
  assert.equal((await badStatus.json()).error.code, 'invalid_status');

  const client = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const sdkList = await client.listShares({ owner: 'team-a', status: 'active', limit: 10 });
  assert.equal(sdkList.total, 1);
  assert.equal(sdkList.shares[0].id, shareA1.id);
});