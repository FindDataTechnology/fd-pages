import fsp from 'node:fs/promises';
import path from 'node:path';

// Garbage collector for expired/revoked shares, orphaned sites and stale
// temporary uploads. The DB row is always removed before the site directory so
// no public route can point at a half-deleted site.
export function createGcRunner({ store, config, sitesDir, tmpDir, logger = console, audit = async () => {} }) {
  let timer = null;
  let running = false;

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
    if (running) return { skipped: true, sharesDeleted: 0, sitesDeleted: 0, tmpRemoved: 0, deletedSiteIds: [] };
    running = true;
    try {
      const nowMs = new Date(now).getTime();
      const shareCutoff = new Date(nowMs - (config.gcShareRetentionHours ?? 24) * 3600 * 1000);
      const deletedShares = await store.deleteOldShares(shareCutoff);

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

      const tmpRemoved = await cleanupTmp(nowMs);
      const result = {
        skipped: false,
        sharesDeleted: deletedShares.length,
        sitesDeleted: deletedSiteIds.length,
        tmpRemoved,
        deletedSiteIds,
      };
      if (result.sharesDeleted || result.sitesDeleted || result.tmpRemoved) {
        logger.log?.(JSON.stringify({
          level: 'info',
          msg: 'gc',
          sharesDeleted: result.sharesDeleted,
          sitesDeleted: result.sitesDeleted,
          tmpRemoved: result.tmpRemoved,
        }));
      }
      return result;
    } finally {
      running = false;
    }
  }

  function start() {
    if (!config.gcIntervalMs || timer) return;
    timer = setInterval(() => {
      runOnce().catch((err) => {
        logger.error?.(JSON.stringify({ level: 'error', msg: 'gc failed', error: err?.message || String(err) }));
      });
    }, config.gcIntervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { runOnce, start, stop };
}