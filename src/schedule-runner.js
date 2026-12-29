import fsp from 'node:fs/promises';

// Applies site version activations that were scheduled ahead of time. The
// worker is intentionally safe to run against multiple replicas: activation
// uses a conditional update on (scheduled_version, scheduled_activate_at), so
// only one caller can claim and clear a pending schedule.
export function createScheduleRunner({
  store,
  config,
  logger = console,
  audit = async () => {},
  emitEvent = async () => {},
  getVersionDir,
}) {
  let timer = null;
  let firstRunTimer = null;
  let running = false;
  let lastRun = null;

  async function clearSchedule(siteId) {
    try {
      await store.updateSite(siteId, { scheduledVersion: null, scheduledActivateAt: null });
    } catch {
      // Best-effort; a later tick will retry the failed schedule if the row
      // still exists (and will clear it again when the version is missing).
    }
  }

  async function runOnce(now = new Date()) {
    if (running) {
      return { skipped: true, applied: 0, failed: 0, appliedSiteIds: [], failedSiteIds: [] };
    }
    running = true;
    try {
      const due = await store.listDueScheduledActivations(now, 50);
      const appliedSiteIds = [];
      const failedSiteIds = [];
      for (const item of due) {
        const version = Number(item.scheduledVersion);
        const scheduledFor = item.scheduledActivateAt;
        const scheduledIso = scheduledFor ? new Date(scheduledFor).toISOString() : null;
        const versionRow = await store.getSiteVersion(item.id, version);
        if (!versionRow) {
          await clearSchedule(item.id);
          await audit('site.version.schedule_failed', 'site', item.id, {
            version,
            scheduledFor: scheduledIso,
            error: 'version_not_found',
          });
          failedSiteIds.push(item.id);
          continue;
        }
        try {
          const st = await fsp.stat(getVersionDir(item.id, version));
          if (!st.isDirectory()) throw new Error('not a directory');
        } catch {
          await clearSchedule(item.id);
          await audit('site.version.schedule_failed', 'site', item.id, {
            version,
            scheduledFor: scheduledIso,
            error: 'version_files_missing',
          });
          failedSiteIds.push(item.id);
          continue;
        }
        const updated = await store.applyScheduledActivation(item.id, {
          version,
          activateAt: scheduledFor,
          sha256: versionRow.sha256,
          fileCount: versionRow.fileCount,
          totalBytes: versionRow.totalBytes,
          spa: versionRow.spa === null || versionRow.spa === undefined ? null : Boolean(versionRow.spa),
        });
        if (!updated) continue; // cancelled or replaced before this worker claimed it
        try {
          await store.updateSite(item.id, {
            scanStatus: versionRow.scanStatus || 'clean',
            scanFindings: versionRow.scanFindings || [],
            scannedAt: versionRow.scannedAt || null,
          });
        } catch { /* scan metadata is best-effort; activation already succeeded */ }
        const effectiveSpa = versionRow.spa === null || versionRow.spa === undefined
          ? Boolean(updated.spa)
          : Boolean(versionRow.spa);
        await audit('site.version.schedule_activate', 'site', item.id, {
          version,
          scheduledFor: scheduledIso,
          auto: true,
        });
        try {
          await emitEvent('site.version.activated', {
            siteId: item.id,
            siteName: updated.name,
            version,
            sha256: versionRow.sha256,
            fileCount: versionRow.fileCount,
            totalBytes: versionRow.totalBytes,
            spa: effectiveSpa,
            scheduled: true,
            scheduledFor: scheduledIso,
          });
        } catch (err) {
          logger.error?.(JSON.stringify({
            level: 'error',
            msg: 'scheduled activation webhook emit failed',
            siteId: item.id,
            error: err?.message || String(err),
          }));
        }
        appliedSiteIds.push(item.id);
      }
      const result = {
        skipped: false,
        applied: appliedSiteIds.length,
        failed: failedSiteIds.length,
        appliedSiteIds,
        failedSiteIds,
      };
      lastRun = { at: new Date(), ...result };
      if (result.applied || result.failed) {
        logger.log?.(JSON.stringify({ level: 'info', msg: 'scheduled version activation', ...result }));
      }
      return result;
    } finally {
      running = false;
    }
  }

  function runInBackground() {
    runOnce().catch((err) => {
      logger.error?.(JSON.stringify({ level: 'error', msg: 'scheduled activation tick failed', error: err?.message || String(err) }));
    });
  }

  function start() {
    if (!config.scheduleIntervalMs || timer) return;
    firstRunTimer = setTimeout(runInBackground, 1000);
    firstRunTimer.unref?.();
    timer = setInterval(runInBackground, config.scheduleIntervalMs);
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