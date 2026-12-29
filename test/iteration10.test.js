import assert from 'node:assert/strict';
import test from 'node:test';

import {
  API_TOKEN_SCOPES,
  hasApiScopes,
  normalizeApiTokenScopes,
  requiredScopesFor,
} from '../src/api-tokens.js';
import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
import { startTestServer, TEST_TOKEN } from './helpers.js';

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

function parseCsvLine(line) {
  const cells = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

test('API token scope helpers: normalization, least privilege and fail-closed defaults', () => {
  assert.ok(API_TOKEN_SCOPES.includes('admin'));
  assert.deepEqual(normalizeApiTokenScopes('sites:read, sites:write, sites:read'), ['sites:read', 'sites:write']);
  assert.deepEqual(normalizeApiTokenScopes(['sites:read', 'admin']), ['admin']);
  assert.throws(() => normalizeApiTokenScopes([]), /at least one/);
  assert.throws(() => normalizeApiTokenScopes(['unknown']), /unknown scope/);
  assert.deepEqual(requiredScopesFor('GET', '/v1/sites'), ['sites:read']);
  assert.deepEqual(requiredScopesFor('POST', '/v1/sites'), ['sites:write']);
  assert.deepEqual(requiredScopesFor('GET', '/v1/sites/export.csv'), ['sites:read']);
  assert.deepEqual(requiredScopesFor('POST', '/v1/publish'), ['sites:write', 'shares:write']);
  assert.deepEqual(requiredScopesFor('POST', '/v1/webhooks'), ['webhooks:manage']);
  assert.deepEqual(requiredScopesFor('GET', '/v1/audit/export'), ['audit:read']);
  assert.deepEqual(requiredScopesFor('GET', '/v1/tokens'), ['admin']);
  assert.deepEqual(requiredScopesFor('PUT', '/v1/quotas/team-a'), ['admin']);
  assert.deepEqual(requiredScopesFor('GET', '/v1/unknown'), ['admin']);
  assert.equal(hasApiScopes(['sites:read'], ['sites:read']), true);
  assert.equal(hasApiScopes(['sites:read'], ['sites:read', 'shares:read']), false);
  assert.equal(hasApiScopes(['admin'], ['anything']), true);
});

test('scoped API tokens: create, scopes, rotate, expiry, revoke, audit and SDK', async (t) => {
  const { baseUrl, store, config } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });

  const readerCreated = await root.createApiToken({ name: 'reader', scopes: ['sites:read'] });
  const readerToken = readerCreated.token;
  assert.match(readerToken.id, /^tok_/);
  assert.match(readerToken.token, /^fda_/);
  assert.equal(readerToken.token.length > 30, true);
  assert.equal(readerToken.hint, readerToken.token.slice(-6));
  assert.deepEqual(readerToken.scopes, ['sites:read']);
  assert.equal(readerToken.active, true);
  assert.equal(readerToken.expiresAt, null);

  const reader = createPagesClient({ baseUrl, token: readerToken.token });
  const sites = await reader.listSites();
  assert.equal(sites.total, 0);
  assert.equal((await reader.stats()).sites, 0);
  assert.equal((await reader.meta()).version, '0.18.0');
  await expectApiError(reader.uploadHtmlSite('<html>x</html>', { name: 'blocked' }), 403, 'forbidden');
  await expectApiError(reader.listApiTokens(), 403, 'forbidden');
  await expectApiError(reader.listOwnerQuotas(), 403, 'forbidden');
  await expectApiError(reader.listAudit(), 403, 'forbidden');
  await expectApiError(reader.listWebhooks(), 403, 'forbidden');

  const writerCreated = await root.createApiToken({ name: 'writer', scopes: 'sites:write' });
  const writer = createPagesClient({ baseUrl, token: writerCreated.token.token });
  const uploaded = await writer.uploadHtmlSite('<html><body><h1>writer</h1></body></html>', { name: 'writer-site' });
  assert.equal(uploaded.site.name, 'writer-site');
  await expectApiError(writer.listSites(), 403, 'forbidden');
  await expectApiError(writer.createShare(uploaded.site.id, { label: 'nope' }), 403, 'forbidden');

  const publisherCreated = await root.createApiToken({ name: 'publisher', scopes: ['sites:write', 'shares:write'] });
  const publisher = createPagesClient({ baseUrl, token: publisherCreated.token.token });
  const published = await publisher.publishHtml('<html><body>published</body></html>', { name: 'pub', label: 'p' });
  assert.ok(published.share.url);
  await expectApiError(publisher.listShares(), 403, 'forbidden');

  const adminCreated = await root.createApiToken({ name: 'ops', scopes: ['sites:read', 'admin'] });
  assert.deepEqual(adminCreated.token.scopes, ['admin']);
  const ops = createPagesClient({ baseUrl, token: adminCreated.token.token });
  const listedTokens = await ops.listApiTokens();
  assert.ok(listedTokens.tokens.some((tok) => tok.id === readerToken.id));
  await ops.runGc();

  // Secrets are returned once and never persisted in list/get/audit responses.
  const all = await root.listApiTokens();
  assert.equal(all.limits.maxApiTokens, 50);
  assert.equal(all.limits.apiTokenMaxTtlHours, 8760);
  for (const tok of all.tokens) {
    assert.equal(tok.token, undefined);
    assert.equal(tok.tokenHash, undefined);
    assert.ok(tok.hint);
  }
  const fetched = await root.getApiToken(readerToken.id);
  assert.equal(fetched.token.token, undefined);
  assert.ok(fetched.token.lastUsedAt);
  const auditEvents = await store.listAudit({ action: 'api_token.create', maxLimit: 100 });
  const auditJson = JSON.stringify(auditEvents);
  for (const secret of [readerToken.token, writerCreated.token.token, publisherCreated.token.token, adminCreated.token.token]) {
    assert.equal(auditJson.includes(secret), false);
  }
  assert.ok(auditEvents.length >= 4);

  // Validation errors.
  await expectApiError(root.createApiToken({ name: '', scopes: ['sites:read'] }), 400, 'invalid_name');
  await expectApiError(root.createApiToken({ name: 'bad', scopes: [] }), 400, 'invalid_scopes');
  await expectApiError(root.createApiToken({ name: 'bad', scopes: ['nope'] }), 400, 'invalid_scopes');
  await expectApiError(root.createApiToken({ name: 'bad', scopes: ['sites:read'], ttlHours: 0 }), 400, 'invalid_ttl');
  await expectApiError(root.createApiToken({
    name: 'bad',
    scopes: ['sites:read'],
    ttlHours: config.apiTokenMaxTtlHours + 1,
  }), 400, 'invalid_ttl');
  let res = await fetch(`${baseUrl}/v1/tokens`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ name: 'missing-scopes' }),
  });
  await expectErrorResponse(res, 400, 'invalid_scopes');

  // Rotation invalidates the previous token; the replacement works.
  const rotated = await root.rotateApiToken(readerToken.id);
  assert.notEqual(rotated.token.token, readerToken.token);
  assert.equal(rotated.token.hint, rotated.token.token.slice(-6));
  await expectApiError(createPagesClient({ baseUrl, token: readerToken.token }).listSites(), 401, 'unauthorized');
  assert.equal((await createPagesClient({ baseUrl, token: rotated.token.token }).listSites()).total, 2);

  // Expired and revoked tokens fail authentication.
  store.apiTokens.get(writerCreated.token.id).expiresAt = new Date(Date.now() - 1000);
  await expectApiError(writer.listSites(), 401, 'unauthorized');
  // Rotate before revoke check: rotation replaces the hash but does not extend expiry.
  const writerRotated = await root.rotateApiToken(writerCreated.token.id);
  assert.equal(writerRotated.token.active, false);
  assert.notEqual(writerRotated.token.token, writerCreated.token.token);
  // Force expiry of the replacement as well so revoke tests stay deterministic.
  store.apiTokens.get(writerCreated.token.id).expiresAt = new Date(Date.now() - 1000);

  const revoked = await root.revokeApiToken(publisherCreated.token.id);
  assert.equal(revoked.alreadyRevoked, false);
  assert.equal(revoked.token.active, false);
  await expectApiError(publisher.listSites(), 401, 'unauthorized');
  const again = await root.revokeApiToken(publisherCreated.token.id);
  assert.equal(again.alreadyRevoked, true);
  await expectApiError(root.rotateApiToken(publisherCreated.token.id), 409, 'token_revoked');
  await expectApiError(root.getApiToken('tok_missing'), 404, 'token_not_found');
  await expectApiError(root.revokeApiToken('tok_missing'), 404, 'token_not_found');

  // TTL is stored as an expiry timestamp.
  const ttlCreated = await root.createApiToken({ name: 'short', scopes: ['sites:read'], ttlHours: 2 });
  assert.ok(ttlCreated.token.expiresAt);
  const deltaMs = new Date(ttlCreated.token.expiresAt).getTime() - Date.now();
  assert.ok(deltaMs > 3600 * 1000 && deltaMs <= 2 * 3600 * 1000);
});

test('API token limit counts only active non-revoked tokens', async (t) => {
  const { baseUrl } = await startTestServer(t, { maxApiTokens: 2 });
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });
  const first = await root.createApiToken({ name: 'one', scopes: ['sites:read'] });
  await root.createApiToken({ name: 'two', scopes: ['sites:read'] });
  await expectApiError(root.createApiToken({ name: 'three', scopes: ['sites:read'] }), 429, 'token_limit');
  await root.revokeApiToken(first.token.id);
  const replacement = await root.createApiToken({ name: 'three', scopes: ['sites:read'] });
  assert.equal(replacement.token.active, true);
});

test('owner quotas: sites, bytes, active shares, publish, clone and owner transfer', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });

  let set = await root.setOwnerQuota('team-a', { maxSites: 1, maxTotalBytes: 5000, maxShares: 1 });
  assert.equal(set.quota.owner, 'team-a');
  assert.equal(set.quota.maxSites, 1);
  assert.equal(set.quota.maxTotalBytes, 5000);
  assert.equal(set.quota.maxShares, 1);

  const upA = await root.uploadHtmlSite('<html><body><h1>Team A store one</h1></body></html>', {
    name: 'a1',
    owner: 'team-a',
    tags: ['erp'],
  });
  assert.equal(upA.site.owner, 'team-a');
  let quotaA = await root.getOwnerQuota('team-a');
  assert.equal(quotaA.usage.sites, 1);
  assert.equal(quotaA.usage.shares, 0);
  assert.equal(quotaA.usage.activeShares, 0);
  assert.ok(quotaA.usage.bytes > 0);

  // Site count quota.
  await expectApiError(root.uploadHtmlSite('<html>second</html>', { name: 'a2', owner: 'team-a' }), 429, 'quota_exceeded');
  const upB = await root.uploadHtmlSite('<html>b</html>', { name: 'b1', owner: 'team-b' });
  assert.equal(upB.site.owner, 'team-b');

  // Storage quota: tighten to exactly current usage, any new bytes fail.
  await root.setOwnerQuota('team-a', { maxTotalBytes: quotaA.usage.bytes });
  await expectApiError(root.uploadHtmlVersion(upA.site.id, '<html>v2 extra bytes</html>'), 429, 'quota_exceeded');
  await root.setOwnerQuota('team-a', { maxTotalBytes: 100000 });

  // Active share quota: revoking an active share frees the slot.
  const sh1 = await root.createShare(upA.site.id, { label: 'first' });
  assert.ok(sh1.share.url);
  await expectApiError(root.createShare(upA.site.id, { label: 'second' }), 429, 'quota_exceeded');
  await root.revokeShare(upA.site.id, sh1.share.id);
  const sh2 = await root.createShare(upA.site.id, { label: 'second' });
  assert.ok(sh2.share.url);
  quotaA = await root.getOwnerQuota('team-a');
  assert.equal(quotaA.usage.shares, 2);
  assert.equal(quotaA.usage.activeShares, 1);

  // Publish prechecks both site and share quota for the target owner.
  await expectApiError(root.publishHtml('<html>a-pub</html>', { name: 'a-pub', owner: 'team-a' }), 429, 'quota_exceeded');
  await root.setOwnerQuota('team-c', { maxSites: 0 });
  await expectApiError(root.publishHtml('<html>c-pub</html>', { name: 'c-pub', owner: 'team-c' }), 429, 'quota_exceeded');
  const zeroQuotaC = await root.getOwnerQuota('team-c');
  assert.equal(zeroQuotaC.quota.maxSites, 0);
  assert.equal(zeroQuotaC.usage.sites, 0);

  // Clone respects the source owner's site and storage quotas.
  await expectApiError(root.cloneSite(upA.site.id, { name: 'a-clone' }), 429, 'quota_exceeded');

  // Owner transfer checks the destination owner; success updates both usages.
  await expectApiError(root.updateSite(upB.site.id, { owner: 'team-a' }), 429, 'quota_exceeded');
  await expectApiError(root.updateSite(upB.site.id, { owner: 'team-c' }), 429, 'quota_exceeded');
  await root.setOwnerQuota('team-d', { maxSites: 5, maxTotalBytes: 100000, maxShares: 5 });
  const moved = await root.updateSite(upB.site.id, { owner: 'team-d' });
  assert.equal(moved.site.owner, 'team-d');
  const quotaB = await root.getOwnerQuota('team-b');
  assert.equal(quotaB.quota, null);
  assert.equal(quotaB.usage.sites, 0);
  const quotaD = await root.getOwnerQuota('team-d');
  assert.equal(quotaD.usage.sites, 1);
  assert.ok(quotaD.usage.bytes > 0);

  // List returns quota + live usage + global limits.
  const list = await root.listOwnerQuotas();
  assert.ok(list.quotas.some((q) => q.owner === 'team-c' && q.maxSites === 0));
  assert.ok(list.quotas.some((q) => q.owner === 'team-d' && q.usage.sites === 1));
  assert.ok(list.global.maxSites > 0);
  assert.ok(list.global.maxTotalBytes > 0);

  // Removing a quota restores global-only behavior and is idempotent.
  const deleted = await root.deleteOwnerQuota('team-a');
  assert.equal(deleted.deleted, true);
  await root.uploadHtmlSite('<html>a3</html>', { name: 'a3', owner: 'team-a' });
  const deletedAgain = await root.deleteOwnerQuota('team-a');
  assert.equal(deletedAgain.deleted, false);

  // Validation.
  let res = await fetch(`${baseUrl}/v1/quotas/team-x`, {
    method: 'PUT',
    headers: jsonHeaders,
    body: JSON.stringify({}),
  });
  await expectErrorResponse(res, 400, 'empty_update');
  res = await fetch(`${baseUrl}/v1/quotas/team-x`, {
    method: 'PUT',
    headers: jsonHeaders,
    body: JSON.stringify({ max_sites: -1 }),
  });
  await expectErrorResponse(res, 400, 'invalid_quota');
  res = await fetch(`${baseUrl}/v1/quotas/team-x`, {
    method: 'PUT',
    headers: jsonHeaders,
    body: JSON.stringify({ max_total_bytes: 1.5 }),
  });
  await expectErrorResponse(res, 400, 'invalid_quota');
  res = await fetch(`${baseUrl}/v1/quotas/%20`, { headers: authHeaders });
  await expectErrorResponse(res, 400, 'invalid_owner');

  // Clearing individual limits to null works.
  const cleared = await root.setOwnerQuota('team-d', { maxShares: null });
  assert.equal(cleared.quota.maxShares, null);
  assert.equal(cleared.quota.maxSites, 5);
});

test('sites CSV inventory export: filters, RFC4180 escaping, headers and SDK', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const root = createPagesClient({ baseUrl, token: TEST_TOKEN });

  const siteA = await root.publishHtml('<html><body>Acme store</body></html>', {
    name: 'Acme, "Store"',
    owner: 'team,alpha',
    tags: ['ERP', 'store'],
    slug: 'acme-store',
    label: 'Acme launch',
  });
  const v2 = await root.uploadHtmlVersion(siteA.site.id, '<html><body>Acme store v2</body></html>', { note: 'v2' });
  const siteADetail = await root.getSite(siteA.site.id);
  const siteB = await root.uploadHtmlSite('<html>other store</html>', {
    name: 'Other store',
    owner: 'team-beta',
    tags: ['other'],
  });
  const tempShare = await root.createShare(siteB.site.id, { label: 'temp' });
  await root.revokeShare(siteB.site.id, tempShare.share.id);

  const res = await fetch(`${baseUrl}/v1/sites/export.csv`, { headers: authHeaders });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="fd-pages-sites-\d{4}-\d{2}-\d{2}\.csv"$/);
  const text = await res.text();
  const lines = text.trimEnd().split('\n');
  assert.equal(lines[0], 'id,name,owner,project_id,task_id,source,tags,created_at,expires_at,expired,current_version,bytes,files,versions,shares,active_shares,suspended');
  assert.equal(lines.length, 3);

  const rowA = parseCsvLine(lines.find((line) => line.startsWith(siteA.site.id)));
  assert.equal(rowA.length, 17);
  assert.equal(rowA[0], siteA.site.id);
  assert.equal(rowA[1], 'Acme, "Store"');
  assert.equal(rowA[2], 'team,alpha');
  assert.equal(rowA[5], '');
  assert.equal(rowA[6], 'erp;store');
  assert.equal(rowA[7], siteA.site.createdAt);
  assert.equal(rowA[8], '');
  assert.equal(rowA[9], 'false');
  assert.equal(rowA[10], '2');
  assert.equal(rowA[11], String(siteADetail.site.totalBytes));
  assert.equal(rowA[11], String(v2.version.totalBytes));
  assert.equal(rowA[12], String(siteADetail.site.fileCount));
  assert.equal(rowA[13], '2');
  assert.equal(rowA[14], '1');
  assert.equal(rowA[15], '1');
  assert.equal(rowA[16], 'false');

  const rowB = parseCsvLine(lines.find((line) => line.startsWith(siteB.site.id)));
  assert.equal(rowB[1], 'Other store');
  assert.equal(rowB[2], 'team-beta');
  assert.equal(rowB[6], 'other');
  assert.equal(rowB[13], '1');
  assert.equal(rowB[14], '1');
  assert.equal(rowB[15], '0');
  assert.equal(rowB[16], 'false');

  // Filtering works with owner containing comma, tag and search.
  const filteredCsv = await root.exportSitesCsv({
    owner: 'team,alpha',
    q: 'Acme',
    tag: 'ERP',
    sort: 'name',
  });
  const filteredLines = filteredCsv.trimEnd().split('\n');
  assert.equal(filteredLines.length, 2);
  assert.ok(filteredLines[1].startsWith(siteA.site.id));
  const byTag = await root.exportSitesCsv({ tag: 'other' });
  const byTagLines = byTag.trimEnd().split('\n');
  assert.equal(byTagLines.length, 2);
  assert.ok(byTagLines[1].startsWith(siteB.site.id));

  await expectApiError(root.exportSitesCsv({ tag: 'bad tag' }), 400, 'invalid_tags');
  await expectApiError(root.exportSitesCsv({ sort: 'bogus' }), 400, 'invalid_sort');

  // Scoped token permissions for the export endpoint.
  const csvReader = await root.createApiToken({ name: 'csv-reader', scopes: ['sites:read'] });
  const csv = await createPagesClient({ baseUrl, token: csvReader.token.token }).exportSitesCsv({});
  assert.ok(csv.startsWith('id,name,owner,'));
  const sharesOnly = await root.createApiToken({ name: 'shares-only', scopes: ['shares:read'] });
  await expectApiError(createPagesClient({ baseUrl, token: sharesOnly.token.token }).exportSitesCsv({}), 403, 'forbidden');

  // Admin console includes the new panels and its inline script parses cleanly.
  const adminRes = await fetch(`${baseUrl}/admin`);
  assert.equal(adminRes.status, 200);
  const html = await adminRes.text();
  assert.ok(html.includes('data-tab="tokens"'));
  assert.ok(html.includes('data-tab="quotas"'));
  assert.ok(html.includes('id="sites-export-btn"'));
  assert.ok(html.includes('id="tokens-list"'));
  assert.ok(html.includes('id="quotas-list"'));
  assert.ok(html.includes('v0.18.0'));
  assert.equal(html.includes(TEST_TOKEN), false);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'expected inline admin script');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
});