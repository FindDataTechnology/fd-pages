#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createPagesClient, PagesApiError } from '../sdk/fd-pages-client.js';
import { buildStoredZip } from '../src/zip-export.js';
import { verifyBackupZip } from '../src/site-backup.js';

const CLI_VERSION = '0.18.0';
const BOOLEAN_FLAGS = new Set(['json', 'spa', 'no-spa', 'help', 'strict', 'csv', 'clear-tags', 'enable', 'disable', 'disabled', 'no-activate', 'suspended', 'active', 'allow-index', 'no-allow-index', 'base64', 'rename']);
const USAGE = `fd-pages ${CLI_VERSION} - publish and share static pages

Environment:
  FD_PAGES_URL          management API base URL (default: http://fd-pages.fd-prod.svc.cluster.local)
  PAGES_API_TOKEN       management API bearer token (required; FD_PAGES_TOKEN is also accepted)
  FD_PAGES_PUBLIC_URL   public sharing base URL (default: https://pages.finddatatech.cloud)

Usage:
  fd-pages meta
  fd-pages whoami [--json]
  fd-pages preflight <dir|zip|html> [--strict] [--json]
  fd-pages publish <dir|zip|html> [--name N] [--slug S] [--ttl-hours H]
                   [--label L] [--title T] [--description D] [--expires-at ISO]
                   [--access-code C] [--max-views N] [--allow-download [on|off]]
                   [--max-downloads N] [--spa] [--allow-index] [--base64]
                   [--owner O] [--project P] [--task T] [--source S] [--tags A,B] [--json]
  fd-pages sites [--q Q] [--tag T] [--owner O] [--project P] [--task T] [--source S]
                 [--sort created|name|bytes|files] [--limit N] [--offset N]
                 [--active|--suspended] [--csv] [--out sites.csv] [--json]
  fd-pages shares [--q Q] [--status active|scheduled|expired|revoked|all] [--site ID]
                  [--owner O] [--project P] [--task T] [--source S]
                  [--limit N] [--offset N] [--csv] [--out shares.csv] [--json]
  fd-pages share create <siteId> [--ttl-hours H] [--label L] [--title T] [--description D]
                               [--access-code C] [--max-views N] [--slug S]
                               [--pinned-version N] [--allowed-cidrs CIDR1,CIDR2]
                               [--starts-at ISO] [--banner-text TEXT]
                               [--allow-download [on|off]] [--max-downloads N] [--json]
  fd-pages share update <siteId> <shareId> [--ttl-hours H] [--label L] [--title T]
                               [--description D] [--access-code C] [--max-views N]
                               [--slug S] [--pinned-version N|none]
                               [--allowed-cidrs CIDR1,CIDR2|none]
                               [--starts-at ISO|none] [--banner-text TEXT|none]
                               [--allow-download on|off] [--max-downloads N|none] [--json]
  fd-pages share clone <siteId> <shareId> [--label L] [--slug S] [--ttl-hours H] [--json]
  fd-pages rotate <siteId> <shareId>
  fd-pages revoke <siteId> <shareId>
  fd-pages delete <siteId>
  fd-pages clone <siteId> [--name N] [--version N]
  fd-pages suspend <siteId> [--reason R] [--json]
  fd-pages resume <siteId> [--json]
  fd-pages update <siteId> [--name N] [--owner O] [--project P] [--task T]
                  [--source S] [--spa|--no-spa] [--allow-index|--no-allow-index]
                  [--expires-at ISO|none] [--max-versions N|none] [--tags A,B|--clear-tags]
                  [--redirects-file FILE] [--headers-file FILE] [--json]
  fd-pages scan <siteId> [--json]
  fd-pages domain list <siteId> [--json]
  fd-pages domain list --all [--json]
  fd-pages domain add <siteId> <hostname> [--json]
  fd-pages domain verify <siteId> <domainId> [--json]
  fd-pages domain check <siteId> <domainId> [--json]
  fd-pages domain activate <siteId> <domainId> [--json]
  fd-pages domain delete <siteId> <domainId> [--json]
  fd-pages version upload <siteId> <dir|zip|html> [--note N] [--spa|--no-spa]
                           [--no-activate] [--base64] [--json]
  fd-pages version schedule <siteId> <version> <activate_at ISO> [--json]
  fd-pages version unschedule <siteId> [--json]
  fd-pages manifest <siteId> [--version N] [--json]
  fd-pages export <siteId> <out.zip> [--version N]
  fd-pages backup export <siteId> <out.zip> [--json]
  fd-pages backup verify <file.zip> [--json]
  fd-pages backup restore <file.zip> [--name N] [--rename] [--owner O] [--json]
  fd-pages qr <token|slug> [--size 240] [--format svg|png] [--out qr.svg] [--json]
  fd-pages deploy-token create <siteId> [--label L] [--ttl-hours H] [--json]
  fd-pages deploy-token list <siteId> [--json]
  fd-pages deploy-token revoke <siteId> <tokenId> [--json]
  fd-pages deploy-token rotate <siteId> <tokenId> [--json]
  fd-pages deploy <token> <dir|zip|html> [--note N] [--spa] [--no-activate] [--base64] [--json]
  fd-pages deploy-git <token> --provider github|gitee --repo OWNER/REPO [--ref main]
                       [--subdir DIR] [--note N] [--spa] [--no-activate] [--json]
  fd-pages diff <siteId> <fromVersion> <toVersion> [--json]
  fd-pages analytics [--days N] [--site ID] [--share ID] [--limit N]
                     [--csv] [--out analytics.csv] [--json]
  fd-pages audit [--action A] [--subject ID] [--from ISO|DATE] [--to ISO|DATE] [--limit N] [--offset N] [--csv] [--out audit.csv] [--json]
  fd-pages webhook list [--json]
  fd-pages webhook create <url> [--description D] [--events A,B|*] [--site-ids A,B|none] [--disabled] [--secret S] [--json]
  fd-pages webhook update <id> [--url U] [--description D] [--events A,B|*] [--site-ids A,B|none] [--enable|--disable] [--json]
  fd-pages webhook delete <id>
  fd-pages webhook rotate-secret <id>
  fd-pages webhook test <id>
  fd-pages webhook deliveries <id> [--limit N] [--json]
  fd-pages webhook retry <webhookId> <deliveryId>
  fd-pages tokens list [--json]
  fd-pages tokens create <name> --scopes S1,S2 [--ttl-hours H] [--owner O] [--json]
  fd-pages tokens get <id> [--json]
  fd-pages tokens rotate <id> [--json]
  fd-pages tokens revoke <id> [--json]
  fd-pages quotas list [--json]
  fd-pages quotas get <owner> [--json]
  fd-pages quotas set <owner> [--max-sites N|none] [--max-bytes N|none] [--max-shares N|none] [--json]
  fd-pages quotas delete <owner> [--json]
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
    if (token === '--version') {
      const next = argv[i + 1];
      const isNone = typeof next === 'string' && next.toLowerCase() === 'none';
      if (next !== undefined && !next.startsWith('-') && (!/^[A-Za-z]/.test(next) || isNone)) {
        opts.version = next;
        i += 1;
      } else {
        opts.version = true;
      }
      continue;
    }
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

function pinnedOpt(opts) {
  const value = opts['pinned-version'] !== undefined ? opts['pinned-version'] : opts.version;
  if (value === undefined) return undefined;
  if (value === true) throw new Error('--pinned-version requires a version number or none');
  const text = String(value).trim().toLowerCase();
  if (text === 'none' || text === '') return null;
  if (!/^\d+$/.test(text) || Number(text) < 1) {
    throw new Error('--pinned-version must be a positive integer or none');
  }
  return Number(text);
}

function allowedCidrsOpt(opts) {
  const value = opts['allowed-cidrs'] !== undefined ? opts['allowed-cidrs'] : opts['allow-cidrs'];
  if (value === undefined) return undefined;
  if (value === true) throw new Error('--allowed-cidrs requires a comma-separated CIDR list or none');
  const text = String(value).trim();
  if (text === '' || text.toLowerCase() === 'none') return null;
  return text;
}

function startsAtOpt(opts) {
  const value = opts['starts-at'] !== undefined ? opts['starts-at'] : opts.startsAt;
  if (value === undefined) return undefined;
  if (value === true) throw new Error('--starts-at requires an ISO timestamp or none');
  const text = String(value).trim();
  if (text === '' || text.toLowerCase() === 'none') return null;
  return text;
}

function bannerTextOpt(opts) {
  const value = opts['banner-text'] !== undefined ? opts['banner-text'] : opts.bannerText;
  if (value === undefined) return undefined;
  if (value === true) throw new Error('--banner-text requires text or none');
  const text = String(value).trim();
  if (text === '' || text.toLowerCase() === 'none') return null;
  return text;
}

function allowDownloadOpt(opts) {
  const value = opts['allow-download'] !== undefined ? opts['allow-download'] : opts.allowDownload;
  if (value === undefined) return undefined;
  if (value === true) return true;
  const text = String(value).trim().toLowerCase();
  if (['', 'none', 'false', '0', 'off', 'no'].includes(text)) return false;
  if (['true', '1', 'on', 'yes'].includes(text)) return true;
  throw new Error('--allow-download must be on/off or none');
}

function maxDownloadsOpt(opts) {
  const value = opts['max-downloads'] !== undefined ? opts['max-downloads'] : opts.maxDownloads;
  if (value === undefined) return undefined;
  if (value === true) throw new Error('--max-downloads requires a positive integer or none');
  const text = String(value).trim().toLowerCase();
  if (text === '' || text === 'none') return null;
  if (!/^\d+$/.test(text) || Number(text) < 1) {
    throw new Error('--max-downloads must be a positive integer or none');
  }
  return Number(text);
}

function siteIdsOpt(opts) {
  const value = opts['site-ids'] !== undefined ? opts['site-ids'] : opts.siteIds;
  if (value === undefined) return undefined;
  if (value === true) throw new Error('--site-ids requires a comma-separated site id list or none');
  const text = String(value).trim();
  if (text === '' || text.toLowerCase() === 'none') return [];
  return text.split(',').map((item) => item.trim()).filter(Boolean);
}

function shareFiltersFrom(opts) {
  return {
    status: typeof opts.status === 'string' ? opts.status : undefined,
    siteId: typeof opts.site === 'string' ? opts.site : undefined,
    owner: typeof opts.owner === 'string' ? opts.owner : undefined,
    projectId: typeof opts.project === 'string' ? opts.project : (typeof opts['project-id'] === 'string' ? opts['project-id'] : undefined),
    taskId: typeof opts.task === 'string' ? opts.task : (typeof opts['task-id'] === 'string' ? opts['task-id'] : undefined),
    source: typeof opts.source === 'string' ? opts.source : undefined,
    q: typeof opts.q === 'string' ? opts.q : undefined,
  };
}

function siteOptionsFrom(opts, defaultName) {
  const out = {};
  const name = typeof opts.name === 'string' ? opts.name : defaultName;
  if (name) out.name = name;
  if (typeof opts.slug === 'string') out.slug = opts.slug;
  const ttlHours = numberOpt(opts, 'ttl-hours', 'ttl-hours');
  if (ttlHours !== undefined) out.ttlHours = ttlHours;
  if (typeof opts.label === 'string') out.label = opts.label;
  if (typeof opts.title === 'string') out.title = opts.title;
  if (typeof opts.description === 'string') out.description = opts.description;
  if (typeof opts['expires-at'] === 'string') out.expiresAt = opts['expires-at'];
  if (typeof opts['access-code'] === 'string') out.accessCode = opts['access-code'];
  const maxViews = numberOpt(opts, 'max-views', 'max-views');
  if (maxViews !== undefined) out.maxViews = maxViews;
  const allowDownload = allowDownloadOpt(opts);
  if (allowDownload !== undefined) out.allowDownload = allowDownload;
  const maxDownloads = maxDownloadsOpt(opts);
  if (maxDownloads !== undefined) out.maxDownloads = maxDownloads;
  if (opts.spa) out.spa = true;
  if (opts['allow-index']) out.allowIndex = true;
  if (opts['no-allow-index']) out.allowIndex = false;
  if (opts.base64) out.base64 = true;
  if (typeof opts.owner === 'string') out.owner = opts.owner;
  if (typeof opts.project === 'string') out.projectId = opts.project;
  if (typeof opts['project-id'] === 'string') out.projectId = opts['project-id'];
  if (typeof opts.task === 'string') out.taskId = opts.task;
  if (typeof opts['task-id'] === 'string') out.taskId = opts['task-id'];
  if (typeof opts.source === 'string') out.source = opts.source;
  if (typeof opts.tags === 'string') out.tags = opts.tags;
  return out;
}

async function loadRuleArray(file, field) {
  let parsed;
  try {
    parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (err) {
    throw new Error(`failed to read ${file}: ${err?.message || String(err)}`);
  }
  const value = Array.isArray(parsed) ? parsed : parsed && parsed[field];
  if (!Array.isArray(value)) {
    throw new Error(`${file} must contain a JSON array or an object with a "${field}" array`);
  }
  return value;
}

async function uploadWithFallback(run, options) {
  if (options.base64) return run(options);
  try {
    return await run({ ...options, base64: false });
  } catch (err) {
    if (err instanceof PagesApiError && err.status === 403 && err.code === 'http_403') {
      return run({ ...options, base64: true });
    }
    throw err;
  }
}

function usageError(message) {
  const err = new Error(`${message}\n\n${USAGE}`);
  err.isUsage = true;
  return err;
}

async function main() {
  const { positionals, opts } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  if ((cmd === 'version' && positionals.length === 1) || opts.version === true) {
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
    const format = typeof opts.format === 'string' ? opts.format.toLowerCase() : 'svg';
    if (format !== 'svg' && format !== 'png') throw new Error('--format must be svg or png');
    const url = `${publicBase}/p/${encodeURIComponent(ident)}/qr.${format}?size=${size}`;
    const res = await fetch(url);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`QR request failed (${res.status}): ${text.slice(0, 200)}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (typeof opts.out === 'string') {
      await fsp.writeFile(opts.out, buf);
      if (wantsJson) console.log(JSON.stringify({ file: opts.out, bytes: buf.length, size, format, url }, null, 2));
      else console.log(`wrote ${opts.out} (${buf.length} bytes, size=${size}, format=${format})`);
    } else {
      process.stdout.write(buf);
    }
    return;
  }

  if (cmd === 'deploy') {
    const tokenValue = positionals[1];
    const target = positionals[2];
    if (!tokenValue || !target) throw usageError('deploy requires <token> <dir|zip|html>');
    const stat = await fsp.stat(target);
    const pagesDeploy = createPagesClient({ baseUrl, token: token || 'unused' });
    const deployOpts = {
      note: typeof opts.note === 'string' ? opts.note : undefined,
      spa: opts.spa ? true : undefined,
      activate: opts['no-activate'] ? false : undefined,
      base64: Boolean(opts.base64),
    };
    let result;
    if (stat.isDirectory()) {
      const tmpZip = path.join(os.tmpdir(), `fd-pages-cli-${process.pid}-${Date.now()}.zip`);
      try {
        await buildStoredZip(target, tmpZip);
        const bytes = await fsp.readFile(tmpZip);
        result = await uploadWithFallback((o) => pagesDeploy.deployZip(tokenValue, bytes, o), deployOpts);
      } finally {
        await fsp.rm(tmpZip, { force: true }).catch(() => {});
      }
    } else if (/\.(html?|xhtml)$/i.test(target)) {
      const html = await fsp.readFile(target, 'utf8');
      result = await uploadWithFallback((o) => pagesDeploy.deployHtml(tokenValue, html, o), deployOpts);
    } else {
      const bytes = await fsp.readFile(target);
      result = await uploadWithFallback((o) => pagesDeploy.deployZip(tokenValue, bytes, o), deployOpts);
    }
    if (wantsJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`deployed ${result.site.id} (${result.site.name}, v${result.site.currentVersion})`);
      console.log(`site version: v${result.version.version} activated=${result.activated !== false}`);
    }
    return;
  }

  if (cmd === 'deploy-git') {
    const tokenValue = positionals[1];
    if (!tokenValue) throw usageError('deploy-git requires <token>');
    const provider = typeof opts.provider === 'string' ? opts.provider : '';
    const repo = typeof opts.repo === 'string' ? opts.repo : '';
    if (!provider || !repo) throw usageError('deploy-git requires --provider github|gitee and --repo OWNER/REPO');
    const pagesDeploy = createPagesClient({ baseUrl, token: token || 'unused' });
    const result = await pagesDeploy.deployGit(tokenValue, {
      provider,
      repo,
      ref: typeof opts.ref === 'string' ? opts.ref : (typeof opts.branch === 'string' ? opts.branch : undefined),
      subdir: typeof opts.subdir === 'string' ? opts.subdir : undefined,
      note: typeof opts.note === 'string' ? opts.note : undefined,
      spa: opts.spa ? true : undefined,
      activate: opts['no-activate'] ? false : undefined,
    });
    if (wantsJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`git deployed ${result.site.id} (${result.site.name}, v${result.site.currentVersion}) from ${result.source.provider}:${result.source.repo}@${result.source.ref}${result.source.subdir ? `/${result.source.subdir}` : ''}`);
    }
    return;
  }

  if (!token) throw usageError('PAGES_API_TOKEN (or FD_PAGES_TOKEN) is required for this command');
  const pages = createPagesClient({ baseUrl, token });

  if (cmd === 'whoami') {
    const data = await pages.whoami();
    if (wantsJson) console.log(JSON.stringify(data, null, 2));
    else {
      const info = data.auth || data;
      console.log(`${info.root ? 'root' : 'token'}\tname=${info.name || '-'}\towner=${info.owner || '*'}\tscopes=${(info.scopes || []).join(',') || '*'}`);
    }
    return;
  }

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

  if (cmd === 'preflight') {
    const target = positionals[1];
    if (!target) throw usageError('preflight requires <dir|zip|html>');
    const stat = await fsp.stat(target);
    let report;
    if (stat.isDirectory()) {
      const tmpZip = path.join(os.tmpdir(), `fd-pages-preflight-${process.pid}-${Date.now()}.zip`);
      try {
        await buildStoredZip(target, tmpZip);
        report = await pages.preflightZip(await fsp.readFile(tmpZip), { strict: Boolean(opts.strict) });
      } finally {
        await fsp.rm(tmpZip, { force: true }).catch(() => {});
      }
    } else if (/\.(html?|xhtml)$/i.test(target)) {
      report = await pages.preflightHtml(await fsp.readFile(target, 'utf8'), { strict: Boolean(opts.strict) });
    } else {
      report = await pages.preflightZip(await fsp.readFile(target), { strict: Boolean(opts.strict) });
    }
    if (wantsJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`ok=${report.ok} strict=${report.strict} files=${report.summary.fileCount} bytes=${report.summary.totalBytes} brokenLinks=${report.summary.brokenLinks} rootRelativeRefs=${report.summary.rootRelativeRefs}`);
      for (const error of report.errors) console.log(`error ${error.code}: ${error.message}`);
      for (const warning of report.warnings) console.log(`warning ${warning.code}: ${warning.message}${warning.file ? ` (${warning.file})` : ''}`);
    }
    if (!report.ok) process.exitCode = 2;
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
        result = await uploadWithFallback((o) => pages.publish(bytes, o), options);
      } finally {
        await fsp.rm(tmpZip, { force: true }).catch(() => {});
      }
    } else if (/\.(html?|xhtml)$/i.test(target)) {
      const html = await fsp.readFile(target, 'utf8');
      result = await uploadWithFallback((o) => pages.publishHtml(html, o), options);
    } else {
      const bytes = await fsp.readFile(target);
      result = await uploadWithFallback((o) => pages.publish(bytes, o), options);
    }
    if (wantsJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`site:  ${result.site.id} (${result.site.name}, v${result.site.currentVersion}, tags=${(result.site.tags || []).join(',') || '-'})`);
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
    const options = {
      q: typeof opts.q === 'string' ? opts.q : undefined,
      owner: typeof opts.owner === 'string' ? opts.owner : undefined,
      projectId: typeof opts.project === 'string' ? opts.project : (typeof opts['project-id'] === 'string' ? opts['project-id'] : undefined),
      taskId: typeof opts.task === 'string' ? opts.task : (typeof opts['task-id'] === 'string' ? opts['task-id'] : undefined),
      source: typeof opts.source === 'string' ? opts.source : undefined,
      tag: typeof opts.tag === 'string' ? opts.tag : undefined,
      sort: typeof opts.sort === 'string' ? opts.sort : undefined,
      suspended: opts.suspended ? true : (opts.active ? false : undefined),
      limit: numberOpt(opts, 'limit', 'limit'),
      offset: numberOpt(opts, 'offset', 'offset'),
    };
    if (opts.csv) {
      const csv = await pages.exportSitesCsv(options);
      if (typeof opts.out === 'string') {
        await fsp.writeFile(opts.out, csv);
        if (wantsJson) console.log(JSON.stringify({ file: opts.out, bytes: Buffer.byteLength(csv) }, null, 2));
        else console.log(`wrote ${opts.out} (${Buffer.byteLength(csv)} bytes)`);
      } else {
        process.stdout.write(csv);
      }
      return;
    }
    const data = await pages.listSites(options);
    if (wantsJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`total=${data.total} limit=${data.limit} offset=${data.offset} sort=${data.sort}`);
      for (const s of data.sites) {
        console.log(`${s.id}\t${s.name}\tv${s.currentVersion}\t${s.fileCount} files\t${s.totalBytes} bytes\t${s.suspended ? 'SUSPENDED' : 'active'}\t[${(s.tags || []).join(',')}]\t${s.owner || '-'}`);
      }
    }
    return;
  }

  if (cmd === 'shares') {
    const filters = shareFiltersFrom(opts);
    if (opts.csv) {
      const csv = await pages.exportSharesCsv({
        ...filters,
        limit: numberOpt(opts, 'limit', 'limit'),
      });
      if (typeof opts.out === 'string') {
        await fsp.writeFile(opts.out, csv);
        if (wantsJson) console.log(JSON.stringify({ file: opts.out, bytes: Buffer.byteLength(csv) }, null, 2));
        else console.log(`wrote ${opts.out} (${Buffer.byteLength(csv)} bytes)`);
      } else {
        process.stdout.write(csv);
      }
      return;
    }
    const data = await pages.listShares({
      ...filters,
      limit: numberOpt(opts, 'limit', 'limit'),
      offset: numberOpt(opts, 'offset', 'offset'),
    });
    if (wantsJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`total=${data.total} limit=${data.limit} offset=${data.offset}`);
      for (const s of data.shares) {
        const extra = [
          s.pinnedVersion ? `pin=v${s.pinnedVersion}` : '',
          (s.allowedCidrs || []).length ? `allow=${s.allowedCidrs.length}` : '',
          s.startsAt ? `start=${s.startsAt}` : '',
          s.bannerText ? 'banner' : '',
          s.allowDownload ? 'dl' : '',
          s.downloadCount ? `dl=${s.downloadCount}` : '',
        ].filter(Boolean).join(' ');
        console.log(`${s.id}\t${s.siteId}\t${s.slug || '-'}\t${s.label || '-'}\t${s.url || '(inactive)'}${extra ? `\t${extra}` : ''}`);
      }
    }
    return;
  }

  if (cmd === 'share') {
    const sub = positionals[1];
    if (sub === 'create') {
      const siteId = positionals[2];
      if (!siteId) throw usageError('share create requires <siteId>');
      const createOpts = {
        ttlHours: numberOpt(opts, 'ttl-hours', 'ttl-hours'),
        label: typeof opts.label === 'string' ? opts.label : undefined,
        title: typeof opts.title === 'string' ? opts.title : undefined,
        description: typeof opts.description === 'string' ? opts.description : undefined,
        accessCode: typeof opts['access-code'] === 'string' ? opts['access-code'] : undefined,
        maxViews: numberOpt(opts, 'max-views', 'max-views'),
        slug: typeof opts.slug === 'string' ? opts.slug : undefined,
        pinnedVersion: pinnedOpt(opts),
        allowedCidrs: allowedCidrsOpt(opts),
        startsAt: startsAtOpt(opts),
        bannerText: bannerTextOpt(opts),
        allowDownload: allowDownloadOpt(opts),
        maxDownloads: maxDownloadsOpt(opts),
      };
      const data = await pages.createShare(siteId, createOpts);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        console.log(`share created: ${data.share.id}`);
        console.log(`url=${data.share.url || '(inactive)'} status=${data.share.status || '-'} pinned=${data.share.pinnedVersion ? `v${data.share.pinnedVersion}` : '-'} allowed_cidrs=${(data.share.allowedCidrs || []).join(';') || '-'} starts_at=${data.share.startsAt || '-'} banner=${data.share.bannerText ? 'set' : '-'} allow_download=${data.share.allowDownload ? 'on' : 'off'} max_downloads=${data.share.maxDownloads ?? '-'}${data.share.downloadUrl ? ` download_url=${data.share.downloadUrl}` : ''}`);
      }
      return;
    }
    if (sub === 'update') {
      const siteId = positionals[2];
      const shareId = positionals[3];
      if (!siteId || !shareId) throw usageError('share update requires <siteId> <shareId>');
      const patch = {};
      const ttlHours = numberOpt(opts, 'ttl-hours', 'ttl-hours');
      if (ttlHours !== undefined) patch.ttlHours = ttlHours;
      if (typeof opts.label === 'string') patch.label = opts.label;
      if (typeof opts.title === 'string') patch.title = opts.title;
      if (typeof opts.description === 'string') patch.description = opts.description;
      if (typeof opts['access-code'] === 'string') patch.accessCode = opts['access-code'];
      if (opts['max-views'] !== undefined) {
        const raw = String(opts['max-views']).trim().toLowerCase();
        if (raw === 'none' || raw === '') patch.maxViews = null;
        else patch.maxViews = numberOpt(opts, 'max-views', 'max-views');
      }
      if (opts.slug !== undefined) {
        const raw = String(opts.slug).trim().toLowerCase();
        patch.slug = raw === 'none' || raw === '' ? '' : opts.slug;
      }
      const pinnedVersion = pinnedOpt(opts);
      if (pinnedVersion !== undefined) patch.pinnedVersion = pinnedVersion;
      const allowedCidrs = allowedCidrsOpt(opts);
      if (allowedCidrs !== undefined) patch.allowedCidrs = allowedCidrs;
      const startsAt = startsAtOpt(opts);
      if (startsAt !== undefined) patch.startsAt = startsAt;
      const bannerText = bannerTextOpt(opts);
      if (bannerText !== undefined) patch.bannerText = bannerText;
      const allowDownload = allowDownloadOpt(opts);
      if (allowDownload !== undefined) patch.allowDownload = allowDownload;
      const maxDownloads = maxDownloadsOpt(opts);
      if (maxDownloads !== undefined) patch.maxDownloads = maxDownloads;
      if (Object.keys(patch).length === 0) {
        throw usageError('share update requires at least one option to change');
      }
      const data = await pages.updateShare(siteId, shareId, patch);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        console.log(`share updated: ${data.share.id}`);
        console.log(`url=${data.share.url || '(inactive)'} status=${data.share.status || '-'} pinned=${data.share.pinnedVersion ? `v${data.share.pinnedVersion}` : '-'} allowed_cidrs=${(data.share.allowedCidrs || []).join(';') || '-'} starts_at=${data.share.startsAt || '-'} banner=${data.share.bannerText ? 'set' : '-'} allow_download=${data.share.allowDownload ? 'on' : 'off'} downloads=${data.share.downloadCount || 0} max_downloads=${data.share.maxDownloads ?? '-'} remaining_downloads=${data.share.remainingDownloads ?? '-'}${data.share.downloadUrl ? ` download_url=${data.share.downloadUrl}` : ''}`);
      }
      return;
    }
    if (sub === 'clone') {
      const siteId = positionals[2];
      const shareId = positionals[3];
      if (!siteId || !shareId) throw usageError('share clone requires <siteId> <shareId>');
      const data = await pages.cloneShare(siteId, shareId, {
        label: typeof opts.label === 'string' ? opts.label : undefined,
        slug: typeof opts.slug === 'string' ? opts.slug : undefined,
        ttlHours: numberOpt(opts, 'ttl-hours', 'ttl-hours'),
      });
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        console.log(`share cloned: ${data.share.id}`);
        console.log(`from=${shareId} url=${data.share.url || '(inactive)'} status=${data.share.status || '-'} allow_download=${data.share.allowDownload ? 'on' : 'off'}`);
      }
      return;
    }
    throw usageError('share requires create, update or clone');
  }

  if (cmd === 'deploy-token') {
    const sub = positionals[1];
    if (sub === 'create') {
      const siteId = positionals[2];
      if (!siteId) throw usageError('deploy-token create requires <siteId>');
      const ttlHours = numberOpt(opts, 'ttl-hours', 'ttl-hours');
      const data = await pages.createDeployToken(siteId, {
        label: typeof opts.label === 'string' ? opts.label : undefined,
        ttlHours,
      });
      if (wantsJson) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        console.log(`deploy token: ${data.deployToken.id}`);
        console.log(`label: ${data.deployToken.label || '-'}`);
        console.log(`token: ${data.deployToken.token}`);
        console.log(`deploy url: ${data.deployToken.deployUrl}`);
        console.log(`expires: ${data.deployToken.expiresAt || 'never'}`);
      }
      return;
    }
    if (sub === 'list') {
      const siteId = positionals[2];
      if (!siteId) throw usageError('deploy-token list requires <siteId>');
      const data = await pages.listDeployTokens(siteId);
      if (wantsJson) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        for (const t of data.deployTokens) {
          console.log(`${t.id}\t${t.label || '-'}\t${t.hint}\t${t.active ? 'active' : 'inactive'}\t${t.lastUsedAt || '-'}`);
        }
      }
      return;
    }
    if (sub === 'revoke') {
      const [, , siteId, tokenId] = positionals;
      if (!siteId || !tokenId) throw usageError('deploy-token revoke requires <siteId> <tokenId>');
      const data = await pages.revokeDeployToken(siteId, tokenId);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`revoked deploy token ${tokenId}`);
      return;
    }
    if (sub === 'rotate') {
      const [, , siteId, tokenId] = positionals;
      if (!siteId || !tokenId) throw usageError('deploy-token rotate requires <siteId> <tokenId>');
      const data = await pages.rotateDeployToken(siteId, tokenId);
      if (wantsJson) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        console.log(`rotated deploy token: ${data.deployToken.id}`);
        console.log(`token: ${data.deployToken.token}`);
        console.log(`deploy url: ${data.deployToken.deployUrl}`);
        console.log(`expires: ${data.deployToken.expiresAt || 'never'}`);
      }
      return;
    }
    throw usageError('deploy-token requires create|list|revoke|rotate');
  }

  if (cmd === 'version') {
    const sub = positionals[1];
    if (sub === 'schedule') {
      const siteId = positionals[2];
      const rawVersion = positionals[3];
      const activateAt = positionals[4];
      if (!siteId || !rawVersion || !activateAt) {
        throw usageError('version schedule requires <siteId> <version> <activate_at ISO>');
      }
      if (!/^\d+$/.test(rawVersion) || Number(rawVersion) < 1) {
        throw new Error('version must be a positive integer');
      }
      const data = await pages.scheduleVersion(siteId, Number(rawVersion), activateAt);
      if (wantsJson) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        console.log(`scheduled v${data.schedule.version} at ${data.schedule.activateAt} for ${data.site.id} (current v${data.site.currentVersion})`);
      }
      return;
    }
    if (sub === 'unschedule') {
      const siteId = positionals[2];
      if (!siteId) throw usageError('version unschedule requires <siteId>');
      const data = await pages.cancelScheduledVersion(siteId);
      if (wantsJson) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        console.log(`schedule cancelled=${Boolean(data.cancelled)} for ${data.site.id} (current v${data.site.currentVersion})`);
      }
      return;
    }
    if (sub !== 'upload') throw usageError('version requires: version upload <siteId> <dir|zip|html> [--note N] [--spa|--no-spa] [--no-activate] [--json] | version schedule <siteId> <version> <activate_at ISO> [--json] | version unschedule <siteId> [--json]');
    const siteId = positionals[2];
    const target = positionals[3];
    if (!siteId || !target) throw usageError('version upload requires <siteId> <dir|zip|html>');
    const stat = await fsp.stat(target);
    const uploadOpts = {
      note: typeof opts.note === 'string' ? opts.note : undefined,
      spa: opts.spa ? true : (opts['no-spa'] ? false : undefined),
      activate: opts['no-activate'] ? false : undefined,
      base64: Boolean(opts.base64),
    };
    let result;
    if (stat.isDirectory()) {
      const tmpZip = path.join(os.tmpdir(), `fd-pages-cli-${process.pid}-${Date.now()}.zip`);
      try {
        await buildStoredZip(target, tmpZip);
        const bytes = await fsp.readFile(tmpZip);
        result = await uploadWithFallback((o) => pages.uploadVersion(siteId, bytes, o), uploadOpts);
      } finally {
        await fsp.rm(tmpZip, { force: true }).catch(() => {});
      }
    } else if (/\.(html?|xhtml)$/i.test(target)) {
      const html = await fsp.readFile(target, 'utf8');
      result = await uploadWithFallback((o) => pages.uploadHtmlVersion(siteId, html, o), uploadOpts);
    } else {
      const bytes = await fsp.readFile(target);
      result = await uploadWithFallback((o) => pages.uploadVersion(siteId, bytes, o), uploadOpts);
    }
    if (wantsJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`uploaded v${result.version.version} to ${siteId} (${result.version.fileCount} files, ${result.version.totalBytes} bytes) activated=${Boolean(result.activated)}`);
    }
    return;
  }

  if (cmd === 'scan') {
    const siteId = positionals[1];
    if (!siteId) throw usageError('scan requires <siteId>');
    const data = await pages.scanSite(siteId);
    if (wantsJson) console.log(JSON.stringify(data, null, 2));
    else {
      console.log(`site=${siteId} scan=${data.scan?.status || data.site?.scanStatus || 'unknown'} findings=${(data.scan?.findings || data.site?.scanFindings || []).length}`);
      for (const f of data.scan?.findings || data.site?.scanFindings || []) console.log(`${f.severity || 'warn'} ${f.rule}: ${f.message}${f.file ? ` (${f.file})` : ''}`);
    }
    return;
  }

  if (cmd === 'domain') {
    const sub = positionals[1];
    if (sub === 'list') {
      const siteId = positionals[2];
      if (!siteId && !opts.all) throw usageError('domain list requires <siteId> or --all');
      const data = siteId ? await pages.listDomains(siteId) : await pages.listAllDomains();
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        for (const d of data.domains || []) {
          console.log(`${d.id}\t${d.hostname}\tsite=${d.siteId}\tstatus=${d.status}\turl=${d.url || '-'}\ttls=${d.tls?.status || '-'}\tactivation=${d.activationStatus || '-'}`);
        }
      }
      return;
    }
    if (sub === 'add') {
      const siteId = positionals[2];
      const hostname = positionals[3];
      if (!siteId || !hostname) throw usageError('domain add requires <siteId> <hostname>');
      const data = await pages.addDomain(siteId, hostname);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        const d = data.domain;
        console.log(`domain: ${d.id} ${d.hostname} status=${d.status} activation=${d.activationStatus || 'pending'}`);
        if (d.verification) {
          console.log(`verify TXT: ${d.verification.txtName} = ${d.verification.txtValue}`);
          console.log(`cname: ${d.verification.cnameName || d.hostname} -> ${d.verification.cnameTarget}`);
          if (Array.isArray(d.verification.edgeIps) && d.verification.edgeIps.length) {
            console.log(`edge A: ${d.verification.edgeIps.join(', ')}`);
          }
        }
        console.log(`next: fd-pages domain verify ${siteId} ${d.id}`);
      }
      return;
    }
    if (sub === 'verify') {
      const siteId = positionals[2];
      const domainId = positionals[3];
      if (!siteId || !domainId) throw usageError('domain verify requires <siteId> <domainId>');
      const data = await pages.verifyDomain(siteId, domainId);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`domain ${data.domain.hostname}: ${data.domain.status} tls=${data.domain.tls?.status || '-'}`);
      return;
    }
    if (sub === 'check') {
      const siteId = positionals[2];
      const domainId = positionals[3];
      if (!siteId || !domainId) throw usageError('domain check requires <siteId> <domainId>');
      const data = await pages.checkDomain(siteId, domainId);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        const d = data.domain || {};
        console.log(`domain ${d.hostname || domainId}: tls=${data.tlsStatus} ok=${data.ok ? 'true' : 'false'}${data.activated ? ' activated=true' : ''}`);
        for (const name of ['dnsA', 'dnsCname', 'httpsCertificate', 'httpsHost']) {
          const c = (data.checks || {})[name];
          if (!c) continue;
          console.log(`  ${name}: ${c.ok ? 'ok' : 'fail'} (${c.reason})${c.ok ? '' : ` - ${c.detail || ''}`}`);
        }
        if (data.checkedAt) console.log(`checkedAt: ${data.checkedAt}`);
      }
      if (data.ok !== true) process.exitCode = 2;
      return;
    }
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    if (sub === 'activate') {
      const siteId = positionals[2];
      const domainId = positionals[3];
      if (!siteId || !domainId) throw usageError('domain activate requires <siteId> <domainId>');
      const started = await pages.activateDomain(siteId, domainId);
      let view = null;
      if (started.activationStatus === 'active' || started.activationStatus === 'blocked') {
        const got = await pages.getDomain(siteId, domainId);
        view = got.domain || got;
      } else {
        let tries = 0;
        while (tries < 240) {
          await sleep(250);
          const got = await pages.getDomain(siteId, domainId);
          view = got.domain || got;
          if (view.activationStatus === 'active' || view.activationStatus === 'blocked') break;
          tries += 1;
        }
      }
      if (!view) view = started;
      if (wantsJson) {
        console.log(JSON.stringify(view, null, 2));
      } else {
        const blockers = Array.isArray(view.activationBlockers) && view.activationBlockers.length
          ? view.activationBlockers.join(',')
          : '-';
        console.log(`domain ${view.hostname || domainId}: activation=${view.activationStatus} tls=${view.tlsStatus} activated=${view.activated ? 'true' : 'false'} blockers=${blockers} updatedAt=${view.activationUpdatedAt || '-'}`);
      }
      if (view.activationStatus !== 'active') process.exitCode = 2;
      return;
    }
    if (sub === 'delete') {
      const siteId = positionals[2];
      const domainId = positionals[3];
      if (!siteId || !domainId) throw usageError('domain delete requires <siteId> <domainId>');
      const data = await pages.deleteDomain(siteId, domainId);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`deleted domain ${domainId}`);
      return;
    }
    throw usageError('domain requires list|add|verify|check|activate|delete');
  }

  if (cmd === 'manifest') {
    const siteId = positionals[1];
    if (!siteId) throw usageError('manifest requires <siteId>');
    const version = numberOpt(opts, 'version', 'version');
    const data = await pages.getSiteManifest(siteId, { version });
    if (wantsJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`site=${data.siteId} version=v${data.version} current=v${data.currentVersion} files=${data.fileCount} bytes=${data.totalBytes}`);
      console.log(`digest=${data.digest}`);
      for (const f of data.files) console.log(`${f.sha256}  ${f.size}\t${f.path}`);
    }
    return;
  }

  if (cmd === 'update') {
    const siteId = positionals[1];
    if (!siteId) throw usageError('update requires <siteId>');
    const patch = {};
    if (typeof opts.name === 'string') patch.name = opts.name;
    if (typeof opts.owner === 'string') patch.owner = opts.owner;
    if (typeof opts.project === 'string') patch.projectId = opts.project;
    if (typeof opts['project-id'] === 'string') patch.projectId = opts['project-id'];
    if (typeof opts.task === 'string') patch.taskId = opts.task;
    if (typeof opts['task-id'] === 'string') patch.taskId = opts['task-id'];
    if (typeof opts.source === 'string') patch.source = opts.source;
    if (opts.spa) patch.spa = true;
    if (opts['no-spa']) patch.spa = false;
    if (opts['allow-index']) patch.allowIndex = true;
    if (opts['no-allow-index']) patch.allowIndex = false;
    if (typeof opts['expires-at'] === 'string') {
      patch.expiresAt = opts['expires-at'].toLowerCase() === 'none' ? null : opts['expires-at'];
    }
    if (opts['max-versions'] !== undefined) {
      if (opts['max-versions'] === true) throw new Error('--max-versions requires an integer or none');
      const rawMax = String(opts['max-versions']).trim().toLowerCase();
      if (rawMax === '' || rawMax === 'none') patch.maxVersions = null;
      else {
        const maxVersions = numberOpt(opts, 'max-versions', 'max-versions');
        if (!Number.isInteger(maxVersions) || maxVersions < 1) throw new Error('--max-versions must be a positive integer or none');
        patch.maxVersions = maxVersions;
      }
    }
    if (typeof opts['redirects-file'] === 'string') {
      patch.redirects = await loadRuleArray(opts['redirects-file'], 'redirects');
    }
    if (typeof opts['headers-file'] === 'string') {
      patch.headers = await loadRuleArray(opts['headers-file'], 'headers');
    }
    if (opts['clear-tags']) patch.tags = [];
    else if (typeof opts.tags === 'string') patch.tags = opts.tags;
    const data = await pages.updateSite(siteId, patch);
    if (wantsJson) console.log(JSON.stringify(data, null, 2));
    else {
      console.log(`updated ${data.site.id} (${data.site.name}) status=${data.site.suspended ? 'suspended' : 'active'} expires=${data.site.expiresAt || 'never'} max_versions=${data.site.maxVersions ?? 'global'} spa=${data.site.spa} tags=${(data.site.tags || []).join(',') || '-'} redirects=${data.site.redirects.length} headers=${data.site.headers.length}`);
    }
    return;
  }

  if (cmd === 'suspend') {
    const siteId = positionals[1];
    if (!siteId) throw usageError('suspend requires <siteId>');
    const data = await pages.suspendSite(siteId, { reason: typeof opts.reason === 'string' ? opts.reason : undefined });
    if (wantsJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`suspended ${data.site.id} (${data.site.name}) reason=${data.site.suspendReason || '-'} at=${data.site.suspendedAt}`);
    return;
  }

  if (cmd === 'resume') {
    const siteId = positionals[1];
    if (!siteId) throw usageError('resume requires <siteId>');
    const data = await pages.resumeSite(siteId);
    if (wantsJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`resumed ${data.site.id} (${data.site.name})`);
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
    const version = numberOpt(opts, 'version', 'version');
    const data = await pages.cloneSite(siteId, {
      name: typeof opts.name === 'string' ? opts.name : undefined,
      version,
    });
    if (wantsJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`cloned ${siteId}@v${data.source.version} -> ${data.site.id} (${data.site.name})`);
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

  if (cmd === 'diff') {
    const [, siteId, fromRaw, toRaw] = positionals;
    if (!siteId || !fromRaw || !toRaw) throw usageError('diff requires <siteId> <fromVersion> <toVersion>');
    if (!/^\d+$/.test(fromRaw) || !/^\d+$/.test(toRaw) || Number(fromRaw) <= 0 || Number(toRaw) <= 0) {
      throw new Error('fromVersion and toVersion must be positive integers');
    }
    const data = await pages.diffVersions(siteId, { from: Number(fromRaw), to: Number(toRaw) });
    if (wantsJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`diff ${siteId} v${data.from.version} -> v${data.to.version}: +${data.summary.added} -${data.summary.removed} ~${data.summary.changed} =${data.summary.unchanged} delta=${data.summary.totalDeltaBytes} bytes`);
      for (const f of data.added) console.log(`+ ${f.path} (${f.bytes} bytes)`);
      for (const f of data.removed) console.log(`- ${f.path} (${f.bytes} bytes)`);
      for (const f of data.changed) console.log(`~ ${f.path} (${f.fromBytes} -> ${f.toBytes} bytes)`);
    }
    return;
  }

  if (cmd === 'analytics') {
    const options = {
      days: numberOpt(opts, 'days', 'days'),
      siteId: typeof opts.site === 'string' ? opts.site : undefined,
      shareId: typeof opts.share === 'string' ? opts.share : undefined,
      limit: numberOpt(opts, 'limit', 'limit'),
    };
    if (opts.csv) {
      const csv = await pages.exportAnalyticsCsv(options);
      if (typeof opts.out === 'string') {
        await fsp.writeFile(opts.out, csv);
        if (wantsJson) console.log(JSON.stringify({ file: opts.out, bytes: Buffer.byteLength(csv) }, null, 2));
        else console.log(`wrote ${opts.out} (${Buffer.byteLength(csv)} bytes)`);
      } else {
        process.stdout.write(csv);
      }
      return;
    }
    const data = await pages.getAnalyticsOverview(options);
    if (wantsJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`range=${data.range.from}..${data.range.to} views=${data.totals.views} uniqueVisitors=${data.totals.uniqueVisitors} downloads=${data.totals.downloads || 0}`);
      for (const day of data.daily) console.log(`daily ${day.day} views=${day.views} visitors=${day.visitors} downloads=${day.downloads || 0}`);
      for (const row of data.topPaths) console.log(`path ${row.path} views=${row.views}`);
      for (const row of data.topReferrers) console.log(`referrer ${row.referrer} views=${row.views}`);
    }
    return;
  }

  if (cmd === 'audit') {
    const options = {
      action: typeof opts.action === 'string' ? opts.action : undefined,
      subjectId: typeof opts.subject === 'string' ? opts.subject : undefined,
      from: typeof opts.from === 'string' ? opts.from : undefined,
      to: typeof opts.to === 'string' ? opts.to : undefined,
      limit: numberOpt(opts, 'limit', 'limit'),
      offset: numberOpt(opts, 'offset', 'offset'),
    };
    if (opts.csv) {
      const csv = await pages.exportAuditCsv(options);
      if (typeof opts.out === 'string') {
        await fsp.writeFile(opts.out, csv);
        if (wantsJson) console.log(JSON.stringify({ file: opts.out, bytes: Buffer.byteLength(csv) }, null, 2));
        else console.log(`wrote ${opts.out} (${Buffer.byteLength(csv)} bytes)`);
      } else {
        process.stdout.write(csv);
      }
      return;
    }
    const data = await pages.listAudit(options);
    if (wantsJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`total=${data.total} limit=${data.limit} offset=${data.offset}${data.from ? ` from=${data.from}` : ''}${data.to ? ` to=${data.to}` : ''}`);
      for (const e of data.events) {
        console.log(`${e.id}\t${e.at}\t${e.action}\t${e.subjectType}\t${e.subjectId}\t${JSON.stringify(e.detail || {})}`);
      }
    }
    return;
  }

  if (cmd === 'webhook') {
    const sub = positionals[1];
    if (sub === 'list' || !sub) {
      if (!sub) throw usageError('webhook requires list|create|update|delete|rotate-secret|test|deliveries|retry');
      const data = await pages.listWebhooks();
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        for (const w of data.webhooks) {
          console.log(`${w.id}\t${w.enabled ? 'enabled' : 'disabled'}\t${(w.events || []).join(',')}\t${w.url}\tsites=${(w.siteIds || []).join(',') || 'all'}\tsecretHint=${w.secretHint || '-'}`);
        }
      }
      return;
    }
    if (sub === 'create') {
      const url = positionals[2];
      if (!url) throw usageError('webhook create requires <url>');
      let events;
      if (typeof opts.events === 'string') {
        events = opts.events.trim() === '*' ? ['*'] : opts.events.split(',').map((s) => s.trim()).filter(Boolean);
      }
      const data = await pages.createWebhook({
        url,
        description: typeof opts.description === 'string' ? opts.description : undefined,
        events,
        enabled: opts.disabled ? false : undefined,
        secret: typeof opts.secret === 'string' ? opts.secret : undefined,
        siteIds: siteIdsOpt(opts),
      });
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        console.log(`webhook: ${data.webhook.id}`);
        console.log(`url: ${data.webhook.url}`);
        console.log(`events: ${(data.webhook.events || []).join(',')}`);
        console.log(`site_ids: ${(data.webhook.siteIds || []).join(',') || 'all'}`);
        console.log(`enabled: ${data.webhook.enabled}`);
        console.log(`secret: ${data.webhook.secret}  (shown once, save it now)`);
      }
      return;
    }
    if (sub === 'update') {
      const id = positionals[2];
      if (!id) throw usageError('webhook update requires <id>');
      const patch = {};
      if (typeof opts.url === 'string') patch.url = opts.url;
      if (typeof opts.description === 'string') patch.description = opts.description;
      if (typeof opts.events === 'string') {
        patch.events = opts.events.trim() === '*' ? ['*'] : opts.events.split(',').map((s) => s.trim()).filter(Boolean);
      }
      const siteIds = siteIdsOpt(opts);
      if (siteIds !== undefined) patch.siteIds = siteIds;
      if (opts.enable) patch.enabled = true;
      if (opts.disable) patch.enabled = false;
      const data = await pages.updateWebhook(id, patch);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`updated webhook ${data.webhook.id} enabled=${data.webhook.enabled} events=${data.webhook.events.join(',')} site_ids=${(data.webhook.siteIds || []).join(',') || 'all'}`);
      return;
    }
    if (sub === 'delete') {
      const id = positionals[2];
      if (!id) throw usageError('webhook delete requires <id>');
      const data = await pages.deleteWebhook(id);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`deleted webhook ${id}`);
      return;
    }
    if (sub === 'rotate-secret') {
      const id = positionals[2];
      if (!id) throw usageError('webhook rotate-secret requires <id>');
      const data = await pages.rotateWebhookSecret(id);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`webhook: ${data.webhook.id}\nsecret: ${data.webhook.secret}  (shown once, save it now)`);
      return;
    }
    if (sub === 'test') {
      const id = positionals[2];
      if (!id) throw usageError('webhook test requires <id>');
      const data = await pages.testWebhook(id);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`queued test delivery ${data.delivery.id} (${data.delivery.status})`);
      return;
    }
    if (sub === 'deliveries') {
      const id = positionals[2];
      if (!id) throw usageError('webhook deliveries requires <id>');
      const data = await pages.listWebhookDeliveries(id, { limit: numberOpt(opts, 'limit', 'limit') });
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        for (const d of data.deliveries) {
          console.log(`${d.id}\t${d.event}\t${d.status}\tattempts=${d.attempts}\tstatusCode=${d.lastStatusCode === null ? '-' : d.lastStatusCode}\t${d.lastError || ''}`);
        }
      }
      return;
    }
    if (sub === 'retry') {
      const [, , webhookId, deliveryId] = positionals;
      if (!webhookId || !deliveryId) throw usageError('webhook retry requires <webhookId> <deliveryId>');
      const data = await pages.retryWebhookDelivery(webhookId, deliveryId);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`queued retry ${data.delivery.id} (${data.delivery.status})`);
      return;
    }
    throw usageError('webhook requires list|create|update|delete|rotate-secret|test|deliveries|retry');
  }

  if (cmd === 'tokens') {
    const sub = positionals[1];
    if (sub === 'list' || !sub) {
      if (!sub) throw usageError('tokens requires list|create|get|rotate|revoke');
      const data = await pages.listApiTokens();
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        for (const t of data.tokens) {
          console.log(`${t.id}\t${t.name}\t${t.active ? 'active' : 'inactive'}\towner=${t.owner || '*'}\t${(t.scopes || []).join(',')}\t${t.hint || '-'}\texpires=${t.expiresAt || 'never'}\tlastUsed=${t.lastUsedAt || '-'}`);
        }
      }
      return;
    }
    if (sub === 'create') {
      const name = positionals[2];
      if (!name) throw usageError('tokens create requires <name>');
      if (typeof opts.scopes !== 'string' || !opts.scopes.trim()) throw usageError('tokens create requires --scopes');
      const data = await pages.createApiToken({
        name,
        scopes: opts.scopes,
        ttlHours: numberOpt(opts, 'ttl-hours', 'ttl-hours'),
        owner: typeof opts.owner === 'string' ? opts.owner : undefined,
      });
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        console.log(`token: ${data.token.id}`);
        console.log(`name: ${data.token.name}`);
        console.log(`owner: ${data.token.owner || '*'}`);
        console.log(`scopes: ${(data.token.scopes || []).join(',')}`);
        console.log(`secret: ${data.token.token}  (shown once, save it now)`);
        console.log(`expires: ${data.token.expiresAt || 'never'}`);
      }
      return;
    }
    if (sub === 'get') {
      const id = positionals[2];
      if (!id) throw usageError('tokens get requires <id>');
      const data = await pages.getApiToken(id);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`${data.token.id}\t${data.token.name}\t${data.token.active ? 'active' : 'inactive'}\t${(data.token.scopes || []).join(',')}\t${data.token.hint || '-'}`);
      return;
    }
    if (sub === 'rotate') {
      const id = positionals[2];
      if (!id) throw usageError('tokens rotate requires <id>');
      const data = await pages.rotateApiToken(id);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`token: ${data.token.id}\nsecret: ${data.token.token}  (shown once, save it now)`);
      return;
    }
    if (sub === 'revoke') {
      const id = positionals[2];
      if (!id) throw usageError('tokens revoke requires <id>');
      const data = await pages.revokeApiToken(id);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`revoked token ${id}${data.alreadyRevoked ? ' (already revoked)' : ''}`);
      return;
    }
    throw usageError('tokens requires list|create|get|rotate|revoke');
  }

  if (cmd === 'backup') {
    const sub = positionals[1];
    if (sub === 'export') {
      const siteId = positionals[2];
      const outFile = positionals[3];
      if (!siteId || !outFile) throw usageError('backup export requires <siteId> <out.zip>');
      const buf = await pages.exportSiteBackup(siteId);
      await fsp.writeFile(outFile, buf);
      const verified = await verifyBackupZip(outFile);
      const summary = {
        file: outFile,
        bytes: buf.length,
        siteId: verified.summary.siteId,
        name: verified.summary.siteName,
        currentVersion: verified.summary.currentVersion,
        versionCount: verified.summary.versionCount,
        fileCount: verified.summary.fileCount,
        totalBytes: verified.summary.totalBytes,
        digest: verified.summary.digest,
        verified: true,
        manifest: verified.manifest,
      };
      if (wantsJson) console.log(JSON.stringify(summary, null, 2));
      else {
        console.log(`wrote ${outFile} (${buf.length} bytes) verified=true`);
        console.log(`site=${summary.siteId} name=${summary.name} current=v${summary.currentVersion} versions=${summary.versionCount} files=${summary.fileCount} bytes=${summary.totalBytes}`);
        console.log(`digest=${summary.digest}`);
      }
      return;
    }
    if (sub === 'verify') {
      const file = positionals[2];
      if (!file) throw usageError('backup verify requires <file.zip>');
      const verified = await verifyBackupZip(file);
      const out = { file, verified: true, ...verified.summary, manifest: verified.manifest };
      if (wantsJson) console.log(JSON.stringify(out, null, 2));
      else {
        console.log(`verified=true file=${file} digest=${verified.summary.digest}`);
        console.log(`site=${verified.summary.siteId} name=${verified.summary.siteName} current=v${verified.summary.currentVersion} versions=${verified.summary.versionCount} files=${verified.summary.fileCount} bytes=${verified.summary.totalBytes}`);
      }
      return;
    }
    if (sub === 'restore') {
      const file = positionals[2];
      if (!file) throw usageError('backup restore requires <file.zip>');
      const zip = await fsp.readFile(file);
      const data = await pages.restoreSiteBackup(zip, {
        name: typeof opts.name === 'string' ? opts.name : undefined,
        rename: opts.rename === true,
        owner: typeof opts.owner === 'string' ? opts.owner : undefined,
      });
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        console.log(`restored ${data.site.id} (${data.site.name}, v${data.site.currentVersion}${data.restored?.renamed ? ', renamed' : ''}) from ${data.restored?.sourceSiteId || 'backup'} digest=${data.restored?.digest || ''}`);
      }
      return;
    }
    throw usageError('backup requires export|verify|restore');
  }

  if (cmd === 'quotas') {
    const sub = positionals[1];
    if (sub === 'list' || !sub) {
      if (!sub) throw usageError('quotas requires list|get|set|delete');
      const data = await pages.listOwnerQuotas();
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else {
        for (const q of data.quotas) {
          console.log(`${q.owner}\tsites=${q.maxSites === null ? 'unlimited' : q.maxSites}(${q.usage.sites})\tbytes=${q.maxTotalBytes === null ? 'unlimited' : q.maxTotalBytes}(${q.usage.bytes})\tshares=${q.maxShares === null ? 'unlimited' : q.maxShares}(${q.usage.activeShares}/${q.usage.shares})`);
        }
      }
      return;
    }
    if (sub === 'get') {
      const owner = positionals[2];
      if (!owner) throw usageError('quotas get requires <owner>');
      const data = await pages.getOwnerQuota(owner);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`${owner}\tquota=${JSON.stringify(data.quota)}\tusage=${JSON.stringify(data.usage)}`);
      return;
    }
    if (sub === 'set') {
      const owner = positionals[2];
      if (!owner) throw usageError('quotas set requires <owner>');
      const quota = {};
      const readQuota = (key, field) => {
        if (opts[key] === undefined) return;
        if (opts[key] === 'none' || opts[key] === 'null') { quota[field] = null; return; }
        quota[field] = numberOpt(opts, key, key);
      };
      readQuota('max-sites', 'maxSites');
      readQuota('max-bytes', 'maxTotalBytes');
      readQuota('max-shares', 'maxShares');
      if (Object.keys(quota).length === 0) throw usageError('quotas set requires at least one of --max-sites, --max-bytes, --max-shares');
      const data = await pages.setOwnerQuota(owner, quota);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`set quota for ${owner}: ${JSON.stringify(data.quota)}`);
      return;
    }
    if (sub === 'delete') {
      const owner = positionals[2];
      if (!owner) throw usageError('quotas delete requires <owner>');
      const data = await pages.deleteOwnerQuota(owner);
      if (wantsJson) console.log(JSON.stringify(data, null, 2));
      else console.log(`deleted quota for ${owner}${data.deleted ? '' : ' (not found)'}`);
      return;
    }
    throw usageError('quotas requires list|get|set|delete');
  }

  throw usageError(`unknown command: ${cmd}`);
}

try {
  await main();
} catch (err) {
  if (err instanceof PagesApiError) {
    console.error(`error: ${err.code} (HTTP ${err.status}) ${err.message}`);
  } else if (err && typeof err.code === 'string' && err.code) {
    console.error(`error: ${err.code} ${err.message || ''}`.trim());
  } else {
    console.error(`error: ${err?.message || String(err)}`);
  }
  process.exit(1);
}