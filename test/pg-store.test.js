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
    });
    assert.equal(site.id, 'sit_test01');
    assert.equal(site.spa, false);
    assert.equal(site.fileCount, 3);
    assert.equal(Number(site.totalBytes), 1234);
    assert.ok(site.createdAt instanceof Date);
    assert.equal((await store.getSite('sit_test01')).name, 'pg-test');
    assert.equal((await store.listSites()).length, 1);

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
  } finally {
    await store.close();
  }
});