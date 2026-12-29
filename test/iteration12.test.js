import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import {
  AccessPolicyError,
  clientIpAllowed,
  normalizeClientIp,
  parseAllowedCidrs,
  parseCidr,
} from '../src/access-policy.js';
import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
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

test('access policy helpers: CIDR canonicalisation, IPv4/IPv6/mapped matching and limits', () => {
  assert.equal(normalizeClientIp('::ffff:203.0.113.5'), '203.0.113.5');
  assert.equal(normalizeClientIp('203.0.113.5:1234'), '203.0.113.5');
  assert.equal(normalizeClientIp('[2001:db8::1]:443'), '2001:db8::1');
  assert.equal(normalizeClientIp('not-an-ip'), null);
  assert.equal(parseCidr('::ffff:198.51.100.0/120').canonical, '198.51.100.0/24');

  const allowed = parseAllowedCidrs([
    '203.0.113.9',
    ' 203.0.113.0/24 ',
    '203.0.113.42/24',
    '2001:0db8:0:0:0:0:0:0/32',
    '::ffff:198.51.100.0/120',
  ]);
  assert.deepEqual(allowed, [
    '203.0.113.9/32',
    '203.0.113.0/24',
    '2001:db8::/32',
    '198.51.100.0/24',
  ]);
  assert.deepEqual(parseAllowedCidrs('198.51.100.0/24, 203.0.113.7'), [
    '198.51.100.0/24',
    '203.0.113.7/32',
  ]);
  assert.deepEqual(parseAllowedCidrs(''), []);
  assert.deepEqual(parseAllowedCidrs(null), []);
  assert.equal(clientIpAllowed([], 'anything'), true);
  assert.equal(clientIpAllowed(allowed, '203.0.113.0'), true);
  assert.equal(clientIpAllowed(allowed, '203.0.113.255'), true);
  assert.equal(clientIpAllowed(allowed, '203.0.114.1'), false);
  assert.equal(clientIpAllowed(allowed, '::ffff:203.0.113.5'), true);
  assert.equal(clientIpAllowed(allowed, '2001:db8::ffff'), true);
  assert.equal(clientIpAllowed(allowed, '2001:db9::1'), false);
  assert.equal(clientIpAllowed(allowed, 'not-an-ip'), false);

  assert.throws(() => parseAllowedCidrs(['999.1.1.1/24']), (e) => e instanceof AccessPolicyError && e.code === 'invalid_allowed_cidrs');
  assert.throws(() => parseAllowedCidrs(['10.0.0.0/33']), (e) => e.code === 'invalid_allowed_cidrs');
  assert.throws(() => parseAllowedCidrs(['2001:db8::/129']), (e) => e.code === 'invalid_allowed_cidrs');
  assert.throws(() => parseAllowedCidrs(['not-a-cidr']), (e) => e.code === 'invalid_allowed_cidrs');
  assert.throws(() => parseAllowedCidrs([123]), (e) => e.code === 'invalid_allowed_cidrs');
  assert.throws(() => parseAllowedCidrs('10.0.0.0/8,10.1.0.0/16,10.2.0.0/16', { max: 2 }), (e) => e.code === 'too_many_allowed_cidrs');
});

test('pinned-version shares: serve historical/draft versions (including version-level SPA), patch/clear, protect from delete and prune', async (t) => {
  const { baseUrl, store } = await startTestServer(t, { trustProxy: true });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const v1 = '<html><body><h1>pinned preview v1</h1></body></html>';
  const v2 = '<html><body><h1>pinned preview v2 spa</h1></body></html>';
  const created = await root.uploadHtmlSite(v1, { name: 'pin-site' });
  const siteId = created.site.id;
  const draft = await root.uploadHtmlVersion(siteId, v2, { note: 'approval draft', activate: false, spa: true });
  assert.equal(draft.version.version, 2);
  assert.equal(draft.version.isCurrent, false);

  const pinned = await root.createShare(siteId, { label: 'preview v2', pinnedVersion: 2 });
  assert.equal(pinned.share.pinnedVersion, 2);
  assert.deepEqual(pinned.share.allowedCidrs, []);
  const pinnedUrl = `${baseUrl}/p/${pinned.share.token}/`;
  let page = await fetch(pinnedUrl);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('pinned preview v2 spa'));
  // v2 version has spa=true while site.spa is still false: SPA fallback follows the pinned version.
  page = await fetch(`${pinnedUrl}client/route`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('pinned preview v2 spa'));

  const plain = await root.createShare(siteId, { label: 'current v1' });
  assert.equal(plain.share.pinnedVersion, null);
  const plainUrl = `${baseUrl}/p/${plain.share.token}/`;
  assert.ok((await (await fetch(plainUrl)).text()).includes('pinned preview v1'));
  assert.equal((await fetch(`${plainUrl}client/route`)).status, 404);

  const pinV1 = await root.createShare(siteId, { label: 'approval v1', version: 1 });
  assert.equal(pinV1.share.pinnedVersion, 1);
  assert.ok((await (await fetch(`${baseUrl}/p/${pinV1.share.token}/`)).text()).includes('pinned preview v1'));

  await expectApiError(root.createShare(siteId, { pinnedVersion: 0 }), 400, 'invalid_pinned_version');
  await expectApiError(root.createShare(siteId, { pinnedVersion: -1 }), 400, 'invalid_pinned_version');
  await expectApiError(root.createShare(siteId, { pinnedVersion: 'abc' }), 400, 'invalid_pinned_version');
  await expectApiError(root.createShare(siteId, { pinnedVersion: true }), 400, 'invalid_pinned_version');
  await expectApiError(root.createShare(siteId, { pinnedVersion: 99 }), 404, 'version_not_found');
  await expectApiError(root.updateShare(siteId, pinned.share.id, { pinnedVersion: 99 }), 404, 'version_not_found');
  await expectApiError(root.updateShare(siteId, pinned.share.id, { pinnedVersion: 'nope' }), 400, 'invalid_pinned_version');

  // Activate draft v2; pinned v2 continues to work, pinned v1 still serves old content.
  await root.activateVersion(siteId, 2);
  assert.ok((await (await fetch(pinnedUrl)).text()).includes('pinned preview v2 spa'));
  assert.ok((await (await fetch(`${baseUrl}/p/${pinV1.share.token}/`)).text()).includes('pinned preview v1'));
  assert.equal((await fetch(`${baseUrl}/p/${pinV1.share.token}/client/route`)).status, 404);
  assert.ok((await (await fetch(plainUrl)).text()).includes('pinned preview v2 spa'));
  assert.equal((await fetch(`${plainUrl}client/route`)).status, 200);

  // Clear pin via PATCH null; share follows current version again.
  const cleared = await root.updateShare(siteId, pinV1.share.id, { pinnedVersion: null });
  assert.equal(cleared.share.pinnedVersion, null);
  assert.ok((await (await fetch(`${baseUrl}/p/${pinV1.share.token}/`)).text()).includes('pinned preview v2 spa'));

  // The list and site views expose policy fields.
  const listed = await root.listShares({ siteId });
  assert.equal(listed.shares.find((s) => s.id === pinned.share.id).pinnedVersion, 2);
  const detail = await root.getSite(siteId);
  assert.equal(detail.shares.find((s) => s.id === pinned.share.id).pinnedVersion, 2);

  // Active pin blocks manual deletion of that historical version; revoking releases it.
  const pSite = await root.uploadHtmlSite('<html><body>protect v1</body></html>', { name: 'protect-site' });
  await root.uploadHtmlVersion(pSite.site.id, '<html><body>protect v2</body></html>');
  const protectShare = await root.createShare(pSite.site.id, { pinnedVersion: 1, label: 'pinned v1' });
  await expectApiError(root.deleteVersion(pSite.site.id, 1), 409, 'version_pinned_by_share');
  assert.equal((await root.getSiteManifest(pSite.site.id, { version: 1 })).version, 1);
  await root.revokeShare(pSite.site.id, protectShare.share.id);
  const deleted = await root.deleteVersion(pSite.site.id, 1);
  assert.equal(deleted.ok, true);
  assert.equal(deleted.version, 1);

  // Prune keeps versions pinned by active shares even beyond maxSiteVersions.
  const { baseUrl: base2 } = await startTestServer(t, { maxSiteVersions: 2, trustProxy: true });
  const root2 = createPagesClient({ baseUrl: base2, token: TEST_TOKEN });
  const pruned = await root2.uploadHtmlSite('<html><body>prune v1</body></html>', { name: 'prune-site' });
  const pruneSiteId = pruned.site.id;
  const pruneShare = await root2.createShare(pruneSiteId, { pinnedVersion: 1, label: 'keep v1' });
  await root2.uploadHtmlVersion(pruneSiteId, '<html><body>prune v2</body></html>');
  await root2.uploadHtmlVersion(pruneSiteId, '<html><body>prune v3</body></html>');
  let versions = (await root2.listVersions(pruneSiteId)).versions.map((v) => v.version).sort((a, b) => a - b);
  assert.deepEqual(versions, [1, 2, 3]);
  let prunePage = await fetch(`${base2}/p/${pruneShare.share.token}/`);
  assert.equal(prunePage.status, 200);
  assert.ok((await prunePage.text()).includes('prune v1'));
  await root2.revokeShare(pruneSiteId, pruneShare.share.id);
  await root2.uploadHtmlVersion(pruneSiteId, '<html><body>prune v4</body></html>');
  versions = (await root2.listVersions(pruneSiteId)).versions.map((v) => v.version).sort((a, b) => a - b);
  assert.deepEqual(versions, [3, 4]);
});

test('share IP/CIDR allowlist: public pages, QR, protected unlock and validation/clear', async (t) => {
  const { baseUrl } = await startTestServer(t, { trustProxy: true });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const created = await root.uploadHtmlSite('<html><body><h1>ip allowlist page</h1></body></html>', { name: 'ip-site' });
  const siteId = created.site.id;

  const share = await root.createShare(siteId, {
    label: 'office only',
    allowedCidrs: ['203.0.113.0/24', '198.51.100.7', '2001:db8::/32', '::ffff:203.0.113.0/120'],
  });
  assert.deepEqual(share.share.allowedCidrs, [
    '203.0.113.0/24',
    '198.51.100.7/32',
    '2001:db8::/32',
  ]);
  const url = `${baseUrl}/p/${share.share.token}/`;
  const get = (ip, path = '') => fetch(`${url}${path}`, ip ? { headers: { 'X-Forwarded-For': ip } } : undefined);

  assert.equal((await get(null)).status, 403);
  assert.equal((await get('198.51.100.8')).status, 403);
  assert.equal((await get('2001:db9::1')).status, 403);
  let res = await get('203.0.113.42');
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes('ip allowlist page'));
  assert.equal((await get('203.0.113.0')).status, 200);
  assert.equal((await get('203.0.113.255')).status, 200);
  assert.equal((await get('203.0.113.42, 10.0.0.1')).status, 200);
  assert.equal((await get('198.51.100.7')).status, 200);
  assert.equal((await get('::ffff:203.0.113.9')).status, 200);
  assert.equal((await get('2001:db8::1')).status, 200);
  assert.equal((await get('2001:db8::1', 'qr.svg')).status, 200);
  assert.equal((await get('203.0.114.1', 'qr.svg')).status, 403);

  // Validation: bad CIDRs, too many entries, empty string clears.
  await expectApiError(root.createShare(siteId, { allowedCidrs: ['300.1.1.1/24'] }), 400, 'invalid_allowed_cidrs');
  await expectApiError(root.createShare(siteId, { allowedCidrs: ['10.0.0.0/33'] }), 400, 'invalid_allowed_cidrs');
  await expectApiError(root.createShare(siteId, { allowedCidrs: ['example.com'] }), 400, 'invalid_allowed_cidrs');
  await expectApiError(root.createShare(siteId, { allowedCidrs: [42] }), 400, 'invalid_allowed_cidrs');
  const tooMany = Array.from({ length: 21 }, (_, i) => `10.0.${i}.0/24`);
  await expectApiError(root.createShare(siteId, { allowedCidrs: tooMany }), 400, 'too_many_allowed_cidrs');
  await expectApiError(root.updateShare(siteId, share.share.id, { allowedCidrs: 'bad' }), 400, 'invalid_allowed_cidrs');

  const narrowed = await root.updateShare(siteId, share.share.id, { allowedCidrs: '198.51.100.0/24' });
  assert.deepEqual(narrowed.share.allowedCidrs, ['198.51.100.0/24']);
  assert.equal((await get('203.0.113.42')).status, 403);
  assert.equal((await get('198.51.100.200')).status, 200);
  const cleared = await root.updateShare(siteId, share.share.id, { allowedCidrs: null });
  assert.deepEqual(cleared.share.allowedCidrs, []);
  assert.equal((await get(null)).status, 200);

  // Protected share: allowlist applies before the access-code flow (JSON + HTML form + cookie).
  const guarded = await root.createShare(siteId, {
    label: 'guarded',
    accessCode: 'open-sesame',
    allowedCidrs: ['203.0.113.0/24'],
  });
  const guardedUrl = `${baseUrl}/p/${guarded.share.token}/`;
  res = await fetch(guardedUrl);
  assert.equal(res.status, 403);
  res = await fetch(guardedUrl, { headers: { 'X-Forwarded-For': '203.0.113.10' } });
  assert.equal(res.status, 401);
  res = await fetch(`${guardedUrl}unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.1' },
    body: JSON.stringify({ code: 'open-sesame' }),
  });
  await expectErrorResponse(res, 403, 'ip_not_allowed');
  res = await fetch(`${guardedUrl}unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': '198.51.100.1' },
    body: 'code=open-sesame',
  });
  assert.equal(res.status, 403);
  assert.ok((await res.text()).includes('访问受限'));
  res = await fetch(`${guardedUrl}unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
    body: JSON.stringify({ code: 'open-sesame' }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  assert.ok(cookie.startsWith('fd_pages_unlock='));
  res = await fetch(guardedUrl, { headers: { 'X-Forwarded-For': '203.0.113.10', Cookie: cookie } });
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes('ip allowlist page'));
  res = await fetch(guardedUrl, { headers: { 'X-Forwarded-For': '203.0.114.10', Cookie: cookie } });
  assert.equal(res.status, 403);
  res = await fetch(`${guardedUrl}unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
    body: JSON.stringify({ code: 'wrong-code' }),
  });
  await expectErrorResponse(res, 401, 'invalid_access_code');
});

test('share batch set_access, share.updated webhooks, audits, share CSV export and scoped auth', async (t) => {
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

  const { baseUrl, store, app } = await startTestServer(t, { trustProxy: true, webhookIntervalMs: 20 });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const meta = await root.meta();
  assert.equal(meta.version, '0.16.0');
  assert.equal(meta.capabilities.length, 65);
  for (const cap of ['shares.pinned_version', 'shares.ip_allowlist', 'shares.batch_access', 'shares.export_csv']) {
    assert.ok(meta.capabilities.includes(cap), `missing capability ${cap}`);
  }
  assert.equal(meta.limits.maxAllowedCidrs, 20);
  assert.equal(meta.webhookEvents.length, 16);
  assert.ok(meta.webhookEvents.includes('share.updated'));

  await root.createWebhook({ url: webhookUrl, description: 'share-updated', events: ['share.updated'] });
  const site = await root.uploadHtmlSite('<html><body><h1>batch site v1</h1></body></html>', { name: 'batch-site', owner: 'team-batch' });
  await root.uploadHtmlVersion(site.site.id, '<html><body><h1>batch site v2</h1></body></html>');
  const shareA = await root.createShare(site.site.id, { label: 'A' });
  const shareB = await root.createShare(site.site.id, { label: 'B' });
  const shareC = await root.createShare(site.site.id, { label: 'C' });
  await root.revokeShare(site.site.id, shareC.share.id);

  const batch = await root.batchShares({
    action: 'set_access',
    shareIds: [shareA.share.id, shareB.share.id, 'sh_missing', shareC.share.id],
    allowedCidrs: ['198.51.100.0/24', '2001:db8::/32'],
    pinnedVersion: 1,
  });
  assert.equal(batch.action, 'set_access');
  assert.equal(batch.total, 4);
  assert.equal(batch.succeeded, 2);
  assert.equal(batch.failed, 2);
  const okA = batch.results.find((r) => r.shareId === shareA.share.id);
  assert.equal(okA.ok, true);
  assert.equal(okA.share.pinnedVersion, 1);
  assert.deepEqual(okA.share.allowedCidrs, ['198.51.100.0/24', '2001:db8::/32']);
  assert.equal(batch.results.find((r) => r.shareId === shareB.share.id).ok, true);
  assert.equal(batch.results.find((r) => r.shareId === 'sh_missing').code, 'share_not_found');
  assert.equal(batch.results.find((r) => r.shareId === shareC.share.id).code, 'share_revoked');

  const pinnedPublic = await fetch(`${baseUrl}/p/${shareA.share.token}/`, { headers: { 'X-Forwarded-For': '198.51.100.20' } });
  assert.equal(pinnedPublic.status, 200);
  assert.ok((await pinnedPublic.text()).includes('batch site v1'));
  assert.equal((await fetch(`${baseUrl}/p/${shareA.share.token}/`, { headers: { 'X-Forwarded-For': '203.0.113.1' } })).status, 403);

  // Per-item version validation fails only invalid shares and leaves them unchanged.
  const badPin = await root.batchShares({
    action: 'set_access',
    shareIds: [shareA.share.id, shareC.share.id],
    pinnedVersion: 99,
  });
  assert.equal(badPin.succeeded, 0);
  assert.equal(badPin.results.find((r) => r.shareId === shareA.share.id).code, 'version_not_found');
  assert.equal(badPin.results.find((r) => r.shareId === shareC.share.id).code, 'share_revoked');
  const afterBadPin = await root.getSite(site.site.id);
  assert.equal(afterBadPin.shares.find((s) => s.id === shareA.share.id).pinnedVersion, 1);

  // Clearing only the allowlist keeps the pin; clearing only the pin keeps the allowlist.
  const clearCidrs = await root.batchShares({ action: 'set_access', shareIds: [shareA.share.id], allowedCidrs: null });
  assert.equal(clearCidrs.succeeded, 1);
  assert.deepEqual(clearCidrs.results[0].share.allowedCidrs, []);
  assert.equal(clearCidrs.results[0].share.pinnedVersion, 1);
  const clearPin = await root.batchShares({ action: 'set_access', shareIds: [shareA.share.id], pinnedVersion: null });
  assert.equal(clearPin.results[0].share.pinnedVersion, null);
  assert.deepEqual(clearPin.results[0].share.allowedCidrs, []);
  const clearAll = await root.batchShares({ action: 'set_access', shareIds: [shareB.share.id], allowedCidrs: [], pinnedVersion: null });
  assert.equal(clearAll.succeeded, 1);

  // Batch renew now emits share.updated as well.
  const renew = await root.batchShares({ action: 'renew', shareIds: [shareB.share.id], ttlHours: 48 });
  assert.equal(renew.succeeded, 1);

  // PATCH emits share.updated with changed fields; audit records policy.
  const patched = await root.updateShare(site.site.id, shareA.share.id, {
    label: 'Launch, "v2"',
    allowedCidrs: ['203.0.113.0/24', '198.51.100.7'],
    pinnedVersion: 1,
    maxViews: 5,
  });
  assert.equal(patched.share.label, 'Launch, "v2"');

  await waitFor(() => received.some((m) => m.event === 'share.updated' && m.data?.share?.id === shareA.share.id && !m.data.batch)
    && received.some((m) => m.event === 'share.updated' && m.data?.batch === true && (m.data.fields || []).includes('pinnedVersion'))
    && received.some((m) => m.event === 'share.updated' && m.data?.batch === true && (m.data.fields || []).includes('expiresAt')));
  const patchEvent = received.find((m) => m.event === 'share.updated' && m.data?.share?.id === shareA.share.id && !m.data.batch);
  assert.ok(patchEvent.data.fields.includes('allowedCidrs'));
  assert.ok(patchEvent.data.fields.includes('pinnedVersion'));
  assert.equal(patchEvent.data.share.pinnedVersion, 1);
  const batchAccessEvent = received.find((m) => m.event === 'share.updated' && m.data?.batch === true && (m.data.fields || []).includes('allowedCidrs'));
  assert.ok(batchAccessEvent);

  const auditBatch = await store.listAudit({ action: 'shares.batch', maxLimit: 20 });
  assert.ok(auditBatch.some((e) => e.detail?.action === 'set_access'));
  const auditShare = await store.listAudit({ action: 'share.update', maxLimit: 50 });
  assert.ok(auditShare.some((e) => e.detail?.allowedCidrs?.includes('203.0.113.0/24')));
  assert.ok(auditShare.some((e) => e.detail?.batch === true && e.detail?.pinnedVersion === 1));

  // Batch validation errors.
  const batchBadAction = await fetch(`${baseUrl}/v1/shares/batch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'explode', share_ids: [shareA.share.id] }),
  });
  await expectErrorResponse(batchBadAction, 400, 'invalid_action');
  const batchEmpty = await fetch(`${baseUrl}/v1/shares/batch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set_access', share_ids: [shareA.share.id] }),
  });
  await expectErrorResponse(batchEmpty, 400, 'empty_update');
  const batchBadCidr = await fetch(`${baseUrl}/v1/shares/batch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set_access', share_ids: [shareA.share.id], allowed_cidrs: ['bad-cidr'] }),
  });
  await expectErrorResponse(batchBadCidr, 400, 'invalid_allowed_cidrs');

  // Share CSV export: filters, statuses, quoting, canonical policy columns and URL (slug preferred).
  const siteCsv = await root.uploadHtmlSite('<html><body>csv site</body></html>', { name: 'csv-site', owner: 'csv-owner' });
  const csvShare = await root.createShare(siteCsv.site.id, {
    label: 'Launch, "v2"',
    title: 'CSV title',
    slug: 'csv-share-slug',
    allowedCidrs: ['203.0.113.0/24', '198.51.100.7'],
    pinnedVersion: 1,
    maxViews: 5,
    accessCode: 'csv-secret',
  });
  const csvRevoked = await root.createShare(siteCsv.site.id, { label: 'will revoke' });
  await root.revokeShare(siteCsv.site.id, csvRevoked.share.id);
  const csvExpired = await root.createShare(siteCsv.site.id, { label: 'will expire' });
  await store.updateShare(siteCsv.site.id, csvExpired.share.id, { expiresAt: new Date(Date.now() - 3600 * 1000) });

  const csv = await root.exportSharesCsv({ siteId: siteCsv.site.id });
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines[0], 'id,site_id,site_name,owner,project_id,task_id,source,slug,label,title,status,url,created_at,expires_at,revoked_at,view_count,max_views,has_access_code,allowed_cidrs,pinned_version,starts_at,banner_text,allow_download,download_count,max_downloads,remaining_downloads');
  assert.equal(lines.length, 4);
  const activeRows = lines.slice(1).map(parseCsvLine).filter((r) => r[10] === 'active');
  assert.equal(activeRows.length, 1);
  const row = activeRows[0];
  assert.equal(row[0], csvShare.share.id);
  assert.equal(row[1], siteCsv.site.id);
  assert.equal(row[2], 'csv-site');
  assert.equal(row[3], 'csv-owner');
  assert.equal(row[7], 'csv-share-slug');
  assert.equal(row[8], 'Launch, "v2"');
  assert.equal(row[9], 'CSV title');
  assert.ok(row[11].endsWith('/p/csv-share-slug/'));
  assert.equal(row[15], '0');
  assert.equal(row[16], '5');
  assert.equal(row[17], 'true');
  assert.equal(row[18], '203.0.113.0/24;198.51.100.7/32');
  assert.equal(row[19], '1');
  const revokedRow = lines.slice(1).map(parseCsvLine).find((r) => r[7] === 'will revoke' || r[8] === 'will revoke');
  assert.ok(revokedRow);
  assert.equal(revokedRow[10], 'revoked');
  assert.equal(revokedRow[11], '');
  assert.ok(revokedRow[14]);
  const expiredRow = lines.slice(1).map(parseCsvLine).find((r) => r[8] === 'will expire');
  assert.equal(expiredRow[10], 'expired');
  assert.equal(expiredRow[11], '');

  const onlyActive = await root.exportSharesCsv({ siteId: siteCsv.site.id, status: 'active' });
  assert.equal(onlyActive.trimEnd().split('\n').length, 2);
  const onlyRevoked = await root.exportSharesCsv({ siteId: siteCsv.site.id, status: 'revoked' });
  assert.equal(onlyRevoked.trimEnd().split('\n').length, 2);
  const onlyExpired = await root.exportSharesCsv({ siteId: siteCsv.site.id, status: 'expired' });
  assert.equal(onlyExpired.trimEnd().split('\n').length, 2);
  const qCsv = await root.exportSharesCsv({ q: 'csv-share-slug' });
  assert.equal(qCsv.trimEnd().split('\n').length, 2);
  const otherOwner = await root.exportSharesCsv({ owner: 'nobody-owner' });
  assert.equal(otherOwner.trimEnd().split('\n').length, 1);
  const badStatus = await fetch(`${baseUrl}/v1/shares/export.csv?status=weird`, { headers: authHeaders });
  await expectErrorResponse(badStatus, 400, 'invalid_status');
  const noAuth = await fetch(`${baseUrl}/v1/shares/export.csv`);
  assert.equal(noAuth.status, 401);

  // Scope: shares:read can export; sites:read cannot; admin/unauthorized fail closed.
  const sharesReader = await root.createApiToken({ name: 'csv-shares-reader', scopes: ['shares:read'] });
  const sharesClient = createPagesClient({ baseUrl, token: sharesReader.token.token });
  const scopedCsv = await sharesClient.exportSharesCsv({ siteId: siteCsv.site.id, status: 'active' });
  assert.ok(scopedCsv.includes(csvShare.share.id));
  await expectApiError(sharesClient.createShare(siteCsv.site.id, {}), 403, 'forbidden');
  const sharesWriter = await root.createApiToken({ name: 'csv-shares-writer', scopes: ['shares:write'] });
  const writerClient = createPagesClient({ baseUrl, token: sharesWriter.token.token });
  await expectApiError(writerClient.exportSharesCsv({}), 403, 'forbidden');
  const sitesReader = await root.createApiToken({ name: 'csv-sites-reader', scopes: ['sites:read'] });
  await expectApiError(createPagesClient({ baseUrl, token: sitesReader.token.token }).exportSharesCsv({}), 403, 'forbidden');

  // Admin console surfaces the new controls/version and its inline script parses.
  const adminRes = await fetch(`${baseUrl}/admin`);
  assert.equal(adminRes.status, 200);
  const html = await adminRes.text();
  assert.ok(html.includes('v0.16.0'));
  assert.ok(html.includes('id="shares-export-btn"'));
  assert.ok(html.includes('data-action="share-edit"'));
  assert.ok(html.includes('分享 IP 上限'));
  assert.ok(html.includes('<th>策略</th>'));
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
  assert.equal(await app.gc.runOnce(new Date()).then((r) => r.sharesDeleted >= 0), true);
});