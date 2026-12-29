import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

async function walkVersionFiles(rootDir) {
  const files = [];
  async function walk(relDir) {
    const absDir = relDir ? path.join(rootDir, ...relDir.split('/')) : rootDir;
    const entries = await fsp.readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(rel);
      } else if (entry.isFile()) {
        const abs = path.join(rootDir, ...rel.split('/'));
        const stat = await fsp.stat(abs);
        files.push({ path: rel, abs, bytes: stat.size });
      }
    }
  }
  await walk('');
  return files;
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function inventoryDir(rootDir) {
  const files = await walkVersionFiles(rootDir);
  const map = new Map();
  for (const file of files) {
    map.set(file.path, {
      bytes: file.bytes,
      sha256: await hashFile(file.abs),
    });
  }
  return map;
}

/**
 * Compare two extracted site version directories by relative file path and
 * content hash. Lists are capped at maxFiles per bucket; summary counts are
 * always complete.
 */
export async function diffVersionDirs(fromDir, toDir, { maxFiles = 500 } = {}) {
  const [fromFiles, toFiles] = await Promise.all([inventoryDir(fromDir), inventoryDir(toDir)]);
  const added = [];
  const removed = [];
  const changed = [];
  let unchanged = 0;
  let totalFromBytes = 0;
  let totalToBytes = 0;

  for (const [rel, meta] of fromFiles.entries()) totalFromBytes += meta.bytes;
  for (const [rel, meta] of toFiles.entries()) totalToBytes += meta.bytes;

  for (const rel of [...toFiles.keys()].sort()) {
    if (!fromFiles.has(rel)) {
      const next = toFiles.get(rel);
      added.push({ path: rel, bytes: next.bytes, sha256: next.sha256 });
    }
  }
  for (const rel of [...fromFiles.keys()].sort()) {
    if (!toFiles.has(rel)) {
      const prev = fromFiles.get(rel);
      removed.push({ path: rel, bytes: prev.bytes, sha256: prev.sha256 });
    }
  }
  for (const rel of [...fromFiles.keys()].sort()) {
    if (!toFiles.has(rel)) continue;
    const prev = fromFiles.get(rel);
    const next = toFiles.get(rel);
    if (prev.sha256 === next.sha256 && prev.bytes === next.bytes) {
      unchanged += 1;
      continue;
    }
    changed.push({
      path: rel,
      fromBytes: prev.bytes,
      toBytes: next.bytes,
      fromSha256: prev.sha256,
      toSha256: next.sha256,
    });
  }

  const limitBucket = (rows) => rows.slice(0, maxFiles);
  return {
    summary: {
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged,
      totalDeltaBytes: totalToBytes - totalFromBytes,
      fromTotalBytes: totalFromBytes,
      toTotalBytes: totalToBytes,
    },
    added: limitBucket(added),
    removed: limitBucket(removed),
    changed: limitBucket(changed),
    truncated: added.length > maxFiles || removed.length > maxFiles || changed.length > maxFiles,
  };
}