import fsp from 'node:fs/promises';
import path from 'node:path';

// Garbage collector for expired/revoked shares, orphaned sites and stale
// temporary uploads. The DB row is always removed before the site directory so
// no public route can point at a half-deleted site.
export function createGcRunner({ store, config, sitesDir, tmpDir, logger = console, audit = async () => {} }) {
  let timer = null;
  let firstRunTimer = null;
  let running = false;
  let lastRun = null;

  async function cleanupTmp(nowMs) {
    const retentionMs = (config.gcTmpRetentionHours ?? 24) * 3600 * 1000;
    const cutoff = nowMs - retentionMs;
    let entries;
    try {
      entries = await fsp.readdir(tmpDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return 0;
      throw err;
    }
    let removed = 0;
    for (const entry of entries) {
      const target = path.join(tmpDir, entry.name);
      try {
        const stat = await fsp.stat(target);
        if (stat.mtimeMs >= cutoff) continue;
        await fsp.rm(target, { recursive: true, force: true });
        removed += 1;
      } catch {
        // A concurrent upload may have already renamed or removed the entry.
      }
    }
    return removed;
  }

  async function runOnce(now = new Date()) {
    if (running) return { skipped: true, sharesDeleted: 0, sitesDeleted: 0, expiredSitesDeleted: 0, analyticsRowsDeleted: 0, webhookDeliveriesDeleted: 0, tmpRemoved: 0, deletedSiteIds: [], expiredSiteIds: [] };
    running = true;
    try {
      const nowMs = new Date(now).getTime();
      const shareCutoff = new Date(nowMs - (config.gcShareRetentionHours ?? 24) * 3600 * 1000);
      const deletedShares = await store.deleteOldShares(shareCutoff);

      // Sites with an explicit expiry are hidden immediately by the public
      // routes; rows/files are removed after the retention grace.
      const expiredCutoff = new Date(nowMs - (config.gcExpiredSiteRetentionHours ?? 24) * 3600 * 1000);
      const expiredSites = await store.listExpiredSites(expiredCutoff);
      const expiredSiteIds = [];
      for (const site of expiredSites) {
        const row = await store.deleteSite(site.id);
        if (!row) continue;
        await fsp.rm(path.join(sitesDir, site.id), { recursive: true, force: true }).catch(() => {});
        await audit('gc.site.expire', 'site', site.id, {
          name: site.name,
          expiresAt: site.expiresAt ? new Date(site.expiresAt).toISOString() : null,
        });
        expiredSiteIds.push(site.id);
      }

      const siteCutoff = new Date(nowMs - (config.gcOrphanSiteRetentionHours ?? 24) * 3600 * 1000);
      const orphans = await store.listOrphanSites(siteCutoff);
      const deletedSiteIds = [];
      for (const site of orphans) {
        const row = await store.deleteSite(site.id);
        if (!row) continue;
        await fsp.rm(path.join(sitesDir, site.id), { recursive: true, force: true }).catch(() => {});
        await audit('gc.site.delete', 'site', site.id, { name: site.name });
        deletedSiteIds.push(site.id);
      }

      const analyticsRetentionDays = config.analyticsRetentionDays ?? 90;
      const analyticsCutoff = new Date(nowMs - analyticsRetentionDays * 86400000).toISOString().slice(0, 10);
      const analyticsDeleted = typeof store.deleteAnalyticsBefore === 'function'
        ? await store.deleteAnalyticsBefore(analyticsCutoff)
        : { paths: 0, referrers: 0, visitors: 0, downloads: 0 };
      const analyticsRowsDeleted = Number(analyticsDeleted.paths || 0)
        + Number(analyticsDeleted.referrers || 0)
        + Number(analyticsDeleted.visitors || 0)
        + Number(analyticsDeleted.downloads || 0);
      if (analyticsRowsDeleted > 0) {
        await audit('gc.analytics', 'system', 'pages_share_analytics', {
          cutoff: analyticsCutoff,
          ...analyticsDeleted,
        });
      }

      const webhookRetentionDays = config.webhookDeliveryRetentionDays ?? 30;
      const webhookCutoff = new Date(nowMs - webhookRetentionDays * 86400000);
      const webhookDeliveriesDeleted = typeof store.deleteWebhookDeliveriesBefore === 'function'
        ? await store.deleteWebhookDeliveriesBefore(webhookCutoff)
        : 0;
      if (webhookDeliveriesDeleted > 0) {
        await audit('gc.webhooks', 'system', 'pages_webhook_deliveries', {
          cutoff: webhookCutoff.toISOString(),
          deleted: webhookDeliveriesDeleted,
        });
      }

      const tmpRemoved = await cleanupTmp(nowMs);
      const result = {
        skipped: false,
        sharesDeleted: deletedShares.length,
        sitesDeleted: expiredSiteIds.length + deletedSiteIds.length,
        expiredSitesDeleted: expiredSiteIds.length,
        analyticsRowsDeleted,
        webhookDeliveriesDeleted,
        tmpRemoved,
        deletedSiteIds: [...expiredSiteIds, ...deletedSiteIds],
        expiredSiteIds,
      };
      lastRun = { at: new Date(), ...result };
      if (result.sharesDeleted || result.sitesDeleted || result.analyticsRowsDeleted || result.webhookDeliveriesDeleted || result.tmpRemoved) {
        logger.log?.(JSON.stringify({
          level: 'info',
          msg: 'gc',
          sharesDeleted: result.sharesDeleted,
          sitesDeleted: result.sitesDeleted,
          expiredSitesDeleted: result.expiredSitesDeleted,
          analyticsRowsDeleted: result.analyticsRowsDeleted,
          webhookDeliveriesDeleted: result.webhookDeliveriesDeleted,
          tmpRemoved: result.tmpRemoved,
        }));
      }
      return result;
    } finally {
      running = false;
    }
  }

  function runInBackground() {
    runOnce().catch((err) => {
      logger.error?.(JSON.stringify({ level: 'error', msg: 'gc failed', error: err?.message || String(err) }));
    });
  }

  function start() {
    if (!config.gcIntervalMs || timer) return;
    firstRunTimer = setTimeout(runInBackground, 3000);
    firstRunTimer.unref?.();
    timer = setInterval(runInBackground, config.gcIntervalMs);
    timer.unref?.();
  }

  function stop() {
    if (firstRunTimer) clearTimeout(firstRunTimer);
    if (timer) clearInterval(timer);
    firstRunTimer = null;
    timer = null;
  }

  function getStatus() {
    return lastRun ? { ...lastRun } : null;
  }

  return { runOnce, start, stop, getStatus };
}