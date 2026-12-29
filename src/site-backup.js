// Full-site backup package format for fd-pages.
//
// A backup package is a ZIP archive containing:
//   manifest.json
//   versions/v<version>/<file path>    (all retained versions)
//
// manifest.json carries the site configuration, the version list, the current
// version, per-file sha256/size, total bytes and a deterministic package-level
// digest over every payload entry (`versions/v<N>/<path>` sorted by path):
//   sha256( "<file sha256>  <archive path>\n" ... )
//
// Restore verifies the archive completely (paths, sizes, per-version manifest
// digests, package digest) before the caller scans and persists anything.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';

import { buildSiteManifest } from './site-manifest.js';
import { normalizeEntryName, ZipError } from './zip.js';
import { buildStoredZipEntries } from './zip-export.js';
import { normalizeHeaders, normalizeRedirects, SiteRuleError } from './site-rules.js';
import { normalizeTags, SiteTagError } from './site-tags.js';

export const BACKUP_KIND = 'fd-pages-site-backup';
export const BACKUP_MANIFEST_VERSION = 1;
export const BACKUP_MANIFEST_NAME = 'manifest.json';

const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_NAME_LENGTH = 120;
const MAX_META_FIELD_LENGTH = 120;
const MAX_VERSION_NOTE_LENGTH = 200;
const MAX_VERSION_NUMBER = 1000000;
const MAX_SEQUENCE_LIMIT = 100;
const DEFAULT_LIMITS = {
  maxManifestBytes: 4 * 1024 * 1024,
  maxFiles: 20000,
  maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxVersions: MAX_SEQUENCE_LIMIT,
};

export class BackupError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
    this.status = status;
  }
}

function invalid(message) {
  return new BackupError('invalid_backup', message, 400);
}

function integrityFailed(message) {
  return new BackupError('backup_integrity_failed', message, 422);
}

function sortKeyCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function computeVersionDigest(files) {
  const sorted = files.slice().sort((a, b) => sortKeyCompare(a.path, b.path));
  const hash = crypto.createHash('sha256');
  for (const file of sorted) hash.update(`${file.sha256}  ${file.path}\n`);
  return hash.digest('hex');
}

export function computePackageDigest(files) {
  // files: [{ archivePath, sha256 }]
  const sorted = files.slice().sort((a, b) => sortKeyCompare(a.archivePath, b.archivePath));
  const hash = crypto.createHash('sha256');
  for (const file of sorted) hash.update(`${file.sha256}  ${file.archivePath}\n`);
  return hash.digest('hex');
}

function toIso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Build the manifest.json payload for a full site backup.
 * `versions` items: { version, note, spa, sha256, createdAt, manifest, legacy }
 * where `manifest` is the output of buildSiteManifest(versionDir).
 */
export function buildBackupManifest({ site, versions, currentVersion, instance }) {
  const sortedVersions = versions.slice().sort((a, b) => Number(a.version) - Number(b.version));
  const manifestVersions = sortedVersions.map((v) => ({
    version: Number(v.version),
    createdAt: toIso(v.createdAt),
    note: String(v.note || ''),
    spa: v.spa === null || v.spa === undefined ? null : Boolean(v.spa),
    sha256: v.sha256 || null,
    digest: v.manifest.digest,
    fileCount: v.manifest.fileCount,
    totalBytes: v.manifest.totalBytes,
    isCurrent: Number(v.version) === Number(currentVersion),
    files: v.manifest.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
  }));

  const allDigestEntries = [];
  let fileCount = 0;
  let totalBytes = 0;
  for (const version of manifestVersions) {
    for (const file of version.files) {
      allDigestEntries.push({ archivePath: `versions/v${version.version}/${file.path}`, sha256: file.sha256 });
      fileCount += 1;
      totalBytes += file.size;
    }
  }
  const legacy = sortedVersions.length === 1 && sortedVersions[0].legacy === true;

  return {
    kind: BACKUP_KIND,
    manifestVersion: BACKUP_MANIFEST_VERSION,
    exportedAt: new Date().toISOString(),
    source: {
      siteId: site.id,
      instance: instance ? String(instance) : '',
      legacy: Boolean(legacy),
    },
    site: {
      id: site.id,
      name: site.name,
      spa: Boolean(site.spa),
      owner: site.owner || '',
      projectId: site.projectId || '',
      taskId: site.taskId || '',
      source: site.source || '',
      tags: Array.isArray(site.tags) ? site.tags.slice() : [],
      allowIndex: Boolean(site.allowIndex),
      maxVersions: site.maxVersions === null || site.maxVersions === undefined ? null : Number(site.maxVersions),
      expiresAt: toIso(site.expiresAt),
      createdAt: toIso(site.createdAt),
      redirects: (site.redirects || []).map((r) => ({ from: r.from, to: r.to, status: Number(r.status || 302) })),
      headers: (site.headers || []).map((r) => ({ source: r.source, headers: { ...(r.headers || {}) } })),
      sha256: site.sha256 || null,
      fileCount: Number(site.fileCount || 0),
      totalBytes: Number(site.totalBytes || 0),
    },
    currentVersion: Number(currentVersion),
    versions: manifestVersions,
    fileCount,
    totalBytes,
    digest: computePackageDigest(allDigestEntries),
  };
}

/** Write manifest.json + all retained version files into a stored ZIP archive. */
export async function writeBackupZip({ manifest, versionDirs, zipPath }) {
  const dirs = versionDirs instanceof Map
    ? versionDirs
    : new Map(versionDirs.map((v) => [Number(v.version), v.dir]));
  const entries = [{ name: BACKUP_MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') }];
  for (const version of manifest.versions) {
    const dir = dirs.get(version.version);
    if (!dir) throw new Error(`missing directory for version ${version.version}`);
    for (const file of version.files) {
      entries.push({
        name: `versions/v${version.version}/${file.path}`,
        fullPath: path.join(dir, ...file.path.split('/')),
      });
    }
  }
  return buildStoredZipEntries(entries, zipPath);
}

/**
 * Pick a unique site name for restore with rename=1:
 * `<name> (restored)`, `<name> (restored 2)`, ... keeping <= 120 chars.
 */
export function nextRestoredName(baseName, existingNames) {
  const names = existingNames instanceof Set ? existingNames : new Set(existingNames || []);
  const base = String(baseName || '').trim().slice(0, MAX_NAME_LENGTH) || 'restored';
  for (let i = 1; i <= 10000; i += 1) {
    const suffix = i === 1 ? ' (restored)' : ` (restored ${i})`;
    const prefix = base.slice(0, Math.max(1, MAX_NAME_LENGTH - suffix.length));
    const candidate = `${prefix}${suffix}`;
    if (!names.has(candidate)) return candidate;
  }
  return `${base.slice(0, 90)} (restored ${Date.now().toString(36)})`;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value, field, { min = 0, max = MAX_META_FIELD_LENGTH } = {}) {
  if (typeof value !== 'string') throw invalid(`${field} must be a string`);
  const text = value.trim();
  if (text.length < min || text.length > max) {
    throw invalid(`${field} must be ${min}-${max} characters`);
  }
  return text;
}

function requireOptionalString(value, field, max = MAX_META_FIELD_LENGTH) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid(`${field} must be a string`);
  const text = value.trim();
  if (text.length > max) throw invalid(`${field} must be at most ${max} characters`);
  return text;
}

function requireHex64(value, field) {
  if (typeof value !== 'string' || !HEX64_RE.test(value)) {
    throw invalid(`${field} must be a 64-character lowercase hex sha256`);
  }
  return value;
}

function requireNonNegativeInt(value, field) {
  if (!Number.isInteger(value) || value < 0) throw invalid(`${field} must be a non-negative integer`);
  return value;
}

function validateManifestFilePath(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 1024) throw invalid('invalid file path in manifest');
  let normalized;
  try {
    normalized = normalizeEntryName(raw);
  } catch {
    throw invalid('invalid file path in manifest');
  }
  if (!normalized || normalized !== raw) throw invalid('invalid file path in manifest');
  return normalized;
}

/**
 * Validate manifest.json structure and internal consistency. Returns a
 * normalized copy with sorted versions and normalized site rules/tags.
 */
export function validateBackupManifest(manifest, limits = {}) {
  const lim = { ...DEFAULT_LIMITS, ...limits };
  if (!isPlainObject(manifest)) throw invalid('manifest.json must be a JSON object');
  if (manifest.kind !== BACKUP_KIND) throw invalid('manifest.kind must be fd-pages-site-backup');
  if (manifest.manifestVersion !== BACKUP_MANIFEST_VERSION) {
    throw invalid(`unsupported backup manifestVersion: ${manifest.manifestVersion}`);
  }

  const source = isPlainObject(manifest.source) ? manifest.source : {};
  const siteRaw = manifest.site;
  if (!isPlainObject(siteRaw)) throw invalid('manifest.site must be an object');

  let tags;
  try {
    tags = normalizeTags(siteRaw.tags === undefined ? [] : siteRaw.tags);
  } catch (err) {
    if (err instanceof SiteTagError) throw invalid(err.message);
    throw err;
  }
  let redirects;
  try {
    redirects = normalizeRedirects(siteRaw.redirects === undefined ? [] : siteRaw.redirects);
  } catch (err) {
    if (err instanceof SiteRuleError) throw invalid(err.message);
    throw err;
  }
  let headers;
  try {
    headers = normalizeHeaders(siteRaw.headers === undefined ? [] : siteRaw.headers);
  } catch (err) {
    if (err instanceof SiteRuleError) throw invalid(err.message);
    throw err;
  }

  let maxVersions = null;
  if (siteRaw.maxVersions !== null && siteRaw.maxVersions !== undefined) {
    if (!Number.isInteger(siteRaw.maxVersions) || siteRaw.maxVersions < 1 || siteRaw.maxVersions > MAX_SEQUENCE_LIMIT) {
      throw invalid(`manifest.site.maxVersions must be an integer between 1 and ${MAX_SEQUENCE_LIMIT}, or null`);
    }
    maxVersions = siteRaw.maxVersions;
  }
  let expiresAt = null;
  if (siteRaw.expiresAt !== null && siteRaw.expiresAt !== undefined && siteRaw.expiresAt !== '') {
    if (typeof siteRaw.expiresAt !== 'string' || Number.isNaN(Date.parse(siteRaw.expiresAt))) {
      throw invalid('manifest.site.expiresAt must be an ISO date string or null');
    }
    expiresAt = new Date(siteRaw.expiresAt).toISOString();
  }
  let siteSha256 = null;
  if (siteRaw.sha256 !== null && siteRaw.sha256 !== undefined) {
    siteSha256 = requireHex64(siteRaw.sha256, 'manifest.site.sha256');
  }

  const site = {
    id: requireOptionalString(siteRaw.id, 'manifest.site.id'),
    name: requireString(siteRaw.name, 'manifest.site.name', { min: 1, max: MAX_NAME_LENGTH }),
    spa: Boolean(siteRaw.spa),
    owner: requireOptionalString(siteRaw.owner, 'manifest.site.owner'),
    projectId: requireOptionalString(siteRaw.projectId, 'manifest.site.projectId'),
    taskId: requireOptionalString(siteRaw.taskId, 'manifest.site.taskId'),
    source: requireOptionalString(siteRaw.source, 'manifest.site.source'),
    tags,
    allowIndex: Boolean(siteRaw.allowIndex),
    maxVersions,
    expiresAt,
    createdAt: siteRaw.createdAt ? toIso(siteRaw.createdAt) : null,
    redirects,
    headers,
    sha256: siteSha256,
    fileCount: Number.isInteger(siteRaw.fileCount) ? siteRaw.fileCount : 0,
    totalBytes: Number.isInteger(siteRaw.totalBytes) ? siteRaw.totalBytes : 0,
  };

  if (!Number.isInteger(manifest.currentVersion) || manifest.currentVersion < 1) {
    throw invalid('manifest.currentVersion must be a positive integer');
  }
  if (!Array.isArray(manifest.versions) || manifest.versions.length === 0) {
    throw invalid('manifest.versions must be a non-empty array');
  }
  if (manifest.versions.length > lim.maxVersions) {
    throw invalid(`manifest.versions can contain at most ${lim.maxVersions} versions`);
  }

  const seenVersions = new Set();
  const versions = manifest.versions.map((raw, index) => {
    if (!isPlainObject(raw)) throw invalid(`manifest.versions[${index}] must be an object`);
    const version = raw.version;
    if (!Number.isInteger(version) || version < 1 || version > MAX_VERSION_NUMBER) {
      throw invalid(`manifest.versions[${index}].version must be a positive integer`);
    }
    if (seenVersions.has(version)) throw invalid(`duplicate version in manifest: v${version}`);
    seenVersions.add(version);
    if (raw.note !== undefined && raw.note !== null && typeof raw.note !== 'string') {
      throw invalid(`manifest.versions[${index}].note must be a string`);
    }
    const note = String(raw.note || '');
    if (note.length > MAX_VERSION_NOTE_LENGTH) {
      throw invalid(`manifest.versions[${index}].note must be at most ${MAX_VERSION_NOTE_LENGTH} characters`);
    }
    if (raw.spa !== undefined && raw.spa !== null && typeof raw.spa !== 'boolean') {
      throw invalid(`manifest.versions[${index}].spa must be a boolean or null`);
    }
    if (!Array.isArray(raw.files) || raw.files.length === 0) {
      throw invalid(`manifest.versions[${index}].files must be a non-empty array`);
    }
    const seenPaths = new Set();
    const files = raw.files.map((file, fileIndex) => {
      if (!isPlainObject(file)) throw invalid(`manifest.versions[${index}].files[${fileIndex}] must be an object`);
      const filePath = validateManifestFilePath(file.path);
      if (seenPaths.has(filePath)) throw invalid(`duplicate file path in manifest version v${version}: ${filePath}`);
      seenPaths.add(filePath);
      const size = requireNonNegativeInt(file.size, `manifest.versions[${index}].files[${fileIndex}].size`);
      const sha256 = requireHex64(file.sha256, `manifest.versions[${index}].files[${fileIndex}].sha256`);
      return { path: filePath, size, sha256 };
    }).sort((a, b) => sortKeyCompare(a.path, b.path));
    const fileCount = requireNonNegativeInt(raw.fileCount, `manifest.versions[${index}].fileCount`);
    if (fileCount !== files.length) throw invalid(`manifest.versions[${index}].fileCount does not match files length`);
    const totalBytes = requireNonNegativeInt(raw.totalBytes, `manifest.versions[${index}].totalBytes`);
    const sumBytes = files.reduce((sum, f) => sum + f.size, 0);
    if (totalBytes !== sumBytes) throw invalid(`manifest.versions[${index}].totalBytes does not match file sizes`);
    const digest = requireHex64(raw.digest, `manifest.versions[${index}].digest`);
    if (digest !== computeVersionDigest(files)) {
      throw integrityFailed(`manifest digest mismatch for version v${version}`);
    }
    return {
      version,
      createdAt: raw.createdAt ? toIso(raw.createdAt) : null,
      note,
      spa: raw.spa === undefined || raw.spa === null ? null : raw.spa,
      sha256: requireHex64(raw.sha256, `manifest.versions[${index}].sha256`),
      digest,
      fileCount,
      totalBytes,
      isCurrent: version === manifest.currentVersion,
      files,
    };
  }).sort((a, b) => a.version - b.version);

  if (!seenVersions.has(manifest.currentVersion)) {
    throw invalid('manifest.currentVersion is not present in manifest.versions');
  }
  if (site.sha256) {
    const currentEntry = versions.find((v) => v.version === manifest.currentVersion);
    if (currentEntry && currentEntry.sha256 !== site.sha256) {
      throw integrityFailed('manifest.site.sha256 does not match current version sha256');
    }
  }

  const totalFiles = versions.reduce((sum, v) => sum + v.fileCount, 0);
  const totalBytes = versions.reduce((sum, v) => sum + v.totalBytes, 0);
  if (manifest.fileCount !== totalFiles) throw invalid('manifest.fileCount does not match versions');
  if (manifest.totalBytes !== totalBytes) throw invalid('manifest.totalBytes does not match versions');
  const digest = requireHex64(manifest.digest, 'manifest.digest');
  const expectedDigest = computePackageDigest(versions.flatMap((v) => v.files.map((f) => ({
    archivePath: `versions/v${v.version}/${f.path}`,
    sha256: f.sha256,
  }))));
  if (digest !== expectedDigest) throw integrityFailed('manifest package digest mismatch');

  return {
    kind: BACKUP_KIND,
    manifestVersion: BACKUP_MANIFEST_VERSION,
    exportedAt: manifest.exportedAt ? toIso(manifest.exportedAt) : null,
    source: {
      siteId: requireOptionalString(source.siteId, 'manifest.source.siteId', 128),
      instance: requireOptionalString(source.instance, 'manifest.source.instance', 300),
      legacy: Boolean(source.legacy),
    },
    site,
    currentVersion: manifest.currentVersion,
    versions,
    fileCount: totalFiles,
    totalBytes,
    digest,
  };
}

function readEntryBuffer(zipfile, entry, maxBytes) {
  return (async () => {
    const stream = await zipfile.openReadStreamPromise(entry);
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > maxBytes) throw new BackupError('too_large', 'backup manifest exceeds size limit', 413);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  })();
}

function mapZipReadError(err) {
  if (err instanceof BackupError) return err;
  const message = err?.message || '';
  if (/invalid relative path|absolute path|backslash|path traversal/i.test(message)) {
    return invalid('backup archive contains an unsafe entry path');
  }
  if (/invalid zip|central directory|signature|unexpected end|invalid uncompressed size/i.test(message)) {
    return new BackupError('invalid_zip', 'backup archive is not a valid zip file', 400);
  }
  return new BackupError('invalid_zip', 'failed to read backup archive', 400);
}

/**
 * Extract a backup ZIP into `workRoot/extracted` and verify every checksum
 * declared in manifest.json against the actual files.
 *
 * Returns { manifest, versions: [{ ...version, dir, actual }], extractRoot, workRoot }.
 * Throws BackupError with code invalid_backup / invalid_zip / too_large /
 * too_many_files / backup_integrity_failed.
 */
export async function readAndVerifyBackupZip(zipPath, { workRoot, limits = {} } = {}) {
  if (!workRoot) throw new Error('workRoot is required');
  const lim = { ...DEFAULT_LIMITS, ...limits };
  const extractRoot = path.join(workRoot, 'extracted');
  await fsp.mkdir(extractRoot, { recursive: true });

  let zipfile;
  try {
    zipfile = await yauzl.openPromise(zipPath, {
      lazyEntries: true,
      decodeStrings: true,
      validateEntrySizes: true,
    });
  } catch {
    throw new BackupError('invalid_zip', 'backup archive is not a valid zip file', 400);
  }

  let manifestBuf = null;
  let fileCount = 0;
  let totalBytes = 0;
  const seen = new Set();
  try {
    try {
      for await (const entry of zipfile.eachEntry()) {
        const rawName = entry.fileName;
        if (rawName.endsWith('/') || rawName.endsWith('\\')) continue;
        let rel;
        try {
          rel = normalizeEntryName(rawName);
        } catch (err) {
          if (err instanceof ZipError) throw invalid('backup archive contains an unsafe entry path');
          throw err;
        }
        if (!rel || seen.has(rel)) throw invalid('backup archive contains duplicate or invalid entries');

        if (rel === BACKUP_MANIFEST_NAME) {
          if (entry.uncompressedSize > lim.maxManifestBytes) {
            throw new BackupError('too_large', 'backup manifest exceeds size limit', 413);
          }
          manifestBuf = await readEntryBuffer(zipfile, entry, lim.maxManifestBytes);
          seen.add(rel);
          continue;
        }

        const match = /^versions\/v([1-9]\d*)\/(.+)$/.exec(rel);
        if (!match) throw invalid('backup archive contains an unexpected entry');
        const versionNum = Number(match[1]);
        if (!Number.isSafeInteger(versionNum) || versionNum > MAX_VERSION_NUMBER) {
          throw invalid('backup archive contains an invalid version directory');
        }
        const inner = match[2];
        if (inner.includes('\\') || inner.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
          throw invalid('backup archive contains an unsafe entry path');
        }
        if (entry.uncompressedSize > lim.maxFileBytes) {
          throw new BackupError('too_large', 'backup file exceeds size limit', 413);
        }
        fileCount += 1;
        if (fileCount > lim.maxFiles) {
          throw new BackupError('too_many_files', `backup contains more than ${lim.maxFiles} files`, 400);
        }
        totalBytes += entry.uncompressedSize;
        if (totalBytes > lim.maxTotalBytes) {
          throw new BackupError('too_large', 'backup content exceeds size limit', 413);
        }
        const versionRoot = path.join(extractRoot, 'versions', `v${versionNum}`);
        const outPath = path.join(versionRoot, ...inner.split('/'));
        if (!outPath.startsWith(versionRoot + path.sep)) {
          throw invalid('backup archive contains an unsafe entry path');
        }
        await fsp.mkdir(path.dirname(outPath), { recursive: true });
        seen.add(rel);
        const stream = await zipfile.openReadStreamPromise(entry);
        let written = 0;
        await pipeline(
          stream,
          async function* guard(source) {
            for await (const chunk of source) {
              written += chunk.length;
              if (written > lim.maxFileBytes) {
                throw new BackupError('too_large', 'backup file exceeds size limit', 413);
              }
              yield chunk;
            }
          },
          fs.createWriteStream(outPath, { flags: 'wx', mode: 0o644 }),
        );
      }
    } catch (err) {
      throw mapZipReadError(err);
    }
  } finally {
    try { zipfile.close(); } catch { /* already closed at end */ }
  }

  if (!manifestBuf) throw invalid('manifest.json is missing from backup archive');
  let rawManifest;
  try {
    rawManifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch {
    throw invalid('manifest.json is not valid JSON');
  }
  const manifest = validateBackupManifest(rawManifest, lim);

  const versionsOut = [];
  for (const version of manifest.versions) {
    const dir = path.join(extractRoot, 'versions', `v${version.version}`);
    const actual = await buildSiteManifest(dir).catch(() => null);
    if (!actual) throw integrityFailed(`files for version v${version.version} are missing from the backup`);
    if (actual.digest !== version.digest
      || actual.fileCount !== version.fileCount
      || actual.totalBytes !== version.totalBytes) {
      throw integrityFailed(`version v${version.version} content does not match manifest`);
    }
    const actualByPath = new Map(actual.files.map((f) => [f.path, f]));
    for (const file of version.files) {
      const found = actualByPath.get(file.path);
      if (!found || found.size !== file.size || found.sha256 !== file.sha256) {
        throw integrityFailed(`version v${version.version} content does not match manifest`);
      }
      actualByPath.delete(file.path);
    }
    if (actualByPath.size > 0) throw integrityFailed(`version v${version.version} has undeclared files`);
    versionsOut.push({ ...version, dir, actual });
  }

  const declared = new Set(manifest.versions.map((v) => `v${v.version}`));
  const versionsDir = path.join(extractRoot, 'versions');
  const dirEntries = await fsp.readdir(versionsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of dirEntries) {
    if (!entry.isDirectory() || !declared.has(entry.name)) {
      throw integrityFailed('backup archive contains undeclared version files');
    }
  }

  return { manifest, versions: versionsOut, extractRoot, workRoot };
}

/**
 * Verify a backup ZIP file offline (used by CLI `backup verify`/`export`).
 * Extracts into a temporary directory which is always cleaned up.
 */
export async function verifyBackupZip(zipPath, { limits = {} } = {}) {
  const workRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-backup-verify-'));
  try {
    const result = await readAndVerifyBackupZip(zipPath, { workRoot, limits });
    return {
      verified: true,
      manifest: result.manifest,
      summary: {
        siteId: result.manifest.source.siteId,
        siteName: result.manifest.site.name,
        currentVersion: result.manifest.currentVersion,
        versionCount: result.manifest.versions.length,
        fileCount: result.manifest.fileCount,
        totalBytes: result.manifest.totalBytes,
        digest: result.manifest.digest,
      },
    };
  } finally {
    await fsp.rm(workRoot, { recursive: true, force: true }).catch(() => {});
  }
}