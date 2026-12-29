import assert from 'node:assert/strict';
import test from 'node:test';

import { PgStore } from '../src/pg-store.js';

const url = process.env.TEST_DATABASE_URL;

test('PgStore CRUD against a real PostgreSQL database', { skip: !url }, async () => {
  const store = new PgStore(url);
  await store.init();
  await store.pool.query('DROP TABLE IF EXISTS pages_audit_log, pages_reports, pages_shares, pages_sites CASCADE');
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
    });
    assert.equal(site.id, 'sit_test01');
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
  } finally {
    await store.close();
  }
});