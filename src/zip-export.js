// Minimal stored (uncompressed) ZIP writer used by the site export endpoint
// and full-site backup export. Builds a standard ZIP archive on disk one entry
// at a time so exports of large sites do not hold the whole archive in memory.
import fsp from 'node:fs/promises';
import path from 'node:path';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f);
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { time, day };
}

async function writeAll(fh, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset, null);
    if (!bytesWritten) throw new Error('short write while building zip archive');
    offset += bytesWritten;
  }
}

async function collectFiles(rootDir) {
  const out = [];
  async function walk(dir, relDir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = relDir ? path.join(relDir, entry.name) : entry.name;
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        if (entry.isDirectory()) {
          await walk(full, rel);
        } else if (entry.isFile()) {
          out.push({ full, rel: rel.split(path.sep).join('/') });
        }
      }
    }
  }
  await walk(rootDir, '');
  return out;
}

/**
 * Build a stored ZIP archive from explicit entries in the given order.
 * Each entry is `{ name, data }` (Buffer) or `{ name, fullPath }` (file on
 * disk). Returns { fileCount, totalBytes }.
 */
export async function buildStoredZipEntries(entries, zipPath) {
  const { time, day } = dosDateTime();
  const fh = await fsp.open(zipPath, 'wx', 0o600);
  const central = [];
  let offset = 0;
  let totalBytes = 0;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await fh.close().catch(() => {});
  };
  try {
    for (const entry of entries) {
      const data = entry.data !== undefined ? entry.data : await fsp.readFile(entry.fullPath);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const nameBuf = Buffer.from(entry.name, 'utf8');
      const crc = crc32(buf);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6); // UTF-8 names
      local.writeUInt16LE(0, 8); // stored
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(day, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(buf.length, 18);
      local.writeUInt32LE(buf.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      const localOffset = offset;
      await writeAll(fh, local);
      await writeAll(fh, nameBuf);
      await writeAll(fh, buf);
      offset += local.length + nameBuf.length + buf.length;

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0x0800, 8);
      cd.writeUInt16LE(0, 10);
      cd.writeUInt16LE(time, 12);
      cd.writeUInt16LE(day, 14);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(buf.length, 20);
      cd.writeUInt32LE(buf.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt16LE(0, 30);
      cd.writeUInt16LE(0, 32);
      cd.writeUInt16LE(0, 34);
      cd.writeUInt16LE(0, 36);
      cd.writeUInt32LE((0o100644 << 16) >>> 0, 38);
      cd.writeUInt32LE(localOffset, 42);
      central.push(cd, nameBuf);
      totalBytes += buf.length;
    }
    const centralBuf = Buffer.concat(central);
    const centralOffset = offset;
    await writeAll(fh, centralBuf);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(centralOffset, 16);
    eocd.writeUInt16LE(0, 20);
    await writeAll(fh, eocd);
    return { fileCount: entries.length, totalBytes };
  } catch (err) {
    await close();
    await fsp.rm(zipPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    await close();
  }
}

/**
 * Build a stored ZIP archive from all regular files under sourceDir.
 * Returns { fileCount, totalBytes }.
 */
export async function buildStoredZip(sourceDir, zipPath) {
  const files = await collectFiles(sourceDir);
  return buildStoredZipEntries(
    files.map((file) => ({ name: file.rel, fullPath: file.full })),
    zipPath,
  );
}