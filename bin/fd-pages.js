#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
import { buildStoredZip } from '../src/zip-export.js';

const CLI_VERSION = '0.6.0';
const BOOLEAN_FLAGS = new Set(['json', 'spa', 'help', 'version']);
const USAGE = `fd-pages ${CLI_VERSION} - publish and share static pages

Environment:
  FD_PAGES_URL          management API base URL (default: http://fd-pages.fd-prod.svc.cluster.local)
  PAGES_API_TOKEN       management API bearer token (required; FD_PAGES_TOKEN is also accepted)
  FD_PAGES_PUBLIC_URL   public sharing base URL (default: https://pages.finddatatech.cloud)

Usage:
  fd-pages meta
  fd-pages publish <dir|zip|html> [--name N] [--slug S] [--ttl-hours H]
                   [--label L] [--access-code C] [--max-views N] [--spa]
                   [--owner O] [--project P] [--task T] [--source S] [--json]
  fd-pages sites [--q Q] [--owner O] [--project P] [--task T] [--source S]
                 [--sort created|name|bytes|files] [--limit N] [--offset N] [--json]
  fd-pages shares [--q Q] [--status active|expired|revoked|all] [--site ID]
                  [--owner O] [--project P] [--task T] [--source S]
                  [--limit N] [--offset N] [--json]
  fd-pages rotate <siteId> <shareId>
  fd-pages revoke <siteId> <shareId>
  fd-pages delete <siteId>
  fd-pages clone <siteId> [--name N]
  fd-pages export <siteId> <out.zip> [--version N]
  fd-pages qr <token|slug> [--size 240] [--out qr.svg] [--json]
  fd-pages help | --version`;

function parseArgs(argv) {
  const positionals = [];
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }
    if (token === '-h') { opts.help = true; continue; }
    if (token === '-v') { opts.version = true; continue; }
    const body = token.replace(/^--/, '');
    const eq = body.indexOf('=');
    if (eq !== -1) {
      opts[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    if (BOOLEAN_FLAGS.has(body)) {
      opts[body] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      opts[body] = next;
      i += 1;
    } else {
      opts[body] = true;
    }
  }
  return { positionals, opts };
}

function numberOpt(opts, key, name) {
  if (opts[key] === undefined || opts[key] === true || opts[key] === '') return undefined;
  const n = Number(opts[key]);
  if (!Number.isFinite(n)) throw new Error(`--${name || key} must be a number`);
  return n;
}

function siteOptionsFrom(opts, defaultName) {
  const out = {};
  const name = typeof opts.name === 'string' ? opts.name : defaultName;
  if (name) out.name = name;
  if (typeof opts.slug === 'string') out.slug = opts.slug;
  const ttlHours = numberOpt(opts, 'ttl-hours', 'ttl-hours');
  if (ttlHours !== undefined) out.ttlHours = ttlHours;
  if (typeof opts.label === 'string') out.label = opts.label;
  if (typeof opts['access-code'] === 'string') out.accessCode = opts['access-code'];
  const maxViews = numberOpt(opts, 'max-views', 'max-views');
  if (maxViews !== undefined) out.maxViews = maxViews;
  if (opts.spa) out.spa = true;
  if (typeof opts.owner === 'string') out.owner = opts.owner;
  if (typeof opts.project === 'string') out.projectId = opts.project;
  if (typeof opts['project-id'] === 'string') out.projectId = opts['project-id'];
  if (typeof opts.task === 'string') out.taskId = opts.task;
  if (typeof opts['task-id'] === 'string') out.taskId = opts['task-id'];
  if (typeof opts.source === 'string') out.source = opts.source;
  return out;
}

function usageError(message) {
  const err = new Error(`${message}\n\n${USAGE}`);
  err.isUsage = true;
  return err;
}

async function main() {
  const { positionals, opts } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  if (cmd === 'version' || opts.version) {
    console.log(CLI_VERSION);
    return;
  }
  if (!cmd || cmd === 'help' || opts.help) {
    console.log(USAGE);
    return;
  }

  const baseUrl = process.env.FD_PAGES_URL || process.env.PAGES_URL || 'http://fd-pages.fd-prod.svc.cluster.local';
  const token = process.env.PAGES_API_TOKEN || process.env.FD_PAGES_TOKEN || '';
  const publicBase = (process.env.FD_PAGES_PUBLIC_URL || process.env.PAGES_PUBLIC_URL || 'https://pages.finddatatech.cloud').replace(/\/+$/, '');
  const wantsJson = Boolean(opts.json);

  if (cmd === 'qr') {
    const ident = positionals[1];
    if (!ident) throw usageError('qr requires <token|slug>');
    const size = numberOpt(opts, 'size', 'size') || 240;
    if (!Number.isInteger(size) || size < 96 || size > 1024) throw new Error('--size must be an integer between 96 and 1024');
    const url = `${publicBase}/p/${encodeURIComponent(ident)}/qr.svg?size=${size}`;
    const res = await fetch(url);
    const text = await res.text();
    if (!res.ok) throw new Error(`QR request failed (${res.status}): ${text.slice(0, 200)}`);
    if (typeof opts.out === 'string') {
      await fsp.writeFile(opts.out, text, 'utf8');
      if (wantsJson) console.log(JSON.stringify({ file: opts.out, bytes: Buffer.byteLength(text), size, url }, null, 2));
      else console.log(`wrote ${opts.out} (${Buffer.byteLength(text)} bytes, size=${size})`);
    } else {
      process.stdout.write(text);
    }
    return;
  }

  if (!token) throw usageError('PAGES_API_TOKEN (or FD_PAGES_TOKEN) is required for this command');
  const pages = createPagesClient({ baseUrl, token });

  if (cmd === 'meta') {
    const meta = await pages.meta();
    if (wantsJson) {
      console.log(JSON.stringify(meta, null, 2));
    } else {
      console.log(`${meta.name} ${meta.version}`);
      console.log(`public: ${meta.publicBaseUrl}`);
      console.log(`capabilities: ${meta.capabilities.join(', ')}`);
    }
    return;
  }

  if (cmd === 'publish') {
    const target = positionals[1];
    if (!target) throw usageError('publish requires <dir|zip|html>');
    const stat = await fsp.stat(target);
    const defaultName = path.basename(target, path.extname(target)) || 'site';
    const options = siteOptionsFrom(opts, defaultName);
    let result;
    if (stat.isDirectory()) {
      const tmpZip = path.join(os.tmpdir(), `fd-pages-cli-${process.pid}-${Date.now()}.zip`);
      try {
        await buildStoredZip(target, tmpZip);
        const bytes = await fsp.readFile(tmpZip);
        result = await pages.publish(bytes, options);
      } finally {
        await fsp.rm(tmpZip, { force: true }).catch(() => {});
      }
    } else if (/\.(html?|xhtml)$/i.test(target)) {
      const html = await fsp.readFile(target, 'utf8');
      result = await pages.publishHtml(html, options);
    } else {
      const bytes = await fsp.readFile(target);
      result = await pages.publish(bytes, options);
    }
    if (wantsJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`site:  ${result.site.id} (${result.site.name}, v${result.site.currentVersion})`);
      console.log(`share: ${result.share.id}`);
      if (result.share.slug) console.log(`slug:  ${result.share.slug}`);
      console.log(`url:   ${result.share.url}`);
      console.log(`token: ${result.share.token}`);
      console.log(`expires: ${result.share.expiresAt}`);
      console.log(`qr:    ${publicBase}/p/${encodeURIComponent(result.share.slug || result.share.token)}/qr.svg`);
    }
    return;
  }

  if (cmd === 'sites') {
    const data = await pages.listSites({
      q: typeof opts.q === 'string' ? opts.q : undefined,
      owner: typeof opts.owner === 'string' ? opts.owner : undefined,
      projectId: typeof opts.project === 'string' ? opts.project : (typeof opts['project-id'] === 'string' ? opts['project-id'] : undefined),
      taskId: typeof opts.task === 'string' ? opts.task : (typeof opts['task-id'] === 'string' ? opts['task-id'] : undefined),
      source: typeof opts.source === 'string' ? opts.source : undefined,
      sort: typeof opts.sort === 'string' ? opts.sort : undefined,
      limit: numberOpt(opts, 'limit', 'limit'),
      offset: numberOpt(opts, 'offset', 'offset'),
    });
    if (wantsJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`total=${data.total} limit=${data.limit} offset=${data.offset} sort=${data.sort}`);
      for (const s of data.sites) {
        console.log(`${s.id}\t${s.name}\tv${s.currentVersion}\t${s.fileCount} files\t${s.totalBytes} bytes\t${s.owner || '-'}`);
      }
    }
    return;
  }

  if (cmd === 'shares') {
    const data = await pages.listShares({
      status: typeof opts.status === 'string' ? opts.status : undefined,
      siteId: typeof opts.site === 'string' ? opts.site : undefined,
      owner: typeof opts.owner === 'string' ? opts.owner : undefined,
      projectId: typeof opts.project === 'string' ? opts.project : (typeof opts['project-id'] === 'string' ? opts['project-id'] : undefined),
      taskId: typeof opts.task === 'string' ? opts.task : (typeof opts['task-id'] === 'string' ? opts['task-id'] : undefined),
      source: typeof opts.source === 'string' ? opts.source : undefined,
      q: typeof opts.q === 'string' ? opts.q : undefined,
      limit: numberOpt(opts, 'limit', 'limit'),
      offset: numberOpt(opts, 'offset', 'offset'),
    });
    if (wantsJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`total=${data.total} limit=${data.limit} offset=${data.offset}`);
      for (const s of data.shares) {
        console.log(`${s.id}\t${s.siteId}\t${s.slug || '-'}\t${s.label || '-'}\t${s.url || '(inactive)'}`);
      }
    }
    return;
  }

  if (cmd === 'rotate') {
    const [, siteId, shareId] = positionals;
    if (!siteId || !shareId) throw usageError('rotate requires <siteId> <shareId>');
    const data = await pages.rotateShareToken(siteId, shareId);
    if (wantsJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`rotated ${data.share.id}\nurl: ${data.share.url}\ntoken: ${data.share.token}`);
    return;
  }

  if (cmd === 'revoke') {
    const [, siteId, shareId] = positionals;
    if (!siteId || !shareId) throw usageError('revoke requires <siteId> <shareId>');
    const data = await pages.revokeShare(siteId, shareId);
    if (wantsJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`revoked ${shareId}`);
    return;
  }

  if (cmd === 'delete') {
    const siteId = positionals[1];
    if (!siteId) throw usageError('delete requires <siteId>');
    const data = await pages.deleteSite(siteId);
    if (wantsJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`deleted ${siteId}`);
    return;
  }

  if (cmd === 'clone') {
    const siteId = positionals[1];
    if (!siteId) throw usageError('clone requires <siteId>');
    const data = await pages.cloneSite(siteId, { name: typeof opts.name === 'string' ? opts.name : undefined });
    if (wantsJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`cloned ${siteId} -> ${data.site.id} (${data.site.name})`);
    return;
  }

  if (cmd === 'export') {
    const [, siteId, outFile] = positionals;
    if (!siteId || !outFile) throw usageError('export requires <siteId> <out.zip>');
    const version = numberOpt(opts, 'version', 'version');
    const buf = await pages.exportSite(siteId, { version });
    await fsp.writeFile(outFile, buf);
    if (wantsJson) console.log(JSON.stringify({ file: outFile, bytes: buf.length, siteId, version: version || null }, null, 2));
    else console.log(`wrote ${outFile} (${buf.length} bytes)`);
    return;
  }

  throw usageError(`unknown command: ${cmd}`);
}

try {
  await main();
} catch (err) {
  if (err instanceof PagesApiError) {
    console.error(`error: ${err.code} (HTTP ${err.status}) ${err.message}`);
  } else {
    console.error(`error: ${err?.message || String(err)}`);
  }
  process.exit(1);
}