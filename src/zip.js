import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';

export class ZipError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

export function normalizeEntryName(name) {
  if (typeof name !== 'string' || name.includes('\0')) {
    throw new ZipError('bad_entry', 'invalid entry name');
  }
  const slashed = name.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) {
    throw new ZipError('bad_entry', `absolute path not allowed: ${name}`);
  }
  const parts = [];
  for (const seg of slashed.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new ZipError('bad_entry', `path traversal not allowed: ${name}`);
    parts.push(seg);
  }
  return parts.join('/');
}

function shouldSkip(rel) {
  const lower = rel.toLowerCase();
  if (lower.startsWith('__macosx/')) return true;
  return rel.split('/').some((seg) => SKIP_NAMES.has(seg) || seg.startsWith('._'));
}

/**
 * Extract an uploaded zip into a fresh staging directory.
 *
 * Returns { stageDir, tmpBase, fileCount, totalBytes }. `stageDir` is the
 * directory that should become the site root (a single wrapping top-level
 * directory such as `dist/` is unwrapped when it is the only root entry).
 * The caller owns `tmpBase` and must remove it after moving `stageDir` away.
 */
export async function extractZip(zipPath, { workRoot, limits }) {
  await fsp.mkdir(workRoot, { recursive: true });
  const tmpBase = path.join(workRoot, `x-${crypto.randomBytes(6).toString('hex')}`);
  const extractDir = path.join(tmpBase, 'raw');
  await fsp.mkdir(extractDir, { recursive: true });

  let fileCount = 0;
  let totalBytes = 0;

  try {
    const zipfile = await yauzl.openPromise(zipPath, {
      lazyEntries: true,
      decodeStrings: true,
      validateEntrySizes: true,
    });
    try {
      for await (const entry of zipfile.eachEntry()) {
        const rawName = entry.fileName;
        if (rawName.endsWith('/') || rawName.endsWith('\\')) continue;
        const rel = normalizeEntryName(rawName);
        if (!rel || shouldSkip(rel)) continue;

        if (entry.uncompressedSize > limits.maxFileBytes) {
          throw new ZipError('too_large', `file exceeds size limit: ${rel}`);
        }
        if (fileCount + 1 > limits.maxFiles) {
          throw new ZipError('too_many_files', `more than ${limits.maxFiles} files`);
        }
        totalBytes += entry.uncompressedSize;
        if (totalBytes > limits.maxSiteBytes) {
          throw new ZipError('too_large', 'uncompressed site exceeds size limit');
        }

        const outPath = path.join(extractDir, ...rel.split('/'));
        if (!outPath.startsWith(extractDir + path.sep)) {
          throw new ZipError('bad_entry', `path escapes site directory: ${rawName}`);
        }
        await fsp.mkdir(path.dirname(outPath), { recursive: true });
        const stream = await zipfile.openReadStreamPromise(entry);
        await pipeline(stream, fs.createWriteStream(outPath, { mode: 0o644 }));
        fileCount += 1;
      }
    } finally {
      try { zipfile.close(); } catch { /* already closed at end */ }
    }

    if (fileCount === 0) throw new ZipError('empty_site', 'zip contains no files');

    const rootEntries = await fsp.readdir(extractDir, { withFileTypes: true });
    if (rootEntries.length === 1 && rootEntries[0].isDirectory()) {
      const unwrapped = path.join(tmpBase, 'site');
      await fsp.rename(path.join(extractDir, rootEntries[0].name), unwrapped);
      await fsp.rm(extractDir, { recursive: true, force: true });
      return { stageDir: unwrapped, tmpBase, fileCount, totalBytes };
    }
    return { stageDir: extractDir, tmpBase, fileCount, totalBytes };
  } catch (err) {
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
    if (err instanceof ZipError) throw err;
    const message = err?.message || 'invalid zip archive';
    // yauzl rejects path traversal / absolute names before we see the entry.
    if (/invalid relative path|absolute path|backslash/i.test(message)) {
      throw new ZipError('bad_entry', message);
    }
    throw new ZipError('invalid_zip', message);
  }
}
