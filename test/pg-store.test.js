import assert from 'node:assert/strict';
import test from 'node:test';

import { PgStore } from '../src/pg-store.js';

const url = process.env.TEST_DATABASE_URL;

test('PgStore CRUD against a real PostgreSQL database', { skip: !url }, async () => {
  const store = new PgStore(url);
  await store.init();
  await store.pool.query('DROP TABLE IF EXISTS pages_site_domains, pages_audit_log, pages_reports, pages_deploy_tokens, pages_share_daily_downloads, pages_share_daily_visitors, pages_share_referrer_daily_views, pages_share_path_daily_views, pages_share_daily_views, pages_shares, pages_site_versions, pages_sites, pages_webhook_deliveries, pages_webhooks, pages_api_tokens, pages_owner_quotas CASCADE');
  await store.init();
  try {
    assert.equal(await store.health(), true);

    const site = await store.createSite({
      id: 'sit_test01',
      name: 'pg-test',
      sha256: 'a'.repeat(64),
      fileCount: 3,
      totalBytes: 1234,
      owner: 'team-a',
      projectId: 'prj-1',
      taskId: 'task-1',
      source: 'facet',
      redirects: [{ from: '/old', to: '/new', status: 301 }],
      headers: [{ source: '/*', headers: { 'X-Frame-Options': 'DENY' } }],
      tags: ['erp', '演示'],
    });
    assert.equal(site.id, 'sit_test01');
    assert.deepEqual(site.redirects, [{ from: '/old', to: '/new', status: 301 }]);
    assert.deepEqual(site.headers, [{ source: '/*', headers: { 'X-Frame-Options': 'DENY' } }]);
    assert.deepEqual(site.tags, ['erp', '演示']);
    assert.equal((await store.listSites({ tag: 'erp' })).length, 1);
    assert.equal((await store.listSites({ tag: '演示' })).length, 1);
    assert.equal((await store.listSites({ tag: 'missing' })).length, 0);
    assert.equal((await store.listSites({ q: '演示' })).length, 1);
    assert.equal(site.spa, false);
    assert.equal(site.fileCount, 3);
    assert.equal(Number(site.totalBytes), 1234);
    assert.equal(site.owner, 'team-a');
    assert.equal(site.projectId, 'prj-1');
    assert.equal(site.taskId, 'task-1');
    assert.equal(site.source, 'facet');
    assert.ok(site.createdAt instanceof Date);
    assert.equal((await store.getSite('sit_test01')).name, 'pg-test');
    assert.equal((await store.listSites()).length, 1);
    assert.equal((await store.listSites({ owner: 'team-a', projectId: 'prj-1', taskId: 'task-1', source: 'facet' })).length, 1);
    assert.equal((await store.listSites({ source: 'other' })).length, 0);
    const usage = await store.getUsage();
    assert.deepEqual(usage, { sites: 1, bytes: 1234 });
    const statsBefore = await store.getStats();
    assert.equal(statsBefore.sites, 1);
    assert.equal(statsBefore.bytes, 1234);

    const share = await store.createShare({
      id: 'sh_test01',
      siteId: 'sit_test01',
      token: 'tok_abcdefghijklmnopqrstuv',
      label: 'label',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    assert.equal(share.siteId, 'sit_test01');
    const byToken = await store.getShareByToken('tok_abcdefghijklmnopqrstuv');
    assert.equal(byToken.id, 'sh_test01');
    assert.equal(byToken.revokedAt, null);
    await store.recordView('sh_test01');
    assert.equal(Number((await store.listShares('sit_test01'))[0].viewCount), 1);
    const statsWithShare = await store.getStats();
    assert.equal(statsWithShare.shares, 1);
    assert.equal(statsWithShare.activeShares, 1);
    const revoked = await store.revokeShare('sit_test01', 'sh_test01');
    assert.ok(revoked.revokedAt instanceof Date);
    assert.equal(await store.revokeShare('sit_test01', 'sh_test01'), null);

    const report = await store.createReport({
      id: 'rep_test01',
      token: 'tok_abcdefghijklmnopqrstuv',
      siteId: 'sit_test01',
      reason: '测试原因',
      detail: 'detail',
      contact: 'c@example.com',
    });
    assert.equal(report.status, 'open');
    assert.equal((await store.getReport('rep_test01')).id, 'rep_test01');
    assert.equal((await store.getStats()).openReports, 1);
    assert.equal((await store.listReports('open')).length, 1);
    assert.equal((await store.listReports('actioned')).length, 0);
    const updated = await store.updateReportStatus('rep_test01', 'actioned');
    assert.equal(updated.status, 'actioned');
    assert.equal(await store.updateReportStatus('rep_missing', 'actioned'), null);

    await store.audit('site.create', 'site', 'sit_test01', { name: 'pg-test' });
    const { rows } = await store.pool.query('SELECT count(*)::int AS n FROM pages_audit_log');
    assert.equal(rows[0].n, 1);

    // Deleting a site cascades to its shares; report keeps the dangling site_id.
    await store.deleteSite('sit_test01');
    assert.equal(await store.getSite('sit_test01'), null);
    assert.equal(await store.getShareByToken('tok_abcdefghijklmnopqrstuv'), null);
    assert.equal((await store.listReports('actioned')).length, 1);

    // Orphan sites and expired shares are discoverable for the GC runner.
    const orphan = await store.createSite({
      id: 'sit_orphan',
      name: 'orphan',
      sha256: 'b'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
      owner: 'team-b',
    });
    const future = new Date(Date.now() + 1000);
    assert.deepEqual((await store.listOrphanSites(future)).map((s) => s.id), ['sit_orphan']);
    assert.deepEqual(await store.listOrphanSites(new Date(Date.now() - 3600_000)), []);
    await store.deleteSite(orphan.id);

    const expiredSite = await store.createSite({
      id: 'sit_expired',
      name: 'expired',
      sha256: 'c'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
    });
    await store.createShare({
      id: 'sh_expired',
      siteId: expiredSite.id,
      token: 'tok_expired_abcdefghijklmnop',
      label: '',
      expiresAt: new Date(Date.now() - 60_000),
    });
    const deleted = await store.deleteOldShares(new Date());
    assert.ok(deleted.some((row) => row.id === 'sh_expired' && row.siteId === 'sit_expired'));
    assert.equal(await store.getShareByToken('tok_expired_abcdefghijklmnop'), null);
    // The site now has no shares and is old enough for orphan cleanup later.
    assert.deepEqual((await store.listOrphanSites(future)).map((s) => s.id), ['sit_expired']);
    await store.deleteSite(expiredSite.id);

    // v0.3: site versions, version-aware usage, share edits, daily views and
    // filtered audit queries.
    await store.createSite({
      id: 'sit_ver',
      name: 'versioned',
      sha256: 'd'.repeat(64),
      fileCount: 1,
      totalBytes: 100,
      spa: false,
      currentVersion: 1,
    });
    await store.createSiteVersion({
      id: 'ver_1',
      siteId: 'sit_ver',
      version: 1,
      sha256: 'd'.repeat(64),
      fileCount: 1,
      totalBytes: 100,
      note: 'one',
    });
    await store.createSiteVersion({
      id: 'ver_2',
      siteId: 'sit_ver',
      version: 2,
      sha256: 'e'.repeat(64),
      fileCount: 2,
      totalBytes: 200,
      note: 'two',
      spa: true,
    });
    assert.deepEqual((await store.listSiteVersions('sit_ver')).map((v) => v.version), [2, 1]);
    assert.equal((await store.getSiteVersion('sit_ver', 2)).note, 'two');
    assert.equal((await store.getSiteVersion('sit_ver', 2)).spa, true);
    assert.equal((await store.getSiteVersion('sit_ver', 1)).spa, null);
    assert.equal(await store.getSiteVersion('sit_ver', 9), null);
    assert.deepEqual(await store.getUsage(), { sites: 1, bytes: 300 });
    assert.equal((await store.getStats()).versions, 2);

    const renamed = await store.updateSite('sit_ver', {
      name: 'renamed',
      spa: true,
      owner: 'o2',
      projectId: 'p2',
      taskId: 't2',
      source: 's2',
    });
    assert.equal(renamed.name, 'renamed');
    assert.equal(renamed.spa, true);
    assert.equal(renamed.owner, 'o2');
    assert.equal(renamed.projectId, 'p2');
    assert.equal(renamed.taskId, 't2');
    assert.equal(renamed.source, 's2');
    assert.equal((await store.updateSite('sit_missing', { name: 'x' })), null);
    const retagged = await store.updateSite('sit_ver', { tags: ['店铺', 'erp'] });
    assert.deepEqual(retagged.tags, ['店铺', 'erp']);
    assert.equal((await store.listSites({ tag: '店铺' }))[0].id, 'sit_ver');
    assert.deepEqual((await store.updateSite('sit_ver', { tags: [] })).tags, []);
    assert.equal(renamed.maxVersions, null);
    const limitedVer = await store.updateSite('sit_ver', { maxVersions: 4 });
    assert.equal(limitedVer.maxVersions, 4);
    assert.equal((await store.listSites({ q: 'renamed' }))[0].maxVersions, 4);
    assert.equal((await store.updateSite('sit_ver', { maxVersions: null })).maxVersions, null);

    const suspendedRow = await store.updateSite('sit_ver', {
      suspendedAt: new Date(),
      suspendReason: 'pg test',
    });
    assert.ok(suspendedRow.suspendedAt instanceof Date);
    assert.equal(suspendedRow.suspendReason, 'pg test');
    assert.ok((await store.listSites({ suspended: true })).some((x) => x.id === 'sit_ver'));
    assert.equal((await store.listSites({ suspended: false })).some((x) => x.id === 'sit_ver'), false);
    const resumedRow = await store.updateSite('sit_ver', { suspendedAt: null, suspendReason: '' });
    assert.equal(resumedRow.suspendedAt, null);
    assert.equal(resumedRow.suspendReason, '');
    assert.equal((await store.listSites({ suspended: false })).some((x) => x.id === 'sit_ver'), true);
    assert.equal((await store.listSites({ suspended: true })).some((x) => x.id === 'sit_ver'), false);

    const prom = await store.setSiteCurrentVersion('sit_ver', {
      version: 2,
      sha256: 'e'.repeat(64),
      fileCount: 2,
      totalBytes: 200,
    });
    assert.equal(prom.currentVersion, 2);
    assert.equal(prom.sha256, 'e'.repeat(64));
    assert.equal((await store.getUsage()).bytes, 300);

    const vShare = await store.createShare({
      id: 'sh_ver',
      siteId: 'sit_ver',
      token: 'tok_versioned_abcdefghijklmnop',
      label: 'before',
      accessCodeHash: 'scrypt$salt$hash',
      expiresAt: new Date(Date.now() + 3600_000),
      allowedCidrs: ['203.0.113.0/24', '2001:db8::/32'],
      pinnedVersion: 1,
    });
    assert.equal(vShare.accessCodeHash, 'scrypt$salt$hash');
    assert.deepEqual(vShare.allowedCidrs, ['203.0.113.0/24', '2001:db8::/32']);
    assert.equal(Number(vShare.pinnedVersion), 1);
    assert.equal((await store.getShare('sit_ver', 'sh_ver')).label, 'before');
    assert.equal(await store.getShare('sit_ver', 'missing'), null);
    const newExpiry = new Date(Date.now() + 7200_000);
    const updatedVShare = await store.updateShare('sit_ver', 'sh_ver', {
      label: 'after',
      expiresAt: newExpiry,
      accessCodeHash: '',
      allowedCidrs: ['198.51.100.7/32'],
      pinnedVersion: 2,
    });
    assert.equal(updatedVShare.label, 'after');
    assert.equal(updatedVShare.accessCodeHash, '');
    assert.deepEqual(updatedVShare.allowedCidrs, ['198.51.100.7/32']);
    assert.equal(Number(updatedVShare.pinnedVersion), 2);
    const clearedPolicy = await store.updateShare('sit_ver', 'sh_ver', { allowedCidrs: [], pinnedVersion: null });
    assert.deepEqual(clearedPolicy.allowedCidrs, []);
    assert.equal(clearedPolicy.pinnedVersion, null);
    const rePinned = await store.updateShare('sit_ver', 'sh_ver', { allowedCidrs: ['203.0.113.9/32'], pinnedVersion: 1 });
    assert.deepEqual(rePinned.allowedCidrs, ['203.0.113.9/32']);
    assert.equal(Number(rePinned.pinnedVersion), 1);
    const listedPolicy = await store.listAllShares({ siteId: 'sit_ver' });
    assert.equal(listedPolicy.rows.length, 1);
    assert.deepEqual(listedPolicy.rows[0].allowedCidrs, ['203.0.113.9/32']);
    assert.equal(Number(listedPolicy.rows[0].pinnedVersion), 1);
    assert.ok(updatedVShare.expiresAt instanceof Date);
    const futureStart = new Date(Date.now() + 3600_000);
    const scheduledVShare = await store.updateShare('sit_ver', 'sh_ver', {
      startsAt: futureStart,
      bannerText: 'Review banner',
    });
    assert.ok(scheduledVShare.startsAt instanceof Date);
    assert.equal(scheduledVShare.bannerText, 'Review banner');
    assert.deepEqual((await store.listAllShares({ status: 'scheduled', siteId: 'sit_ver' })).rows.map((r) => r.id), ['sh_ver']);
    assert.equal((await store.listAllShares({ status: 'active', siteId: 'sit_ver' })).total, 0);
    const unscheduledVShare = await store.updateShare('sit_ver', 'sh_ver', { startsAt: null, bannerText: '' });
    assert.equal(unscheduledVShare.startsAt, null);
    assert.equal(unscheduledVShare.bannerText, '');
    assert.equal((await store.listAllShares({ status: 'active', siteId: 'sit_ver' })).rows.length, 1);
    assert.equal((await store.listAllShares({ status: 'scheduled', siteId: 'sit_ver' })).total, 0);
    await store.recordView('sh_ver');
    await store.recordView('sh_ver');
    assert.equal(Number((await store.getShare('sit_ver', 'sh_ver')).viewCount), 2);
    const todayStr = new Date().toISOString().slice(0, 10);
    const daily = await store.getDailyViews(todayStr);
    assert.equal(daily.length, 1);
    assert.equal(daily[0].day, todayStr);
    assert.equal(daily[0].views, 2);
    assert.equal((await store.getStats()).viewsToday, 2);
    await store.revokeShare('sit_ver', 'sh_ver');
    assert.equal(await store.updateShare('sit_ver', 'sh_ver', { label: 'blocked' }), null);

    await store.audit('site.version.create', 'site', 'sit_ver', { version: 2 });
    await store.audit('other.action', 'site', 'other', {});
    const versionAudit = await store.listAudit({ limit: 10, action: 'site.version.create', subjectId: 'sit_ver' });
    assert.equal(versionAudit.length, 1);
    assert.equal(versionAudit[0].action, 'site.version.create');
    assert.deepEqual(versionAudit[0].detail, { version: 2 });
    assert.equal((await store.listAudit({ limit: 1 })).length, 1);

    await store.deleteSiteVersion('sit_ver', 1);
    assert.equal(await store.getSiteVersion('sit_ver', 1), null);
    assert.equal((await store.getUsage()).bytes, 200);
    assert.equal((await store.getStats()).versions, 1);

    // Deleting a site cascades versions, shares and daily view rows.
    await store.deleteSite('sit_ver');
    assert.equal(await store.getSite('sit_ver'), null);
    assert.deepEqual(await store.listSiteVersions('sit_ver'), []);
    assert.equal(await store.getShareByToken('tok_versioned_abcdefghijklmnop'), null);
    const leftover = await store.pool.query('SELECT count(*)::int AS n FROM pages_share_daily_views');
    assert.equal(leftover.rows[0].n, 0);

    // v0.4: max_views quota, per-site/share analytics, filtered global share
    // listings and site-filtered daily views.
    await store.createSite({
      id: 'sit_v4a',
      name: 'v4-a',
      sha256: '1'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
      owner: 'v4-owner',
      projectId: 'v4-proj',
      taskId: 'v4-task',
      source: 'v4-source',
    });
    await store.createSite({
      id: 'sit_v4b',
      name: 'v4-b',
      sha256: '2'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
      owner: 'v4-other',
      source: 'v4-other-source',
    });
    const shareA1 = await store.createShare({
      id: 'sh_v4a1',
      siteId: 'sit_v4a',
      token: 'tok_v4a1_abcdefghijklmnop',
      label: 'v4 active',
      maxViews: 2,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    assert.equal(shareA1.maxViews, 2);
    const shareA2 = await store.createShare({
      id: 'sh_v4a2',
      siteId: 'sit_v4a',
      token: 'tok_v4a2_abcdefghijklmnop',
      label: 'v4 revoked',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    assert.equal(shareA2.maxViews, null);
    await store.revokeShare('sit_v4a', 'sh_v4a2');
    const shareB = await store.createShare({
      id: 'sh_v4b',
      siteId: 'sit_v4b',
      token: 'tok_v4b_abcdefghijklmnop',
      label: 'v4 expired',
      expiresAt: new Date(Date.now() - 60_000),
    });
    assert.equal(shareB.maxViews, null);

    assert.equal(await store.recordView('sh_v4a1'), true);
    assert.equal(await store.recordView('sh_v4a1'), true);
    assert.equal(await store.recordView('sh_v4a1'), false);
    assert.equal(await store.recordView('sh_v4b'), true);
    const v4share = await store.getShare('sit_v4a', 'sh_v4a1');
    assert.equal(Number(v4share.viewCount), 2);
    assert.equal(Number(v4share.maxViews), 2);
    const today = new Date().toISOString().slice(0, 10);
    assert.equal((await store.getDailyViews(today)).find((d) => d.day === today).views, 3);
    assert.equal((await store.getDailyViews(today, 'sit_v4a')).find((d) => d.day === today).views, 2);
    const siteViews = await store.getSiteDailyViews(today, 10);
    assert.equal(siteViews.length, 2);
    assert.equal(siteViews[0].siteId, 'sit_v4a');
    assert.equal(siteViews[0].name, 'v4-a');
    assert.equal(siteViews[0].owner, 'v4-owner');
    assert.equal(siteViews[0].projectId, 'v4-proj');
    assert.equal(siteViews[0].taskId, 'v4-task');
    assert.equal(siteViews[0].source, 'v4-source');
    assert.equal(siteViews[0].views, 2);
    assert.equal(siteViews[0].shares, 1);
    assert.equal(siteViews[1].siteId, 'sit_v4b');
    assert.equal(siteViews[1].views, 1);
    assert.equal((await store.getSiteDailyViews(today, 1)).length, 1);
    const shareViews = await store.getShareDailyViews(today, { siteId: 'sit_v4a', limit: 10 });
    assert.equal(shareViews.length, 1);
    assert.equal(shareViews[0].shareId, 'sh_v4a1');
    assert.equal(shareViews[0].siteId, 'sit_v4a');
    assert.equal(shareViews[0].label, 'v4 active');
    assert.equal(shareViews[0].siteName, 'v4-a');
    assert.equal(shareViews[0].views, 2);
    assert.equal(Number(shareViews[0].viewCount), 2);
    const allShareViews = await store.getShareDailyViews(today, { limit: 10 });
    assert.deepEqual(allShareViews.map((s) => s.shareId), ['sh_v4a1', 'sh_v4b']);

    const clearedLimit = await store.updateShare('sit_v4a', 'sh_v4a1', { maxViews: null });
    assert.equal(clearedLimit.maxViews, null);
    assert.equal(await store.recordView('sh_v4a1'), true);
    assert.equal(Number((await store.getShare('sit_v4a', 'sh_v4a1')).viewCount), 3);
    const loweredLimit = await store.updateShare('sit_v4a', 'sh_v4a1', { maxViews: 1 });
    assert.equal(Number(loweredLimit.maxViews), 1);
    assert.equal(await store.recordView('sh_v4a1'), false);

    const allShares = await store.listAllShares({});
    assert.equal(allShares.total, 3);
    assert.equal(allShares.rows.length, 3);
    const rowA1 = allShares.rows.find((r) => r.id === 'sh_v4a1');
    assert.equal(rowA1.siteName, 'v4-a');
    assert.equal(rowA1.siteOwner, 'v4-owner');
    assert.equal(rowA1.siteProjectId, 'v4-proj');
    assert.equal(rowA1.siteTaskId, 'v4-task');
    assert.equal(rowA1.siteSource, 'v4-source');
    assert.equal(Number(rowA1.maxViews), 1);
    assert.equal(rowA1.token, 'tok_v4a1_abcdefghijklmnop');
    assert.deepEqual(
      (await store.listAllShares({ status: 'active' })).rows.map((r) => r.id),
      ['sh_v4a1'],
    );
    assert.deepEqual(
      (await store.listAllShares({ status: 'revoked' })).rows.map((r) => r.id),
      ['sh_v4a2'],
    );
    assert.deepEqual(
      (await store.listAllShares({ status: 'expired' })).rows.map((r) => r.id),
      ['sh_v4b'],
    );
    assert.equal((await store.listAllShares({ owner: 'v4-owner' })).total, 2);
    assert.equal((await store.listAllShares({ source: 'v4-other-source' })).total, 1);
    assert.equal((await store.listAllShares({ siteId: 'sit_v4b' })).total, 1);
    const page = await store.listAllShares({ limit: 1, offset: 1 });
    assert.equal(page.total, 3);
    assert.equal(page.rows.length, 1);

    await store.deleteSite('sit_v4a');
    await store.deleteSite('sit_v4b');
    assert.equal((await store.listAllShares({})).total, 0);
    const noViews = await store.pool.query('SELECT count(*)::int AS n FROM pages_share_daily_views');
    assert.equal(noViews.rows[0].n, 0);

    // v0.5: share slug uniqueness, global search, and share analytics slugs.
    await store.createSite({
      id: 'sit_v5a',
      name: 'V5 Shop',
      sha256: '5'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
      owner: 'v5-owner',
      projectId: 'v5-project',
      taskId: 'v5-task',
      source: 'v5-source',
    });
    await store.createSite({
      id: 'sit_v5b',
      name: 'V5 Docs',
      sha256: '6'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
      owner: 'v5-other',
      source: 'v5-other-source',
    });
    const s1 = await store.createShare({
      id: 'sh_v5a1',
      siteId: 'sit_v5a',
      token: 'tok_v5a1_abcdefghijklmnop',
      slug: 'v5-shop',
      label: 'V5 Shop Preview',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    assert.equal(s1.slug, 'v5-shop');
    const s2 = await store.createShare({
      id: 'sh_v5b1',
      siteId: 'sit_v5b',
      token: 'tok_v5b1_abcdefghijklmnop',
      label: 'Docs Landing',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    assert.equal(s2.slug, null);
    assert.equal((await store.getShareBySlug('v5-shop')).id, 'sh_v5a1');
    assert.equal(await store.getShareBySlug('missing-slug'), null);
    assert.equal((await store.getShareById('sh_v5b1')).siteId, 'sit_v5b');
    assert.equal(await store.getShareById('sh_missing'), null);

    let slugErr = null;
    try {
      await store.createShare({
        id: 'sh_v5dup',
        siteId: 'sit_v5b',
        token: 'tok_v5dup_abcdefghijklmnop',
        slug: 'v5-shop',
        expiresAt: new Date(Date.now() + 3600_000),
      });
    } catch (e) {
      slugErr = e;
    }
    assert.equal(slugErr?.code, 'slug_taken');
    slugErr = null;
    try {
      await store.updateShare('sit_v5b', 'sh_v5b1', { slug: 'v5-shop' });
    } catch (e) {
      slugErr = e;
    }
    assert.equal(slugErr?.code, 'slug_taken');
    const renamedV5 = await store.updateShare('sit_v5a', 'sh_v5a1', { slug: 'v5-shop-renamed' });
    assert.equal(renamedV5.slug, 'v5-shop-renamed');
    assert.equal(await store.getShareBySlug('v5-shop'), null);
    assert.equal((await store.getShareBySlug('v5-shop-renamed')).id, 'sh_v5a1');
    const slottedV5 = await store.updateShare('sit_v5b', 'sh_v5b1', { slug: 'v5-docs' });
    assert.equal(slottedV5.slug, 'v5-docs');

    assert.equal(await store.recordView('sh_v5a1'), true);
    const qSlug = await store.listAllShares({ q: 'V5-SHOP-RENAMED' });
    assert.equal(qSlug.total, 1);
    assert.equal(qSlug.rows[0].id, 'sh_v5a1');
    assert.equal(qSlug.rows[0].slug, 'v5-shop-renamed');
    assert.equal((await store.listAllShares({ q: 'v5-other-source' })).total, 1);
    assert.equal((await store.listAllShares({ q: 'Docs Landing' })).total, 1);
    assert.equal((await store.listAllShares({ q: 'v5-project' })).total, 1);
    assert.equal((await store.listAllShares({ q: '%' })).total, 0);
    assert.equal((await store.listAllShares({ q: '_nomatch_' })).total, 0);
    const qCombined = await store.listAllShares({ q: 'shop', owner: 'v5-owner', limit: 1, offset: 0 });
    assert.equal(qCombined.total, 1);
    const todayV5 = new Date().toISOString().slice(0, 10);
    const shareViewsV5 = await store.getShareDailyViews(todayV5, { siteId: 'sit_v5a', limit: 10 });
    assert.equal(shareViewsV5[0].shareId, 'sh_v5a1');
    assert.equal(shareViewsV5[0].slug, 'v5-shop-renamed');
    assert.equal(shareViewsV5[0].views, 1);
    await store.deleteSite('sit_v5a');
    await store.deleteSite('sit_v5b');
    assert.equal(await store.getShareBySlug('v5-shop-renamed'), null);
    assert.equal((await store.listAllShares({})).total, 0);

    // v0.6: site listing q search/escaping and share token rotation.
    await store.createSite({
      id: 'sit_v6a',
      name: 'V6 Alpha Site',
      sha256: '7'.repeat(64),
      fileCount: 2,
      totalBytes: 20,
      owner: 'v6-team-a',
      projectId: 'v6-proj-a',
      taskId: 'v6-task-a',
      source: 'v6-source-a',
    });
    await store.createSite({
      id: 'sit_v6b',
      name: 'V6 Beta Site',
      sha256: '8'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
      owner: 'v6-team-b',
      projectId: 'v6-proj-b',
      taskId: 'v6-task-b',
      source: 'v6-source-b',
    });
    assert.equal((await store.listSites({ q: 'v6 alpha' })).length, 1);
    assert.equal((await store.listSites({ q: 'V6-TEAM-A' }))[0].id, 'sit_v6a');
    assert.equal((await store.listSites({ q: 'v6-proj-b' }))[0].id, 'sit_v6b');
    assert.equal((await store.listSites({ q: 'v6-task-a' }))[0].id, 'sit_v6a');
    assert.equal((await store.listSites({ q: 'v6-source-b' }))[0].id, 'sit_v6b');
    assert.equal((await store.listSites({ q: '%' })).length, 0);
    assert.equal((await store.listSites({ owner: 'v6-team-a', q: 'beta' })).length, 0);
    assert.equal((await store.listSites({ owner: 'v6-team-a' })).length, 1);

    const v6ShareA = await store.createShare({
      id: 'sh_v6a',
      siteId: 'sit_v6a',
      token: 'tok_v6a_abcdefghijklmnopqr',
      label: 'V6 A',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const v6ShareB = await store.createShare({
      id: 'sh_v6b',
      siteId: 'sit_v6b',
      token: 'tok_v6b_abcdefghijklmnopqr',
      label: 'V6 B',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const v6Rotated = await store.updateShare('sit_v6a', 'sh_v6a', { token: 'tok_v6a_rotated_abcdefghij' });
    assert.equal(v6Rotated.token, 'tok_v6a_rotated_abcdefghij');
    assert.equal(await store.getShareByToken(v6ShareA.token), null);
    assert.equal((await store.getShareByToken('tok_v6a_rotated_abcdefghij')).id, 'sh_v6a');
    let v6TokenErr = null;
    try {
      await store.updateShare('sit_v6a', 'sh_v6a', { token: v6ShareB.token });
    } catch (e) {
      v6TokenErr = e;
    }
    assert.equal(v6TokenErr?.code, 'token_taken');
    assert.equal((await store.getShareById('sh_v6a')).token, 'tok_v6a_rotated_abcdefghij');
    await store.deleteSite('sit_v6a');
    await store.deleteSite('sit_v6b');

    // v0.13: scheduled share columns, max_versions, webhook site_ids and audit range/paging.
    const v13Site = await store.createSite({
      id: 'sit_v13',
      name: 'V13 Site',
      sha256: '9'.repeat(64),
      fileCount: 1,
      totalBytes: 20,
      maxVersions: 5,
    });
    assert.equal(v13Site.maxVersions, 5);
    assert.equal((await store.updateSite('sit_v13', { maxVersions: 2 })).maxVersions, 2);
    assert.equal((await store.updateSite('sit_v13', { maxVersions: null })).maxVersions, null);
    const v13Start = new Date(Date.now() + 3600_000);
    const v13Share = await store.createShare({
      id: 'sh_v13',
      siteId: 'sit_v13',
      token: 'tok_v13_abcdefghijklmnopqr',
      label: 'scheduled',
      expiresAt: new Date(Date.now() + 7200_000),
      startsAt: v13Start,
      bannerText: 'PG banner',
      allowDownload: true,
    });
    assert.ok(v13Share.startsAt instanceof Date);
    assert.equal(v13Share.bannerText, 'PG banner');
    assert.equal(v13Share.allowDownload, true);
    assert.equal(Number(v13Share.downloadCount), 0);
    assert.equal(await store.recordDownload('sh_v13'), 1);
    assert.equal(await store.recordDownload('sh_v13'), 2);
    const v14Row = (await store.listAllShares({ siteId: 'sit_v13' })).rows.find((r) => r.id === 'sh_v13');
    assert.equal(v14Row.allowDownload, true);
    assert.equal(Number(v14Row.downloadCount), 2);
    const v14Disabled = await store.updateShare('sit_v13', 'sh_v13', { allowDownload: false });
    assert.equal(v14Disabled.allowDownload, false);
    assert.equal((await store.updateShare('sit_v13', 'sh_v13', { allowDownload: true })).allowDownload, true);
    assert.equal(await store.recordDownload('sh_missing'), null);
    assert.deepEqual((await store.listAllShares({ status: 'scheduled', siteId: 'sit_v13' })).rows.map((r) => r.id), ['sh_v13']);
    assert.equal((await store.listAllShares({ status: 'active', siteId: 'sit_v13' })).total, 0);
    const v13Cleared = await store.updateShare('sit_v13', 'sh_v13', { startsAt: null, bannerText: '' });
    assert.equal(v13Cleared.startsAt, null);
    assert.equal(v13Cleared.bannerText, '');
    assert.equal((await store.listAllShares({ status: 'scheduled', siteId: 'sit_v13' })).total, 0);
    assert.equal((await store.listAllShares({ status: 'active', siteId: 'sit_v13' })).total, 1);

    const v13Hook = await store.createWebhook({
      id: 'wh_v13',
      url: 'https://example.com/v13',
      events: ['*'],
      secret: 'whsec_v13_secret_123',
      siteIds: ['sit_v13', 'sit_other'],
    });
    assert.deepEqual(v13Hook.siteIds, ['sit_v13', 'sit_other']);
    assert.deepEqual((await store.getWebhook('wh_v13')).siteIds, ['sit_v13', 'sit_other']);
    const v13HookUpdated = await store.updateWebhook('wh_v13', { siteIds: ['sit_v13'] });
    assert.deepEqual(v13HookUpdated.siteIds, ['sit_v13']);
    assert.deepEqual((await store.listWebhooks()).find((w) => w.id === 'wh_v13').siteIds, ['sit_v13']);
    assert.deepEqual((await store.updateWebhook('wh_v13', { siteIds: [] })).siteIds, []);
    assert.equal((await store.deleteWebhook('wh_v13')).id, 'wh_v13');

    await store.pool.query(`INSERT INTO pages_audit_log (at, action, subject_type, subject_id, detail) VALUES
      ('2026-01-15T10:00:00Z', 'pg.v13.jan', 'system', 'jan-1', '{}'::jsonb),
      ('2026-06-15T10:00:00Z', 'pg.v13.jun', 'system', 'jun-1', '{}'::jsonb)`);
    const junRows = await store.listAudit({ from: new Date('2026-06-01T00:00:00Z'), to: new Date('2026-06-30T23:59:59.999Z') });
    assert.deepEqual(junRows.map((r) => r.action), ['pg.v13.jun']);
    const janRangeRows = await store.listAudit({ action: 'pg.v13.jan', from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-01-31T23:59:59.999Z') });
    assert.equal(janRangeRows.length, 1);
    assert.equal(await store.countAudit({ from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-06-30T23:59:59.999Z') }), 2);
    const paged = await store.listAudit({ from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-06-30T23:59:59.999Z'), limit: 1, offset: 1 });
    assert.deepEqual(paged.map((r) => r.action), ['pg.v13.jan']);
    assert.equal((await store.listAudit({ from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-06-30T23:59:59.999Z'), limit: 1, offset: 5 })).length, 0);

    await store.deleteSite('sit_v13');

    // v0.2 -> v0.5 schema migration: an existing v0.2 database (no
    // current_version / access_code_hash / max_views / slug / versions / daily
    // views) migrates in place and keeps legacy rows readable with currentVersion=0.
    await store.pool.query('DROP TABLE IF EXISTS pages_site_domains, pages_audit_log, pages_reports, pages_deploy_tokens, pages_share_daily_downloads, pages_share_daily_visitors, pages_share_referrer_daily_views, pages_share_path_daily_views, pages_share_daily_views, pages_shares, pages_site_versions, pages_sites, pages_webhook_deliveries, pages_webhooks, pages_api_tokens, pages_owner_quotas CASCADE');
    await store.pool.query(`
      CREATE TABLE pages_sites (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, sha256 TEXT NOT NULL,
        file_count INTEGER NOT NULL DEFAULT 0, total_bytes BIGINT NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active', spa BOOLEAN NOT NULL DEFAULT false,
        owner TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL DEFAULT '',
        task_id TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE pages_shares (
        id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES pages_sites(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE, label TEXT NOT NULL DEFAULT '',
        expires_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        view_count BIGINT NOT NULL DEFAULT 0, last_viewed_at TIMESTAMPTZ
      );
      CREATE TABLE pages_reports (
        id TEXT PRIMARY KEY, token TEXT, site_id TEXT, reason TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE pages_audit_log (
        id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(),
        action TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
        detail JSONB NOT NULL DEFAULT '{}'::jsonb
      );
      INSERT INTO pages_sites (id, name, sha256, file_count, total_bytes, owner, project_id, task_id, source)
      VALUES ('sit_legacy_v2', 'legacy v0.2', '${'f'.repeat(64)}', 1, 42, 'old-owner', 'old-proj', 'old-task', 'old-source');
      INSERT INTO pages_shares (id, site_id, token, label, expires_at)
      VALUES ('sh_legacy_v2', 'sit_legacy_v2', 'tok_legacy_v2_abcdefghijkl', 'old', now() + interval '1 hour');
    `);
    const migrated = new PgStore(url);
    await migrated.init();
    try {
      const legacySite = await migrated.getSite('sit_legacy_v2');
      assert.equal(legacySite.name, 'legacy v0.2');
      assert.equal(legacySite.owner, 'old-owner');
      assert.equal(Number(legacySite.currentVersion), 0);
      assert.deepEqual(await migrated.listSiteVersions('sit_legacy_v2'), []);
      assert.equal((await migrated.getUsage()).bytes, 42);
      const legacyShare = await migrated.getShareByToken('tok_legacy_v2_abcdefghijkl');
      assert.equal(legacyShare.label, 'old');
      assert.equal(legacyShare.accessCodeHash, '');
      assert.equal(legacyShare.maxViews, null);
      assert.equal(legacyShare.slug, null);

      await migrated.createSiteVersion({
        id: 'ver_legacy_1',
        siteId: 'sit_legacy_v2',
        version: 1,
        sha256: 'f'.repeat(64),
        fileCount: 1,
        totalBytes: 42,
        note: 'legacy',
      });
      const current = await migrated.setSiteCurrentVersion('sit_legacy_v2', {
        version: 1,
        sha256: 'f'.repeat(64),
        fileCount: 1,
        totalBytes: 42,
      });
      assert.equal(Number(current.currentVersion), 1);
      const legacyMigrated = await migrated.updateShare('sit_legacy_v2', 'sh_legacy_v2', {
        accessCodeHash: 'scrypt$migrated$hash',
        maxViews: 1,
        slug: 'legacy-v5',
      });
      assert.equal(legacyMigrated.slug, 'legacy-v5');
      assert.equal((await migrated.getShareBySlug('legacy-v5')).id, 'sh_legacy_v2');
      assert.equal((await migrated.listAllShares({ q: 'legacy-v5' })).total, 1);
      assert.equal(await migrated.recordView('sh_legacy_v2'), true);
      assert.equal(await migrated.recordView('sh_legacy_v2'), false);
      assert.equal((await migrated.getDailyViews(new Date().toISOString().slice(0, 10)))[0].views, 1);
      assert.equal(legacySite.expiresAt, null);
      const past = new Date(Date.now() - 3600 * 1000);
      const expiredSite = await migrated.updateSite('sit_legacy_v2', { expiresAt: past });
      assert.equal(new Date(expiredSite.expiresAt).getTime(), past.getTime());
      assert.ok((await migrated.listExpiredSites(new Date())).some((s) => s.id === 'sit_legacy_v2'));
      const clearedSite = await migrated.updateSite('sit_legacy_v2', { expiresAt: null });
      assert.equal(clearedSite.expiresAt, null);
      const previewShare = await migrated.updateShare('sit_legacy_v2', 'sh_legacy_v2', {
        title: '预览标题',
        description: '预览描述',
      });
      assert.equal(previewShare.title, '预览标题');
      assert.equal(previewShare.description, '预览描述');
      assert.equal(legacyShare.title || '', '');
      // v0.13 columns are added by init() on legacy schemas and are writable.
      assert.equal((await migrated.updateSite('sit_legacy_v2', { maxVersions: 3 })).maxVersions, 3);
      assert.equal((await migrated.updateSite('sit_legacy_v2', { maxVersions: null })).maxVersions, null);
      const legacyScheduled = await migrated.updateShare('sit_legacy_v2', 'sh_legacy_v2', {
        startsAt: new Date(Date.now() + 3600_000),
        bannerText: 'legacy banner',
      });
      assert.ok(legacyScheduled.startsAt instanceof Date);
      assert.equal(legacyScheduled.bannerText, 'legacy banner');
      assert.deepEqual((await migrated.listAllShares({ status: 'scheduled', siteId: 'sit_legacy_v2' })).rows.map((r) => r.id), ['sh_legacy_v2']);
      const legacyUnscheduled = await migrated.updateShare('sit_legacy_v2', 'sh_legacy_v2', { startsAt: null, bannerText: '' });
      assert.equal(legacyUnscheduled.startsAt, null);
      assert.equal(legacyUnscheduled.bannerText, '');
      assert.equal((await migrated.listAllShares({ status: 'active', siteId: 'sit_legacy_v2' })).total, 1);
      // v0.14 columns are added by init() on legacy schemas and are writable.
      const legacyAllow = await migrated.updateShare('sit_legacy_v2', 'sh_legacy_v2', { allowDownload: true });
      assert.equal(legacyAllow.allowDownload, true);
      assert.equal(Number(legacyAllow.downloadCount), 0);
      assert.equal(await migrated.recordDownload('sh_legacy_v2'), 1);
      const legacyDl = await migrated.getShare('sit_legacy_v2', 'sh_legacy_v2');
      assert.equal(legacyDl.allowDownload, true);
      assert.equal(Number(legacyDl.downloadCount), 1);
      const deployTok = await migrated.createDeployToken({
        id: 'dpt_test_v7',
        siteId: 'sit_legacy_v2',
        tokenHash: 'h'.repeat(64),
        tokenHint: 'abc123',
        label: 'ci',
        expiresAt: null,
      });
      assert.equal(deployTok.label, 'ci');
      assert.equal((await migrated.listDeployTokens('sit_legacy_v2'))[0].tokenHint, 'abc123');
      assert.equal((await migrated.getDeployTokenByHash('h'.repeat(64))).id, 'dpt_test_v7');
      assert.equal((await migrated.getDeployToken('sit_legacy_v2', 'dpt_test_v7')).tokenHint, 'abc123');
      await migrated.touchDeployToken('dpt_test_v7');
      assert.ok((await migrated.getDeployToken('sit_legacy_v2', 'dpt_test_v7')).lastUsedAt);
      const revoked = await migrated.revokeDeployToken('sit_legacy_v2', 'dpt_test_v7');
      assert.ok(revoked.revokedAt);

      // v0.8: site rules JSONB on migrated table and detailed traffic analytics.
      assert.deepEqual(legacySite.redirects, []);
      assert.deepEqual(legacySite.headers, []);
      const rulesSite = await migrated.updateSite('sit_legacy_v2', {
        redirects: [{ from: '/legacy', to: '/new', status: 302 }],
        headers: [{ source: '/*', headers: { 'Referrer-Policy': 'same-origin' } }],
      });
      assert.deepEqual(rulesSite.redirects, [{ from: '/legacy', to: '/new', status: 302 }]);
      assert.deepEqual(rulesSite.headers, [{ source: '/*', headers: { 'Referrer-Policy': 'same-origin' } }]);
      await migrated.recordTraffic({ shareId: 'sh_legacy_v2', path: '/', referrer: 'direct', visitorHash: 'v_hash_1' });
      await migrated.recordTraffic({ shareId: 'sh_legacy_v2', path: '/', referrer: 'direct', visitorHash: 'v_hash_1' });
      await migrated.recordTraffic({ shareId: 'sh_legacy_v2', path: '/about', referrer: 'www.google.com', visitorHash: 'v_hash_2' });
      const today = new Date().toISOString().slice(0, 10);
      assert.equal(await migrated.getUniqueVisitors(today, { siteId: 'sit_legacy_v2' }), 2);
      assert.equal(await migrated.getUniqueVisitors(today, { shareId: 'sh_legacy_v2' }), 2);
      assert.deepEqual(await migrated.getDailyVisitors(today, { shareId: 'sh_legacy_v2' }), [{ day: today, visitors: 2 }]);
      assert.deepEqual(await migrated.getAnalyticsPaths(today, { siteId: 'sit_legacy_v2', limit: 10 }), [
        { path: '/', views: 2 },
        { path: '/about', views: 1 },
      ]);
      assert.deepEqual(await migrated.getAnalyticsReferrers(today, { shareId: 'sh_legacy_v2', limit: 10 }), [
        { referrer: 'direct', views: 2 },
        { referrer: 'www.google.com', views: 1 },
      ]);
      assert.equal((await migrated.getDailyViews(today, 'sit_legacy_v2', 'sh_legacy_v2'))[0].views, 1);
      const deletedAnalytics = await migrated.deleteAnalyticsBefore('2999-01-01');
      assert.equal(deletedAnalytics.paths, 2);
      assert.equal(deletedAnalytics.referrers, 2);
      assert.equal(deletedAnalytics.visitors, 2);
      assert.equal(deletedAnalytics.downloads, 1);

      // v0.15: max_downloads, daily downloads, scheduled activation columns and deploy token rotation.
      const legacyCapped = await migrated.updateShare('sit_legacy_v2', 'sh_legacy_v2', { maxDownloads: 2 });
      assert.equal(legacyCapped.maxDownloads, 2);
      assert.equal(await migrated.recordDownload('sh_legacy_v2'), 2);
      assert.equal(await migrated.recordDownload('sh_legacy_v2'), false);
      assert.equal(await migrated.recordDownload('sh_missing'), null);
      assert.deepEqual(await migrated.getDailyDownloads(today, 'sit_legacy_v2', 'sh_legacy_v2'), [{ day: today, downloads: 1 }]);
      const legacyDeletedDl = await migrated.deleteAnalyticsBefore('2999-01-01');
      assert.equal(legacyDeletedDl.downloads, 1);
      assert.deepEqual(await migrated.getDailyDownloads(today, 'sit_legacy_v2', 'sh_legacy_v2'), []);
      const legacyDueAt = new Date(Date.now() + 3600_000);
      const legacyScheduledSite = await migrated.scheduleVersionActivation('sit_legacy_v2', { version: 1, activateAt: legacyDueAt });
      assert.equal(legacyScheduledSite.scheduledVersion, 1);
      assert.equal(legacyScheduledSite.scheduledActivateAt.getTime(), legacyDueAt.getTime());
      const legacyDueList = await migrated.listDueScheduledActivations(new Date(Date.now() + 7200_000));
      assert.ok(legacyDueList.some((row) => row.id === 'sit_legacy_v2' && row.scheduledVersion === 1));
      assert.equal(await migrated.applyScheduledActivation('sit_legacy_v2', {
        version: 2, activateAt: legacyDueAt, sha256: 'f'.repeat(64), fileCount: 1, totalBytes: 1, spa: null,
      }), null);
      const legacyActivated = await migrated.applyScheduledActivation('sit_legacy_v2', {
        version: 1, activateAt: legacyDueAt, sha256: legacySite.sha256, fileCount: legacySite.fileCount, totalBytes: legacySite.totalBytes, spa: null,
      });
      assert.equal(legacyActivated.currentVersion, 1);
      assert.equal(legacyActivated.scheduledVersion, null);
      assert.equal(legacyActivated.scheduledActivateAt, null);
      assert.equal(await migrated.applyScheduledActivation('sit_legacy_v2', {
        version: 1, activateAt: legacyDueAt, sha256: legacySite.sha256, fileCount: legacySite.fileCount, totalBytes: legacySite.totalBytes, spa: null,
      }), null);
      const legacyTok2 = await migrated.createDeployToken({
        id: 'dpt_test_v8', siteId: 'sit_legacy_v2', tokenHash: 'i'.repeat(64), tokenHint: 'oldhint', label: 'ci2', expiresAt: null,
      });
      assert.equal(legacyTok2.tokenHint, 'oldhint');
      const legacyRotated = await migrated.rotateDeployToken('sit_legacy_v2', 'dpt_test_v8', { tokenHash: 'j'.repeat(64), tokenHint: 'newhint' });
      assert.equal(legacyRotated.tokenHint, 'newhint');
      assert.equal(await migrated.getDeployTokenByHash('i'.repeat(64)), null);
      assert.equal((await migrated.getDeployTokenByHash('j'.repeat(64))).id, 'dpt_test_v8');
      assert.equal(await migrated.getUniqueVisitors(today, { shareId: 'sh_legacy_v2' }), 0);
      assert.deepEqual(await migrated.getAnalyticsPaths(today, { siteId: 'sit_legacy_v2' }), []);

      // v0.9: tags on migrated sites and webhook subscriptions/deliveries.
      assert.deepEqual(legacySite.tags, []);
      const migratedTags = await migrated.updateSite('sit_legacy_v2', { tags: ['legacy', 'erp'] });
      assert.deepEqual(migratedTags.tags, ['legacy', 'erp']);
      assert.equal((await migrated.listSites({ tag: 'legacy' }))[0].id, 'sit_legacy_v2');

      const hook = await migrated.createWebhook({
        id: 'wh_pg01',
        url: 'https://example.com/hook',
        description: 'pg hook',
        events: ['site.created', 'share.created'],
        secret: 'whsec_pg_secret_123',
        enabled: true,
      });
      assert.equal(hook.id, 'wh_pg01');
      assert.deepEqual(hook.events, ['site.created', 'share.created']);
      assert.equal(hook.enabled, true);
      assert.equal((await migrated.getWebhook('wh_pg01')).secret, 'whsec_pg_secret_123');
      assert.equal((await migrated.listWebhooks()).length, 1);
      const updatedHook = await migrated.updateWebhook('wh_pg01', {
        description: 'updated',
        events: ['*'],
        enabled: false,
        secret: 'whsec_pg_secret_456',
        siteIds: ['sit_legacy_v2'],
      });
      assert.deepEqual(updatedHook.siteIds, ['sit_legacy_v2']);
      assert.equal(updatedHook.description, 'updated');
      assert.deepEqual(updatedHook.events, ['*']);
      assert.equal(updatedHook.enabled, false);
      assert.equal(updatedHook.secret, 'whsec_pg_secret_456');
      assert.equal((await migrated.updateWebhook('wh_missing', { enabled: true })), null);
      assert.equal((await migrated.deleteWebhook('wh_missing')), null);

      const oldDelivery = await migrated.createWebhookDelivery({
        id: 'whd_pg_old',
        webhookId: 'wh_pg01',
        event: 'site.created',
        payload: { id: 'evt_pg1', event: 'site.created', data: { siteId: 'sit_legacy_v2' } },
        status: 'success',
        attempts: 1,
        lastStatusCode: 200,
        lastError: '',
        nextAttemptAt: null,
        deliveredAt: new Date(),
      });
      assert.equal(oldDelivery.id, 'whd_pg_old');
      assert.equal(oldDelivery.status, 'success');
      assert.equal(oldDelivery.lastStatusCode, 200);
      const dueDelivery = await migrated.createWebhookDelivery({
        id: 'whd_pg_due',
        webhookId: 'wh_pg01',
        event: 'share.created',
        payload: { event: 'share.created' },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(Date.now() - 1000),
      });
      assert.equal((await migrated.getWebhookDelivery('whd_pg_due')).event, 'share.created');
      assert.deepEqual((await migrated.listWebhookDeliveries('wh_pg01', { limit: 10 })).map((d) => d.id).sort(), ['whd_pg_due', 'whd_pg_old']);
      assert.deepEqual((await migrated.listDueWebhookDeliveries(new Date(), 10)).map((d) => d.id), ['whd_pg_due']);
      const updatedDelivery = await migrated.updateWebhookDelivery('whd_pg_due', {
        status: 'success',
        attempts: 1,
        lastStatusCode: 204,
        lastError: '',
        nextAttemptAt: null,
        deliveredAt: new Date(),
      });
      assert.equal(updatedDelivery.status, 'success');
      assert.equal(updatedDelivery.lastStatusCode, 204);
      assert.ok(updatedDelivery.deliveredAt instanceof Date);
      assert.deepEqual(await migrated.listDueWebhookDeliveries(new Date(), 10), []);
      assert.equal(await migrated.deleteWebhookDeliveriesBefore(new Date(Date.now() + 60_000)), 2);
      assert.deepEqual(await migrated.listWebhookDeliveries('wh_pg01'), []);

      const cascadeDelivery = await migrated.createWebhookDelivery({
        id: 'whd_pg_cascade',
        webhookId: 'wh_pg01',
        event: 'webhook.test',
        payload: {},
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(),
      });
      assert.equal(cascadeDelivery.webhookId, 'wh_pg01');
      const deletedHook = await migrated.deleteWebhook('wh_pg01');
      assert.equal(deletedHook.id, 'wh_pg01');
      assert.equal(await migrated.getWebhook('wh_pg01'), null);
      assert.equal(await migrated.getWebhookDelivery('whd_pg_cascade'), null);

      // v0.10: scoped API tokens and per-owner quotas.
      const tok = await migrated.createApiToken({
        id: 'tok_pg01',
        name: 'pg reader',
        tokenHash: 'a'.repeat(64),
        tokenHint: 'abcdef',
        scopes: ['sites:read', 'shares:read'],
        expiresAt: new Date(Date.now() + 3600_000),
      });
      assert.equal(tok.id, 'tok_pg01');
      assert.deepEqual(tok.scopes, ['sites:read', 'shares:read']);
      assert.equal(tok.tokenHint, 'abcdef');
      assert.ok(tok.expiresAt instanceof Date);
      assert.equal(tok.revokedAt, null);
      assert.equal(tok.tokenHash, undefined);
      assert.equal((await migrated.getApiToken('tok_pg01')).name, 'pg reader');
      assert.equal((await migrated.getApiTokenByHash('a'.repeat(64))).id, 'tok_pg01');
      assert.equal(await migrated.getApiToken('tok_missing'), null);
      assert.equal(await migrated.getApiTokenByHash('b'.repeat(64)), null);
      const listedTokens = await migrated.listApiTokens();
      assert.equal(listedTokens.length, 1);
      assert.equal(listedTokens[0].id, 'tok_pg01');
      const rotatedTok = await migrated.rotateApiToken('tok_pg01', { tokenHash: 'c'.repeat(64), tokenHint: '123456' });
      assert.equal(rotatedTok.tokenHint, '123456');
      assert.equal(await migrated.getApiTokenByHash('a'.repeat(64)), null);
      assert.equal((await migrated.getApiTokenByHash('c'.repeat(64))).id, 'tok_pg01');
      const touchedTok = await migrated.touchApiToken('tok_pg01');
      assert.ok(touchedTok.lastUsedAt instanceof Date);
      const revokedTok = await migrated.revokeApiToken('tok_pg01');
      assert.ok(revokedTok.revokedAt instanceof Date);
      assert.ok((await migrated.revokeApiToken('tok_pg01')).revokedAt instanceof Date);
      assert.equal(await migrated.revokeApiToken('tok_missing'), null);
      assert.equal(await migrated.rotateApiToken('tok_missing', { tokenHash: 'd'.repeat(64) }), null);
      assert.equal((await migrated.listApiTokens())[0].revokedAt instanceof Date, true);

      // The migrated legacy site (owner old-owner) has one version and one active share.
      const usageBeforeQuota = await migrated.getOwnerUsage('old-owner');
      assert.deepEqual(usageBeforeQuota, { sites: 1, bytes: 42, shares: 1, activeShares: 1 });
      assert.deepEqual(await migrated.getOwnerUsage('nobody'), { sites: 0, bytes: 0, shares: 0, activeShares: 0 });
      assert.equal(await migrated.getOwnerQuota('old-owner'), null);
      const savedQuota = await migrated.setOwnerQuota('old-owner', {
        maxSites: 2,
        maxTotalBytes: 500,
        maxShares: 1,
      });
      assert.equal(savedQuota.owner, 'old-owner');
      assert.equal(savedQuota.maxSites, 2);
      assert.equal(Number(savedQuota.maxTotalBytes), 500);
      assert.equal(savedQuota.maxShares, 1);
      assert.ok(savedQuota.updatedAt instanceof Date);
      assert.equal((await migrated.getOwnerQuota('old-owner')).maxSites, 2);
      assert.equal((await migrated.listOwnerQuotas()).length, 1);
      const updatedQuota = await migrated.setOwnerQuota('old-owner', {
        maxSites: 3,
        maxTotalBytes: null,
        maxShares: 0,
      });
      assert.equal(updatedQuota.maxSites, 3);
      assert.equal(updatedQuota.maxTotalBytes, null);
      assert.equal(updatedQuota.maxShares, 0);
      assert.equal((await migrated.listOwnerQuotas())[0].maxShares, 0);
      assert.equal(await migrated.deleteOwnerQuota('old-owner'), true);
      assert.equal(await migrated.deleteOwnerQuota('old-owner'), false);
      assert.equal(await migrated.getOwnerQuota('old-owner'), null);
      assert.deepEqual(await migrated.listOwnerQuotas(), []);

      // listAudit honours maxLimit for larger export windows.
      await migrated.audit('audit.export.probe', 'system', 'probe', { n: 1 });
      assert.equal((await migrated.listAudit({ limit: 600 })).length, 1);
      assert.equal((await migrated.listAudit({ limit: 600, maxLimit: 10000 })).length, 1);
      // Migrated legacy audit table supports range, count and offset.
      await migrated.pool.query(`INSERT INTO pages_audit_log (at, action, subject_type, subject_id, detail) VALUES
        ('2026-02-10T00:00:00Z', 'pg.migrated.feb', 'system', 'feb-1', '{}'::jsonb),
        ('2026-07-10T00:00:00Z', 'pg.migrated.jul', 'system', 'jul-1', '{}'::jsonb)`);
      const migratedRange = await migrated.listAudit({
        from: new Date('2026-02-01T00:00:00Z'),
        to: new Date('2026-07-31T23:59:59.999Z'),
      });
      assert.deepEqual(migratedRange.map((r) => r.action), ['pg.migrated.jul', 'pg.migrated.feb']);
      assert.equal(await migrated.countAudit({ from: new Date('2026-02-01T00:00:00Z'), to: new Date('2026-07-31T23:59:59.999Z') }), 2);
      const migratedPage = await migrated.listAudit({
        from: new Date('2026-02-01T00:00:00Z'),
        to: new Date('2026-07-31T23:59:59.999Z'),
        limit: 1,
        offset: 1,
      });
      assert.deepEqual(migratedPage.map((r) => r.action), ['pg.migrated.feb']);

      await migrated.deleteSite('sit_legacy_v2');
      assert.equal(await migrated.getDeployToken('sit_legacy_v2', 'dpt_test_v7'), null);
    } finally {
      await migrated.close();
    }
  } finally {
    await store.close();
  }
});
test('PgStore v0.15: max downloads, daily downloads, scheduled activation and token rotation', { skip: !url }, async () => {
  const store = new PgStore(url);
  await store.init();
  await store.pool.query('DROP TABLE IF EXISTS pages_site_domains, pages_audit_log, pages_reports, pages_deploy_tokens, pages_share_daily_downloads, pages_share_daily_visitors, pages_share_referrer_daily_views, pages_share_path_daily_views, pages_share_daily_views, pages_shares, pages_site_versions, pages_sites, pages_webhook_deliveries, pages_webhooks, pages_api_tokens, pages_owner_quotas CASCADE');
  await store.init();
  try {
    const today = new Date().toISOString().slice(0, 10);
    const site = await store.createSite({
      id: 'sit_v15', name: 'pg-v15', sha256: 'a'.repeat(64), fileCount: 1, totalBytes: 100, spa: false,
    });
    assert.equal(site.scheduledVersion, null);
    assert.equal(site.scheduledActivateAt, null);
    await store.createSiteVersion({
      id: 'ver_v15_1', siteId: 'sit_v15', version: 1, sha256: 'a'.repeat(64), fileCount: 1, totalBytes: 100, note: '', spa: false,
    });
    await store.createSiteVersion({
      id: 'ver_v15_2', siteId: 'sit_v15', version: 2, sha256: 'b'.repeat(64), fileCount: 2, totalBytes: 200, note: 'next', spa: true,
    });
    const capped = await store.createShare({
      id: 'sh_v15_cap', siteId: 'sit_v15', token: 'tok_v15_cap_abcdefghijkl', label: 'capped',
      allowDownload: true, maxDownloads: 2,
    });
    assert.equal(capped.maxDownloads, 2);
    assert.equal(capped.allowDownload, true);
    assert.equal(await store.recordDownload('sh_v15_cap'), 1);
    assert.equal(await store.recordDownload('sh_v15_cap'), 2);
    assert.equal(await store.recordDownload('sh_v15_cap'), false);
    assert.equal(await store.recordDownload('sh_missing'), null);
    assert.equal(Number((await store.getShare('sit_v15', 'sh_v15_cap')).downloadCount), 2);
    assert.deepEqual(await store.getDailyDownloads(today, 'sit_v15', 'sh_v15_cap'), [{ day: today, downloads: 2 }]);
    assert.deepEqual(await store.getDailyDownloads(today), [{ day: today, downloads: 2 }]);
    const uncapped = await store.createShare({
      id: 'sh_v15_open', siteId: 'sit_v15', token: 'tok_v15_open_abcdefghijkl', label: 'open',
    });
    assert.equal(uncapped.maxDownloads, null);
    assert.equal(await store.recordDownload('sh_v15_open', '2020-01-01'), 1);
    assert.equal(await store.recordDownload('sh_v15_open', '2020-01-01'), 2);
    assert.deepEqual(await store.getDailyDownloads('2020-01-01', 'sit_v15', 'sh_v15_open'), [{ day: '2020-01-01', downloads: 2 }]);
    const cleared = await store.updateShare('sit_v15', 'sh_v15_cap', { maxDownloads: null });
    assert.equal(cleared.maxDownloads, null);
    assert.equal(await store.recordDownload('sh_v15_cap'), 3);
    assert.equal(Number((await store.getStats()).downloads), 5);
    const deleted = await store.deleteAnalyticsBefore('2020-01-02');
    assert.equal(deleted.downloads, 1);
    assert.deepEqual(await store.getDailyDownloads('2020-01-01'), [{ day: today, downloads: 3 }]);
    assert.deepEqual(await store.getDailyDownloads(today), [{ day: today, downloads: 3 }]);

    const dueAt = new Date(Date.now() + 3600_000);
    const scheduled = await store.scheduleVersionActivation('sit_v15', { version: 2, activateAt: dueAt });
    assert.equal(scheduled.scheduledVersion, 2);
    assert.equal(scheduled.scheduledActivateAt.getTime(), dueAt.getTime());
    assert.equal((await store.cancelScheduledActivation('sit_v15')).scheduledVersion, null);
    await store.scheduleVersionActivation('sit_v15', { version: 2, activateAt: dueAt });
    assert.deepEqual(await store.listDueScheduledActivations(new Date(Date.now() - 1000)), []);
    const due = await store.listDueScheduledActivations(new Date(Date.now() + 7200_000));
    assert.equal(due.length, 1);
    assert.equal(due[0].id, 'sit_v15');
    assert.equal(due[0].scheduledVersion, 2);
    assert.equal(due[0].scheduledActivateAt.getTime(), dueAt.getTime());
    assert.equal(await store.applyScheduledActivation('sit_v15', {
      version: 1, activateAt: dueAt, sha256: 'b'.repeat(64), fileCount: 2, totalBytes: 200, spa: true,
    }), null);
    assert.equal(await store.applyScheduledActivation('sit_v15', {
      version: 2, activateAt: new Date(dueAt.getTime() + 1000), sha256: 'b'.repeat(64), fileCount: 2, totalBytes: 200, spa: true,
    }), null);
    const applied = await store.applyScheduledActivation('sit_v15', {
      version: 2, activateAt: dueAt, sha256: 'b'.repeat(64), fileCount: 2, totalBytes: 200, spa: true,
    });
    assert.equal(applied.currentVersion, 2);
    assert.equal(applied.sha256, 'b'.repeat(64));
    assert.equal(applied.fileCount, 2);
    assert.equal(Number(applied.totalBytes), 200);
    assert.equal(applied.spa, true);
    assert.equal(applied.scheduledVersion, null);
    assert.equal(applied.scheduledActivateAt, null);
    assert.deepEqual(await store.listDueScheduledActivations(new Date(Date.now() + 7200_000)), []);
    assert.equal(await store.applyScheduledActivation('sit_v15', {
      version: 2, activateAt: dueAt, sha256: 'b'.repeat(64), fileCount: 2, totalBytes: 200, spa: true,
    }), null);

    const dpt = await store.createDeployToken({
      id: 'dpt_v15_rot', siteId: 'sit_v15', tokenHash: '1'.repeat(64), tokenHint: '111111', label: 'ci', expiresAt: null,
    });
    assert.equal(dpt.tokenHint, '111111');
    const dpt2 = await store.createDeployToken({
      id: 'dpt_v15_other', siteId: 'sit_v15', tokenHash: '3'.repeat(64), tokenHint: '333333', label: 'other', expiresAt: null,
    });
    assert.equal(dpt2.tokenHint, '333333');
    const rotated = await store.rotateDeployToken('sit_v15', 'dpt_v15_rot', { tokenHash: '2'.repeat(64), tokenHint: '222222' });
    assert.equal(rotated.tokenHint, '222222');
    assert.equal(await store.getDeployTokenByHash('1'.repeat(64)), null);
    assert.equal((await store.getDeployTokenByHash('2'.repeat(64))).id, 'dpt_v15_rot');
    await assert.rejects(
      () => store.rotateDeployToken('sit_v15', 'dpt_v15_rot', { tokenHash: '3'.repeat(64), tokenHint: 'dup' }),
      (err) => err.code === 'token_taken',
    );
    assert.equal((await store.getDeployToken('sit_v15', 'dpt_v15_rot')).tokenHint, '222222');
    assert.equal(await store.rotateDeployToken('sit_v15', 'dpt_missing', { tokenHash: '4'.repeat(64), tokenHint: '444444' }), null);
    await store.revokeDeployToken('sit_v15', 'dpt_v15_rot');
    assert.equal(await store.rotateDeployToken('sit_v15', 'dpt_v15_rot', { tokenHash: '5'.repeat(64), tokenHint: '555555' }), null);

    await store.deleteSite('sit_v15');
    assert.deepEqual(await store.getDailyDownloads(today), []);
  } finally {
    await store.close();
  }
});


test('PgStore v0.16: legacy schema migration, domains, scan fields and owner tokens', { skip: !url }, async () => {
  const store = new PgStore(url);
  await store.init();
  await store.pool.query('DROP TABLE IF EXISTS pages_site_domains, pages_audit_log, pages_reports, pages_deploy_tokens, pages_share_daily_downloads, pages_share_daily_visitors, pages_share_referrer_daily_views, pages_share_path_daily_views, pages_share_daily_views, pages_shares, pages_site_versions, pages_sites, pages_webhook_deliveries, pages_webhooks, pages_api_tokens, pages_owner_quotas CASCADE');
  await store.init();
  try {
    // Simulate a v0.15 database: strip new columns/table, then re-run init().
    await store.pool.query('ALTER TABLE pages_sites DROP COLUMN IF EXISTS allow_index, DROP COLUMN IF EXISTS scan_status, DROP COLUMN IF EXISTS scan_findings, DROP COLUMN IF EXISTS scan_at');
    await store.pool.query('ALTER TABLE pages_site_versions DROP COLUMN IF EXISTS scan_status, DROP COLUMN IF EXISTS scan_findings, DROP COLUMN IF EXISTS scan_at');
    await store.pool.query('ALTER TABLE pages_api_tokens DROP COLUMN IF EXISTS owner');
    await store.pool.query('DROP TABLE IF EXISTS pages_site_domains');
    await store.init();

    const cols = await store.pool.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND ((table_name = 'pages_sites' AND column_name IN ('allow_index','scan_status','scan_findings','scan_at')) OR (table_name = 'pages_site_versions' AND column_name IN ('scan_status','scan_findings','scan_at')) OR (table_name = 'pages_api_tokens' AND column_name = 'owner') OR table_name = 'pages_site_domains')",
    );
    const colNames = new Set(cols.rows.map((r) => `${r.table_name}.${r.column_name}`));
    for (const name of [
      'pages_sites.allow_index', 'pages_sites.scan_status', 'pages_sites.scan_findings', 'pages_sites.scan_at',
      'pages_site_versions.scan_status', 'pages_site_versions.scan_findings', 'pages_site_versions.scan_at',
      'pages_api_tokens.owner', 'pages_site_domains.hostname', 'pages_site_domains.verification_token',
      'pages_site_domains.tls_status', 'pages_site_domains.tls_checked_at', 'pages_site_domains.tls_summary',
    ]) {
      assert.ok(colNames.has(name), `missing migrated column ${name}`);
    }

    const site = await store.createSite({
      id: 'sit_v16a',
      name: 'pg-v16-site',
      sha256: 'a'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
      allowIndex: true,
      scanStatus: 'flagged',
      scanFindings: [{ rule: 'external_password_form', severity: 'block', message: 'bad form', file: 'index.html' }],
      scannedAt: new Date(),
    });
    assert.equal(site.allowIndex, true);
    assert.equal(site.scanStatus, 'flagged');
    assert.equal(site.scanFindings.length, 1);
    assert.equal(site.scanFindings[0].rule, 'external_password_form');
    assert.ok(site.scannedAt instanceof Date);

    const updated = await store.updateSite(site.id, {
      allowIndex: false,
      scanStatus: 'clean',
      scanFindings: [],
      scannedAt: new Date(),
    });
    assert.equal(updated.allowIndex, false);
    assert.equal(updated.scanStatus, 'clean');
    assert.deepEqual(updated.scanFindings, []);

    const version = await store.createSiteVersion({
      id: 'ver_v16a1',
      siteId: site.id,
      version: 1,
      sha256: 'a'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
      note: 'v16',
      spa: false,
      scanStatus: 'flagged',
      scanFindings: [{ rule: 'test_rule', severity: 'warn', message: 'warn', file: 'index.html' }],
      scannedAt: new Date(),
    });
    assert.equal(version.scanStatus, 'flagged');
    assert.equal(version.scanFindings[0].rule, 'test_rule');
    assert.ok(version.scannedAt instanceof Date);

    const domain = await store.createSiteDomain({
      id: 'dom_v16a1',
      siteId: site.id,
      hostname: 'shop.example.test',
      verificationToken: 'verifytoken123',
    });
    assert.equal(domain.status, 'pending');
    assert.equal(domain.verificationToken, 'verifytoken123');
    assert.equal((await store.listSiteDomains(site.id)).length, 1);
    assert.equal((await store.listAllSiteDomains()).length, 1);
    assert.equal((await store.getSiteDomainByHostname('shop.example.test')).id, 'dom_v16a1');
    assert.equal(await store.getActiveSiteDomainByHostname('shop.example.test'), null);
    const touched = await store.touchSiteDomainCheck(site.id, domain.id);
    assert.ok(touched.lastCheckedAt instanceof Date);
    const verified = await store.markSiteDomainVerified(site.id, domain.id);
    assert.equal(verified.status, 'active');
    assert.ok(verified.verifiedAt instanceof Date);
    assert.equal((await store.getActiveSiteDomainByHostname('shop.example.test')).id, 'dom_v16a1');

    // v0.16 domain TLS activation self-check persistence.
    const checkedAt = new Date();
    const blockedSummary = {
      ok: false,
      checks: { dnsA: { ok: false, reason: 'dns_a_missing' }, httpsHost: { ok: false, reason: 'https_host_unreachable' } },
      blockers: ['dnsA', 'httpsHost'],
      checkedAt: checkedAt.toISOString(),
    };
    const firstCheck = await store.recordSiteDomainCheck(site.id, domain.id, {
      tlsStatus: 'edge_activation_required',
      checkedAt,
      summary: blockedSummary,
    });
    assert.equal(firstCheck.previousTlsStatus, '');
    assert.equal(firstCheck.domain.tlsStatus, 'edge_activation_required');
    assert.ok(firstCheck.domain.tlsCheckedAt instanceof Date);
    assert.deepEqual(firstCheck.domain.tlsSummary, blockedSummary);
    assert.ok(firstCheck.domain.lastCheckedAt instanceof Date);
    assert.equal(await store.recordSiteDomainCheck(site.id, 'dom_missing', { tlsStatus: 'active', checkedAt, summary: blockedSummary }), null);
    const activeSummary = { ...blockedSummary, ok: true, blockers: [], checkedAt: checkedAt.toISOString() };
    const secondCheck = await store.recordSiteDomainCheck(site.id, domain.id, {
      tlsStatus: 'active',
      checkedAt,
      summary: activeSummary,
    });
    assert.equal(secondCheck.previousTlsStatus, 'edge_activation_required');
    assert.equal(secondCheck.domain.tlsStatus, 'active');
    const thirdCheck = await store.recordSiteDomainCheck(site.id, domain.id, {
      tlsStatus: 'active',
      checkedAt,
      summary: activeSummary,
    });
    assert.equal(thirdCheck.previousTlsStatus, 'active');
    const reloadedDomain = await store.getSiteDomain(site.id, domain.id);
    assert.equal(reloadedDomain.tlsStatus, 'active');
    assert.deepEqual(reloadedDomain.tlsSummary, activeSummary);

    const site2 = await store.createSite({
      id: 'sit_v16b',
      name: 'pg-v16-other',
      sha256: 'b'.repeat(64),
      fileCount: 1,
      totalBytes: 10,
    });
    await assert.rejects(
      () => store.createSiteDomain({ id: 'dom_v16b1', siteId: site2.id, hostname: 'shop.example.test', verificationToken: 'x' }),
      (err) => err.code === 'domain_taken',
    );
    const domain2 = await store.createSiteDomain({ id: 'dom_v16b2', siteId: site2.id, hostname: 'other.example.test', verificationToken: 'y' });
    assert.equal(domain2.hostname, 'other.example.test');
    await store.deleteSite(site2.id);
    assert.deepEqual(await store.listSiteDomains(site2.id), []);
    assert.equal(await store.getSiteDomainByHostname('other.example.test'), null);

    const removed = await store.deleteSiteDomain(site.id, domain.id);
    assert.equal(removed.id, 'dom_v16a1');
    assert.equal((await store.listSiteDomains(site.id)).length, 0);
    assert.equal(await store.getActiveSiteDomainByHostname('shop.example.test'), null);

    const token = await store.createApiToken({
      id: 'tok_v16a',
      name: 'owner-ci',
      owner: 'alpha',
      tokenHash: 'c'.repeat(64),
      tokenHint: 'cccccc',
      scopes: ['sites:read', 'sites:write'],
      expiresAt: null,
    });
    assert.equal(token.owner, 'alpha');
    const tokens = await store.listApiTokens();
    assert.equal(tokens.find((t) => t.id === 'tok_v16a').owner, 'alpha');
    const byHash = await store.getApiTokenByHash('c'.repeat(64));
    assert.equal(byHash.owner, 'alpha');

    // deleteSite cascades domains
    await store.createSiteDomain({ id: 'dom_v16a2', siteId: site.id, hostname: 'cascade.example.test', verificationToken: 'z' });
    await store.deleteSite(site.id);
    assert.equal(await store.getSiteDomainByHostname('cascade.example.test'), null);
  } finally {
    await store.pool.query('DROP TABLE IF EXISTS pages_site_domains, pages_audit_log, pages_reports, pages_deploy_tokens, pages_share_daily_downloads, pages_share_daily_visitors, pages_share_referrer_daily_views, pages_share_path_daily_views, pages_share_daily_views, pages_shares, pages_site_versions, pages_sites, pages_webhook_deliveries, pages_webhooks, pages_api_tokens, pages_owner_quotas CASCADE').catch(() => {});
    await store.close();
  }
});
