import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/**
 * Build a deterministic manifest for a site version directory.
 * Files are sorted by POSIX relative path; the manifest digest is the SHA-256
 * of the newline-joined `<sha256>  <path>\n` lines in that order.
 */
export async function buildSiteManifest(rootDir) {
  const files = [];
  async function walk(relDir) {
    const absDir = relDir ? path.join(rootDir, ...relDir.split('/')) : rootDir;
    const entries = await fsp.readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(rel);
      } else if (entry.isFile()) {
        const abs = path.join(rootDir, ...rel.split('/'));
        const stat = await fsp.stat(abs);
        files.push({ path: rel, abs, size: stat.size });
      }
    }
  }
  await walk('');
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const out = [];
  const digestHash = crypto.createHash('sha256');
  let totalBytes = 0;
  for (const file of files) {
    const sha256 = await hashFile(file.abs);
    totalBytes += file.size;
    out.push({ path: file.path, size: file.size, sha256 });
    digestHash.update(`${sha256}  ${file.path}\n`);
  }
  return {
    digest: digestHash.digest('hex'),
    fileCount: out.length,
    totalBytes,
    files: out,
  };
}
