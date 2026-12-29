import fsp from 'node:fs/promises';
import path from 'node:path';

const MAX_HTML_SCAN_BYTES = 1024 * 1024;
const LARGE_FILE_BYTES = 10 * 1024 * 1024;
const LARGE_SITE_BYTES = 50 * 1024 * 1024;
const MAX_BROKEN_WARNINGS = 50;
const MAX_BROKEN_LINKS = 100;
const MAX_LARGE_FILE_WARNINGS = 20;

const REF_ATTR_RE = /\b(?:src|href|action|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

async function walkFiles(rootDir) {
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
        const stat = await fsp.stat(path.join(rootDir, ...rel.split('/')));
        files.push({ path: rel, size: stat.size });
      }
    }
  }
  await walk('');
  return files;
}

function isIgnoredReference(raw) {
  const value = raw.trim();
  if (!value || value.startsWith('#')) return true;
  if (value.includes('{{') || value.includes('${')) return true;
  // Absolute schemes (http:, https:, data:, mailto:, tel:, javascript:, ...)
  // and protocol-relative URLs are outside the uploaded site.
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value);
}

function resolveLocalReference(htmlFile, rawTarget, fileSet) {
  let target = rawTarget.trim().replace(/&amp;/g, '&');
  if (!target) return { skip: true };
  target = target.split('#')[0].split('?')[0];
  if (!target) return { skip: true };
  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep the raw text when it is not valid percent-encoding; it simply
    // fails the lookup below and is reported as a broken link.
  }
  const rootRelative = target.startsWith('/');
  let rel;
  if (rootRelative) {
    rel = path.posix.normalize(target.slice(1));
  } else {
    rel = path.posix.normalize(path.posix.join(path.posix.dirname(htmlFile), target));
  }
  if (rel.startsWith('..') || rel.startsWith('/')) return { rootRelative, broken: true, target: rawTarget.trim() };
  const dirLike = target.endsWith('/') || rel.endsWith('/');
  rel = rel.replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (rel === '.') rel = '';
  const candidates = rel === '' || dirLike
    ? [`${rel ? `${rel}/` : ''}index.html`]
    : [rel, `${rel}.html`, `${rel}/index.html`];
  const exists = candidates.some((candidate) => fileSet.has(candidate));
  return { rootRelative, exists, target: rawTarget.trim(), resolved: rel };
}

async function readHeadText(filePath, size) {
  const limit = Math.min(size, MAX_HTML_SCAN_BYTES);
  if (limit <= 0) return { text: '', truncated: false };
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(limit);
    const { bytesRead } = await fh.read(buf, 0, limit, 0);
    return { text: buf.subarray(0, bytesRead).toString('utf8'), truncated: size > MAX_HTML_SCAN_BYTES };
  } finally {
    await fh.close();
  }
}

export async function analyzeSiteDir(stageDir, { strict = false } = {}) {
  const files = await walkFiles(stageDir);
  const fileSet = new Set(files.map((file) => file.path));
  const htmlFiles = files.filter((file) => /\.html?$/i.test(file.path));
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const largest = files.reduce((best, file) => (!best || file.size > best.size ? file : best), null);

  const errors = [];
  const warnings = [];
  const brokenLinks = [];
  const brokenSeen = new Set();
  let brokenCount = 0;
  let localLinksChecked = 0;
  let rootRelativeRefs = 0;
  let scanTruncatedFiles = 0;
  let warningsTruncated = false;

  const addWarning = (warning) => {
    if (warnings.length >= 200) {
      warningsTruncated = true;
      return;
    }
    warnings.push(warning);
  };

  const indexPresent = fileSet.has('index.html');
  if (!indexPresent) {
    const caseMatch = files.find((file) => file.path.toLowerCase() === 'index.html');
    if (caseMatch) {
      addWarning({
        code: 'index_case_mismatch',
        file: caseMatch.path,
        message: 'found an index file with different case; the site root requires lowercase index.html',
      });
    }
    errors.push({
      code: 'missing_index',
      file: 'index.html',
      message: 'site must include a lowercase index.html at the archive root',
    });
  }

  for (const file of htmlFiles) {
    const absPath = path.join(stageDir, ...file.path.split('/'));
    const { text, truncated } = await readHeadText(absPath, file.size);
    if (truncated) {
      scanTruncatedFiles += 1;
      addWarning({
        code: 'html_scan_truncated',
        file: file.path,
        message: `HTML file is larger than ${MAX_HTML_SCAN_BYTES} bytes; link checking only scanned the first 1 MiB`,
      });
    }
    REF_ATTR_RE.lastIndex = 0;
    let match;
    while ((match = REF_ATTR_RE.exec(text)) !== null) {
      const rawTarget = match[1] ?? match[2] ?? match[3] ?? '';
      if (isIgnoredReference(rawTarget)) continue;
      const check = resolveLocalReference(file.path, rawTarget, fileSet);
      if (check.skip) continue;
      localLinksChecked += 1;
      if (check.rootRelative) rootRelativeRefs += 1;
      if (check.exists) continue;
      const linkKey = `${file.path}\u0000${check.target}`;
      if (brokenSeen.has(linkKey)) continue;
      brokenSeen.add(linkKey);
      brokenCount += 1;
      if (brokenLinks.length < MAX_BROKEN_LINKS) {
        brokenLinks.push({ file: file.path, target: check.target });
      }
      if (brokenCount <= MAX_BROKEN_WARNINGS) {
        addWarning({
          code: 'broken_local_link',
          file: file.path,
          target: check.target,
          message: `local reference not found in the uploaded site: ${check.target}`,
        });
      } else {
        warningsTruncated = true;
      }
    }
  }

  const largeFiles = files.filter((file) => file.size > LARGE_FILE_BYTES).sort((a, b) => b.size - a.size);
  for (const file of largeFiles.slice(0, MAX_LARGE_FILE_WARNINGS)) {
    addWarning({
      code: 'large_file',
      file: file.path,
      message: `file is larger than 10 MiB (${file.size} bytes)`,
    });
  }
  if (largeFiles.length > MAX_LARGE_FILE_WARNINGS) warningsTruncated = true;
  if (totalBytes > LARGE_SITE_BYTES) {
    addWarning({
      code: 'large_site',
      message: `site is larger than 50 MiB (${totalBytes} bytes)`,
    });
  }

  const ok = errors.length === 0 && (!strict || warnings.length === 0);
  return {
    ok,
    strict: Boolean(strict),
    errors,
    warnings,
    warningsTruncated,
    links: {
      broken: brokenLinks,
      brokenTruncated: brokenCount > MAX_BROKEN_LINKS,
    },
    summary: {
      fileCount: files.length,
      totalBytes,
      htmlFiles: htmlFiles.length,
      assetFiles: files.length - htmlFiles.length,
      indexPresent,
      localLinksChecked,
      brokenLinks: brokenCount,
      rootRelativeRefs,
      largestFile: largest ? { path: largest.path, bytes: largest.size } : null,
      scanTruncatedFiles,
    },
  };
}