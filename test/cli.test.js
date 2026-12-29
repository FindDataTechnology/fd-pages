import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startTestServer, TEST_TOKEN } from './helpers.js';
import { verifyWebhookSignature } from '../sdk/fd-pages-client.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const binPath = path.resolve(here, '..', 'bin', 'fd-pages.js');

const execFileAsync = promisify(execFile);

async function runCli(args, env, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [binPath, ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return { status: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('fd-pages CLI publishes html/directory, lists, rotates, clones, exports, QR and deletes', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-cli-test-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = {
    FD_PAGES_URL: baseUrl,
    FD_PAGES_PUBLIC_URL: baseUrl,
    PAGES_API_TOKEN: TEST_TOKEN,
  };

  let r = await runCli(['--version'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '0.17.0');

  r = await runCli(['meta', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const meta = JSON.parse(r.stdout);
  assert.equal(meta.version, '0.17.0');
  assert.ok(meta.capabilities.includes('upload.html'));

  const htmlPath = path.join(tmp, 'landing.html');
  await fsp.writeFile(htmlPath, '<html><body><h1>cli landing</h1></body></html>', 'utf8');
  r = await runCli([
    'publish', htmlPath, '--name', 'cli-html', '--slug', 'cli-html-demo',
    '--ttl-hours', '24', '--label', 'CLI HTML', '--owner', 'cli-owner', '--json',
  ], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const htmlPub = JSON.parse(r.stdout);
  assert.equal(htmlPub.site.name, 'cli-html');
  assert.equal(htmlPub.share.slug, 'cli-html-demo');
  assert.equal(htmlPub.site.fileCount, 1);
  let page = await fetch(`${baseUrl}/p/cli-html-demo/`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('cli landing'));

  const dirPath = path.join(tmp, 'dist');
  await fsp.mkdir(dirPath, { recursive: true });
  await fsp.writeFile(path.join(dirPath, 'index.html'), '<html><head><link rel="stylesheet" href="/app.css"></head><body><h1>cli dist</h1></body></html>');
  await fsp.writeFile(path.join(dirPath, 'app.css'), 'h1 { color: #333; }');
  r = await runCli(['publish', dirPath, '--name', 'cli-dist', '--slug', 'cli-dist-demo', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const distPub = JSON.parse(r.stdout);
  assert.equal(distPub.site.name, 'cli-dist');
  assert.equal(distPub.site.fileCount, 2);
  page = await fetch(`${baseUrl}/p/cli-dist-demo/`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('cli dist'));
  assert.equal((await fetch(`${baseUrl}/p/cli-dist-demo/app.css`)).status, 200);

  // Directory publish default share URL uses slug when given.
  assert.equal(distPub.share.url, 'https://pages.finddatatech.cloud/p/cli-dist-demo/');

  r = await runCli(['sites', '--q', 'cli-html', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const sites = JSON.parse(r.stdout);
  assert.equal(sites.total, 1);
  assert.equal(sites.sites[0].id, htmlPub.site.id);

  r = await runCli(['shares', '--q', 'cli-dist-demo', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const shares = JSON.parse(r.stdout);
  assert.equal(shares.total, 1);
  assert.equal(shares.shares[0].id, distPub.share.id);

  r = await runCli(['rotate', distPub.site.id, distPub.share.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const rotated = JSON.parse(r.stdout);
  assert.notEqual(rotated.share.token, distPub.share.token);
  assert.equal(rotated.share.slug, 'cli-dist-demo');
  assert.equal((await fetch(`${baseUrl}/p/${distPub.share.token}/`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/p/cli-dist-demo/`)).status, 200);

  const qrFile = path.join(tmp, 'qr.svg');
  r = await runCli(['qr', 'cli-html-demo', '--size', '120', '--out', qrFile, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const qrOut = JSON.parse(r.stdout);
  assert.equal(qrOut.file, qrFile);
  const svg = await fsp.readFile(qrFile, 'utf8');
  assert.ok(svg.includes('<svg'));
  assert.match(svg, /width="120"/);

  r = await runCli(['clone', htmlPub.site.id, '--name', 'cli-clone', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const cloned = JSON.parse(r.stdout);
  assert.equal(cloned.site.name, 'cli-clone');
  assert.notEqual(cloned.site.id, htmlPub.site.id);

  const exportFile = path.join(tmp, 'clone.zip');
  r = await runCli(['export', cloned.site.id, exportFile, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const exported = await fsp.readFile(exportFile);
  assert.ok(exported.length > 50);
  assert.equal(exported.subarray(0, 2).toString(), 'PK');

  r = await runCli(['delete', cloned.site.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);

  r = await runCli(['revoke', htmlPub.site.id, htmlPub.share.id], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  r = await runCli(['delete', htmlPub.site.id], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  r = await runCli(['delete', distPub.site.id], env, tmp);
  assert.equal(r.status, 0, r.stderr);

  r = await runCli(['publish'], env, tmp);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /publish requires/);
});
test('fd-pages CLI v0.7: preview, expiry update, QR PNG, deploy tokens and token deploy', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-cli-v7-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = {
    FD_PAGES_URL: baseUrl,
    FD_PAGES_PUBLIC_URL: baseUrl,
    PAGES_API_TOKEN: TEST_TOKEN,
  };

  const htmlPath = path.join(tmp, 'v7.html');
  await fsp.writeFile(htmlPath, '<html><head></head><body><h1>cli v7</h1></body></html>', 'utf8');
  const future = new Date(Date.now() + 3600 * 1000).toISOString();
  let r = await runCli([
    'publish', htmlPath, '--name', 'cli-v7', '--slug', 'cli-v7-demo', '--ttl-hours', '24',
    '--title', 'CLI 标题', '--description', 'CLI 描述', '--expires-at', future, '--json',
  ], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const pub = JSON.parse(r.stdout);
  assert.equal(pub.share.title, 'CLI 标题');
  assert.equal(pub.share.description, 'CLI 描述');
  assert.equal(pub.site.expiresAt, future);
  const page = await (await fetch(`${baseUrl}/p/cli-v7-demo/`)).text();
  assert.ok(page.includes('property="og:title" content="CLI 标题"'));

  const qrPng = path.join(tmp, 'qr.png');
  r = await runCli(['qr', 'cli-v7-demo', '--format', 'png', '--size', '144', '--out', qrPng, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const qrOut = JSON.parse(r.stdout);
  assert.equal(qrOut.format, 'png');
  const png = await fsp.readFile(qrPng);
  assert.deepEqual(png.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  r = await runCli(['update', pub.site.id, '--expires-at', 'none', '--no-spa', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const updated = JSON.parse(r.stdout);
  assert.equal(updated.site.expiresAt, null);
  assert.equal(updated.site.spa, false);

  r = await runCli(['deploy-token', 'create', pub.site.id, '--label', 'ci', '--ttl-hours', '24', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const tok = JSON.parse(r.stdout).deployToken;
  assert.match(tok.token, /^fdp_/);
  assert.ok(tok.deployUrl.endsWith(`/deploy/${tok.token}`));

  r = await runCli(['deploy-token', 'list', pub.site.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const list = JSON.parse(r.stdout);
  assert.equal(list.deployTokens.length, 1);
  assert.equal(list.deployTokens[0].token, undefined);

  // deploy command must work without PAGES_API_TOKEN.
  const envNoAuth = { FD_PAGES_URL: baseUrl, FD_PAGES_PUBLIC_URL: baseUrl };
  r = await runCli(['deploy', tok.token, htmlPath, '--note', 'cli deploy', '--spa', '--json'], envNoAuth, tmp);
  assert.equal(r.status, 0, r.stderr);
  const deployed = JSON.parse(r.stdout);
  assert.equal(deployed.site.currentVersion, 2);
  assert.equal(deployed.site.spa, true);
  assert.equal(deployed.version.note, 'cli deploy');

  r = await runCli(['deploy-token', 'revoke', pub.site.id, tok.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).deployToken.revokedAt);
  r = await runCli(['deploy', tok.token, htmlPath], envNoAuth, tmp);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /invalid_deploy_token/);
});

test('fd-pages CLI v0.8: preflight, rules files, analytics CSV and version diff', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-cli-v8-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = {
    FD_PAGES_URL: baseUrl,
    FD_PAGES_PUBLIC_URL: baseUrl,
    PAGES_API_TOKEN: TEST_TOKEN,
  };

  const checkDir = path.join(tmp, 'check');
  await fsp.mkdir(checkDir, { recursive: true });
  await fsp.writeFile(path.join(checkDir, 'index.html'), '<html><head><link rel="stylesheet" href="/app.css"></head><body><img src="missing.png"><h1>cli v8</h1></body></html>');
  await fsp.writeFile(path.join(checkDir, 'app.css'), 'body { margin: 0; }');
  let r = await runCli(['preflight', checkDir, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const preflight = JSON.parse(r.stdout);
  assert.equal(preflight.ok, true);
  assert.equal(preflight.summary.brokenLinks, 1);
  assert.equal(preflight.summary.rootRelativeRefs, 1);
  r = await runCli(['preflight', checkDir, '--strict'], env, tmp);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /ok=false strict=true/);

  const dirPath = path.join(tmp, 'dist');
  await fsp.mkdir(dirPath, { recursive: true });
  await fsp.writeFile(path.join(dirPath, 'index.html'), '<html><body><h1>cli v8 dist</h1></body></html>');
  await fsp.writeFile(path.join(dirPath, 'app.css'), 'body { color: #111; }');
  r = await runCli(['publish', dirPath, '--name', 'cli-v8', '--slug', 'cli-v8-demo', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const pub = JSON.parse(r.stdout);

  const redirectsFile = path.join(tmp, 'redirects.json');
  const headersFile = path.join(tmp, 'headers.json');
  await fsp.writeFile(redirectsFile, JSON.stringify({
    redirects: [{ from: '/old/*', to: '/new/:splat', status: 301 }],
  }));
  await fsp.writeFile(headersFile, JSON.stringify([
    { source: '/*', headers: { 'X-Frame-Options': 'DENY' } },
  ]));
  r = await runCli([
    'update', pub.site.id, '--redirects-file', redirectsFile, '--headers-file', headersFile, '--json',
  ], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const updated = JSON.parse(r.stdout);
  assert.equal(updated.site.redirects[0].from, '/old/*');
  assert.equal(updated.site.headers[0].headers['X-Frame-Options'], 'DENY');
  let res = await fetch(`${baseUrl}/p/cli-v8-demo/old/a/b`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/p/cli-v8-demo/new/a/b`);
  res = await fetch(`${baseUrl}/p/cli-v8-demo/`);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');

  // Traffic analytics overview and CSV export.
  await fetch(`${baseUrl}/p/cli-v8-demo/`, { headers: { 'User-Agent': 'cli-visitor-a' } });
  await fetch(`${baseUrl}/p/cli-v8-demo/`, { headers: { 'User-Agent': 'cli-visitor-b' } });
  r = await runCli(['analytics', '--days', '7', '--site', pub.site.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const overview = JSON.parse(r.stdout);
  assert.equal(overview.totals.views, 3);
  assert.equal(overview.totals.uniqueVisitors, 3);
  assert.ok(overview.topPaths.some((p) => p.path === '/' && p.views === 3));

  const csvOut = path.join(tmp, 'analytics.csv');
  r = await runCli(['analytics', '--days', '7', '--site', pub.site.id, '--csv', '--out', csvOut, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const csvMeta = JSON.parse(r.stdout);
  assert.equal(csvMeta.file, csvOut);
  const csv = await fsp.readFile(csvOut, 'utf8');
  assert.ok(csv.includes('summary,'));
  assert.ok(csv.includes(',views,3'));

  // Deploy v2 through a deploy token, then diff v1 -> v2 via CLI.
  r = await runCli(['deploy-token', 'create', pub.site.id, '--label', 'cli-diff', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const token = JSON.parse(r.stdout).deployToken.token;
  const v2Html = path.join(tmp, 'v2.html');
  await fsp.writeFile(v2Html, '<html><body><h1>cli v8 v2</h1></body></html>');
  const envNoAuth = { FD_PAGES_URL: baseUrl, FD_PAGES_PUBLIC_URL: baseUrl };
  r = await runCli(['deploy', token, v2Html, '--note', 'cli v2', '--json'], envNoAuth, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).site.currentVersion, 2);

  r = await runCli(['diff', pub.site.id, '1', '2', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const diff = JSON.parse(r.stdout);
  assert.equal(diff.summary.changed, 1);
  assert.equal(diff.summary.removed, 1);
  assert.equal(diff.summary.added, 0);
  assert.deepEqual(diff.changed.map((f) => f.path), ['index.html']);
  assert.deepEqual(diff.removed.map((f) => f.path), ['app.css']);
});

test('fd-pages CLI v0.9: tags, audit CSV and webhook commands', async (t) => {
  const { baseUrl, app } = await startTestServer(t, { webhookIntervalMs: 0 });
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-cli-v9-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = {
    FD_PAGES_URL: baseUrl,
    FD_PAGES_PUBLIC_URL: baseUrl,
    PAGES_API_TOKEN: TEST_TOKEN,
  };
  const received = [];
  const receiver = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        headers: { ...req.headers },
        rawBody: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => receiver.close(resolve)); });
  const hookUrl = `http://127.0.0.1:${receiver.address().port}/hook`;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const htmlPath = path.join(tmp, 'v9.html');
  await fsp.writeFile(htmlPath, '<html><body><h1>cli v9</h1></body></html>', 'utf8');
  let r = await runCli(['publish', htmlPath, '--name', 'cli-v9', '--slug', 'cli-v9-demo', '--tags', 'ERP,Demo,erp', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const pub = JSON.parse(r.stdout);
  assert.deepEqual(pub.site.tags, ['erp', 'demo']);

  r = await runCli(['sites', '--tag', 'ERP', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const tagged = JSON.parse(r.stdout);
  assert.equal(tagged.tag, 'erp');
  assert.equal(tagged.total, 1);
  assert.deepEqual(tagged.sites[0].tags, ['erp', 'demo']);

  r = await runCli(['update', pub.site.id, '--tags', '店铺,新标签', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).site.tags, ['店铺', '新标签']);
  r = await runCli(['update', pub.site.id, '--clear-tags', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).site.tags, []);

  // Webhook create -> secret returned once; list hides secret.
  r = await runCli(['webhook', 'create', hookUrl, '--description', 'cli hook', '--events', 'site.created,webhook.test', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const created = JSON.parse(r.stdout);
  const wh = created.webhook;
  assert.equal(wh.url, hookUrl);
  assert.deepEqual(wh.events, ['site.created', 'webhook.test']);
  assert.ok(wh.secret.startsWith('whsec_'));
  r = await runCli(['webhook', 'list', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const listed = JSON.parse(r.stdout);
  assert.equal(listed.webhooks.length, 1);
  assert.equal(listed.webhooks[0].secret, undefined);

  // Test event via CLI; flush the in-process worker and verify HMAC signature.
  r = await runCli(['webhook', 'test', wh.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const testDelivery = JSON.parse(r.stdout).delivery;
  assert.equal(testDelivery.event, 'webhook.test');
  await app.webhooks.flush();
  await sleep(15);
  await app.webhooks.flush();
  assert.equal(received.length, 1);
  const req = received[0];
  assert.equal(req.headers['x-fd-pages-event'], 'webhook.test');
  assert.equal(req.headers['x-fd-pages-delivery'], testDelivery.id);
  assert.equal(verifyWebhookSignature(wh.secret, req.headers['x-fd-pages-timestamp'], req.rawBody, req.headers['x-fd-pages-signature']), true);

  r = await runCli(['webhook', 'deliveries', wh.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const deliveries = JSON.parse(r.stdout).deliveries;
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].status, 'success');

  // Publishing triggers site.created for the subscribed event.
  r = await runCli(['publish', htmlPath, '--name', 'cli-v9-second', '--slug', 'cli-v9-second', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const second = JSON.parse(r.stdout);
  await app.webhooks.flush();
  await sleep(15);
  await app.webhooks.flush();
  assert.equal(received.length, 2);
  assert.equal(received[1].headers['x-fd-pages-event'], 'site.created');
  assert.equal(JSON.parse(received[1].rawBody).data.site.id, second.site.id);

  // Update/disable/enable/rotate-secret/delete via CLI.
  r = await runCli(['webhook', 'update', wh.id, '--disable', '--description', 'paused', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).webhook.enabled, false);
  assert.equal(JSON.parse(r.stdout).webhook.description, 'paused');
  r = await runCli(['webhook', 'update', wh.id, '--enable', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).webhook.enabled, true);
  r = await runCli(['webhook', 'rotate-secret', wh.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const rotated = JSON.parse(r.stdout).webhook;
  assert.notEqual(rotated.secret, wh.secret);
  assert.ok(rotated.secret.startsWith('whsec_'));

  // Audit CSV export via CLI, filtered by action.
  const auditFile = path.join(tmp, 'audit.csv');
  r = await runCli(['audit', '--action', 'webhook.create', '--csv', '--out', auditFile, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).file, auditFile);
  const auditCsv = await fsp.readFile(auditFile, 'utf8');
  assert.ok(auditCsv.startsWith('id,at,action,subject_type,subject_id,detail\n'));
  assert.ok(auditCsv.includes('webhook.create'));
  assert.ok(auditCsv.includes(wh.id));
  r = await runCli(['audit', '--action', 'webhook.create', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).events.length, 1);

  r = await runCli(['webhook', 'delete', wh.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);
  r = await runCli(['webhook', 'delete', wh.id], env, tmp);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /webhook_not_found/);
});

test('fd-pages CLI v0.10: sites CSV, scoped tokens and owner quotas', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-cli-v10-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = {
    FD_PAGES_URL: baseUrl,
    FD_PAGES_PUBLIC_URL: baseUrl,
    PAGES_API_TOKEN: TEST_TOKEN,
  };
  const htmlPath = path.join(tmp, 'v10.html');
  await fsp.writeFile(htmlPath, '<html><body><h1>cli v10</h1></body></html>', 'utf8');
  let r = await runCli(['publish', htmlPath, '--name', 'cli-v10', '--owner', 'team-cli', '--tags', 'CLI', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const pub = JSON.parse(r.stdout);
  assert.equal(pub.site.owner, 'team-cli');

  const sitesCsvFile = path.join(tmp, 'sites.csv');
  r = await runCli(['sites', '--owner', 'team-cli', '--csv', '--out', sitesCsvFile, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).file, sitesCsvFile);
  const sitesCsv = await fsp.readFile(sitesCsvFile, 'utf8');
  assert.ok(sitesCsv.startsWith('id,name,owner,project_id,task_id,source,tags,'));
  assert.ok(sitesCsv.includes(pub.site.id));
  assert.ok(sitesCsv.includes('team-cli'));
  assert.ok(sitesCsv.includes('cli'));

  // Tokens: create -> list hides secret -> get -> rotate -> revoke.
  r = await runCli(['tokens', 'create', 'ci-reader', '--scopes', 'sites:read', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const created = JSON.parse(r.stdout).token;
  assert.match(created.token, /^fda_/);
  assert.deepEqual(created.scopes, ['sites:read']);
  r = await runCli(['tokens', 'list', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const tokenList = JSON.parse(r.stdout).tokens;
  assert.equal(tokenList.length, 1);
  assert.equal(tokenList[0].token, undefined);
  r = await runCli(['tokens', 'get', created.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).token.id, created.id);

  // Scoped token can list sites through the CLI but cannot create one.
  const scopedEnv = { FD_PAGES_URL: baseUrl, PAGES_API_TOKEN: created.token };
  r = await runCli(['sites', '--json'], scopedEnv, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).total, 1);
  r = await runCli(['publish', htmlPath, '--name', 'blocked', '--json'], scopedEnv, tmp);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /forbidden/);

  r = await runCli(['tokens', 'rotate', created.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const rotated = JSON.parse(r.stdout).token;
  assert.notEqual(rotated.token, created.token);
  r = await runCli(['sites', '--json'], { FD_PAGES_URL: baseUrl, PAGES_API_TOKEN: created.token }, tmp);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /unauthorized/);
  r = await runCli(['sites', '--json'], { FD_PAGES_URL: baseUrl, PAGES_API_TOKEN: rotated.token }, tmp);
  assert.equal(r.status, 0, r.stderr);
  r = await runCli(['tokens', 'revoke', created.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).alreadyRevoked, false);
  r = await runCli(['tokens', 'revoke', created.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).alreadyRevoked, true);
  r = await runCli(['tokens', 'rotate', created.id], env, tmp);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /token_revoked/);

  // Quotas: partial update preserves untouched limits; delete is idempotent.
  r = await runCli(['quotas', 'set', 'team-cli', '--max-sites', '1', '--max-shares', '2', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  let quota = JSON.parse(r.stdout).quota;
  assert.equal(quota.maxSites, 1);
  assert.equal(quota.maxShares, 2);
  assert.equal(quota.maxTotalBytes, null);
  r = await runCli(['quotas', 'set', 'team-cli', '--max-sites', '2', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  quota = JSON.parse(r.stdout).quota;
  assert.equal(quota.maxSites, 2);
  assert.equal(quota.maxShares, 2);
  r = await runCli(['quotas', 'get', 'team-cli', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).usage.sites, 1);
  r = await runCli(['quotas', 'list', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).quotas.length, 1);

  r = await runCli(['quotas', 'set', 'team-cli', '--max-sites', '1', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  r = await runCli(['publish', htmlPath, '--name', 'over-quota', '--owner', 'team-cli', '--json'], env, tmp);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /quota_exceeded/);

  r = await runCli(['quotas', 'delete', 'team-cli', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).deleted, true);
  r = await runCli(['quotas', 'delete', 'team-cli', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).deleted, false);
});

test('fd-pages CLI v0.11: draft version upload, manifest, suspend/resume, clone from version and versioned export', async (t) => {
  const { baseUrl } = await startTestServer(t);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-cli-v11-test-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = {
    FD_PAGES_URL: baseUrl,
    FD_PAGES_PUBLIC_URL: baseUrl,
    PAGES_API_TOKEN: TEST_TOKEN,
  };

  const htmlV1 = path.join(tmp, 'v1.html');
  const htmlV2 = path.join(tmp, 'v2.html');
  await fsp.writeFile(htmlV1, '<html><body><h1>cli v1</h1></body></html>', 'utf8');
  await fsp.writeFile(htmlV2, '<html><body><h1>cli v2</h1></body></html>', 'utf8');

  let r = await runCli(['publish', htmlV1, '--name', 'cli-v11', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const pub = JSON.parse(r.stdout);
  const siteId = pub.site.id;
  const pageUrl = `${baseUrl}/p/${pub.share.token}/`;

  r = await runCli(['version', 'upload', siteId, htmlV2, '--no-activate', '--spa', '--note', 'cli draft', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const draft = JSON.parse(r.stdout);
  assert.equal(draft.activated, false);
  assert.equal(draft.version.version, 2);
  assert.equal(draft.version.isCurrent, false);
  assert.equal(draft.version.spa, true);
  assert.equal(draft.site.currentVersion, 1);
  assert.ok((await (await fetch(pageUrl)).text()).includes('cli v1'));

  r = await runCli(['manifest', siteId, '--version', '2', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const manifest = JSON.parse(r.stdout);
  assert.equal(manifest.version, 2);
  assert.equal(manifest.fileCount, 1);
  assert.match(manifest.digest, /^[0-9a-f]{64}$/);
  assert.equal(manifest.files[0].path, 'index.html');

  r = await runCli(['suspend', siteId, '--reason', 'cli maintenance', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).site.suspended, true);
  assert.equal((await fetch(pageUrl)).status, 410);

  r = await runCli(['sites', '--suspended', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).total, 1);
  r = await runCli(['sites', '--active', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).total, 0);

  r = await runCli(['resume', siteId, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).site.suspended, false);
  assert.ok((await (await fetch(pageUrl)).text()).includes('cli v1'));

  r = await runCli(['clone', siteId, '--version', '2', '--name', 'cli-clone-v2', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const cloned = JSON.parse(r.stdout);
  assert.equal(cloned.source.version, 2);
  assert.equal(cloned.site.name, 'cli-clone-v2');
  assert.equal(cloned.site.currentVersion, 1);
  r = await runCli(['manifest', cloned.site.id, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).digest, manifest.digest);

  const outZip = path.join(tmp, 'v2.zip');
  r = await runCli(['export', siteId, outZip, '--version', '2', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).version, 2);
  const zipBuf = await fsp.readFile(outZip);
  assert.equal(zipBuf.subarray(0, 2).toString(), 'PK');

  r = await runCli(['version'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '0.17.0');
});

test('fd-pages CLI v0.12: share create/update policy flags and share CSV export', async (t) => {
  const { baseUrl } = await startTestServer(t, { trustProxy: true });
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-cli-v12-test-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = {
    FD_PAGES_URL: baseUrl,
    FD_PAGES_PUBLIC_URL: baseUrl,
    PAGES_API_TOKEN: TEST_TOKEN,
  };

  const htmlV1 = path.join(tmp, 'v1.html');
  const htmlV2 = path.join(tmp, 'v2.html');
  const htmlV3 = path.join(tmp, 'v3.html');
  await fsp.writeFile(htmlV1, '<html><body><h1>cli policy v1</h1></body></html>', 'utf8');
  await fsp.writeFile(htmlV2, '<html><body><h1>cli policy v2</h1></body></html>', 'utf8');
  await fsp.writeFile(htmlV3, '<html><body><h1>cli policy v3</h1></body></html>', 'utf8');

  let r = await runCli(['publish', htmlV1, '--name', 'cli-v12', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const pub = JSON.parse(r.stdout);
  const siteId = pub.site.id;

  r = await runCli(['version', 'upload', siteId, htmlV2, '--note', 'cli v2', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);

  r = await runCli([
    'share', 'create', siteId,
    '--pinned-version', '1',
    '--allowed-cidrs', '203.0.113.0/24,198.51.100.7',
    '--label', 'cli policy',
    '--slug', 'cli-policy-share',
    '--title', 'CLI policy preview',
    '--max-views', '9',
    '--json',
  ], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const created = JSON.parse(r.stdout).share;
  assert.equal(created.pinnedVersion, 1);
  assert.deepEqual(created.allowedCidrs, ['203.0.113.0/24', '198.51.100.7/32']);
  assert.equal(created.slug, 'cli-policy-share');
  assert.equal(created.maxViews, 9);

  let page = await fetch(`${baseUrl}/p/cli-policy-share/`, { headers: { 'X-Forwarded-For': '203.0.113.50' } });
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('cli policy v1'));
  page = await fetch(`${baseUrl}/p/cli-policy-share/`, { headers: { 'X-Forwarded-For': '203.0.114.50' } });
  assert.equal(page.status, 403);

  const csvOut = path.join(tmp, 'shares.csv');
  r = await runCli(['shares', '--status', 'active', '--q', 'cli-policy-share', '--csv', '--out', csvOut], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const csv = await fsp.readFile(csvOut, 'utf8');
  const csvLines = csv.trimEnd().split('\n');
  assert.equal(csvLines[0], 'id,site_id,site_name,owner,project_id,task_id,source,slug,label,title,status,url,created_at,expires_at,revoked_at,view_count,max_views,has_access_code,allowed_cidrs,pinned_version,starts_at,banner_text,allow_download,download_count,max_downloads,remaining_downloads');
  assert.equal(csvLines.length, 2);
  assert.ok(csvLines[1].includes('cli-policy-share'));
  assert.ok(csvLines[1].includes(',cli policy,'));
  assert.ok(csvLines[1].includes('203.0.113.0/24;198.51.100.7/32'));
  assert.ok(csvLines[1].endsWith(',1,,,false,0,,'));
  assert.ok(csvLines[1].includes('/p/cli-policy-share/'));

  r = await runCli(['shares', '--q', 'cli-policy-share', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const listed = JSON.parse(r.stdout).shares[0];
  assert.equal(listed.pinnedVersion, 1);
  assert.equal(listed.allowedCidrs.length, 2);

  r = await runCli(['share', 'update', siteId, created.id, '--pinned-version', '2', '--allowed-cidrs', 'none', '--label', 'updated policy', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const updated = JSON.parse(r.stdout).share;
  assert.equal(updated.pinnedVersion, 2);
  assert.deepEqual(updated.allowedCidrs, []);
  assert.equal(updated.label, 'updated policy');
  page = await fetch(`${baseUrl}/p/cli-policy-share/`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('cli policy v2'));

  r = await runCli(['share', 'update', siteId, created.id, '--version', 'none', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).share.pinnedVersion, null);
  await runCli(['version', 'upload', siteId, htmlV3, '--note', 'cli v3', '--json'], env, tmp);
  page = await fetch(`${baseUrl}/p/cli-policy-share/`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('cli policy v3'));

  r = await runCli(['share', 'update', siteId, created.id, '--pinned-version', 'abc'], env, tmp);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /pinned-version/);

  r = await runCli(['delete', siteId], env, tmp);
  assert.equal(r.status, 0, r.stderr);
});

test('fd-pages CLI v0.13: schedule/banner shares, site max-versions, audit range/offset and webhook site filter', async (t) => {
  const { baseUrl } = await startTestServer(t, { trustProxy: true });
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fd-pages-cli-v13-test-'));
  t.after(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });
  const env = {
    FD_PAGES_URL: baseUrl,
    FD_PAGES_PUBLIC_URL: baseUrl,
    PAGES_API_TOKEN: TEST_TOKEN,
  };

  const htmlPath = path.join(tmp, 'v13.html');
  await fsp.writeFile(htmlPath, '<html><body><h1>cli v13 page</h1></body></html>', 'utf8');
  let r = await runCli(['publish', htmlPath, '--name', 'cli-v13-site', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const pub = JSON.parse(r.stdout);
  const siteId = pub.site.id;

  r = await runCli([
    'share', 'create', siteId, '--label', 'cli-sched',
    '--starts-at', new Date(Date.now() + 3600 * 1000).toISOString(),
    '--banner-text', 'CLI Review Banner', '--json',
  ], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const sched = JSON.parse(r.stdout).share;
  assert.equal(sched.status, 'scheduled');
  assert.ok(sched.startsAt);
  assert.equal(sched.bannerText, 'CLI Review Banner');
  assert.equal((await fetch(`${baseUrl}/p/${sched.token}/`)).status, 404);

  r = await runCli(['shares', '--status', 'scheduled', '--q', 'cli-v13-site', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const schedList = JSON.parse(r.stdout);
  assert.equal(schedList.total, 1);
  assert.equal(schedList.shares[0].id, sched.id);

  r = await runCli(['share', 'update', siteId, sched.id, '--starts-at', 'none', '--banner-text', 'none', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const updated = JSON.parse(r.stdout).share;
  assert.equal(updated.status, 'active');
  assert.equal(updated.startsAt, null);
  assert.equal(updated.bannerText, '');
  let page = await fetch(`${baseUrl}/p/${sched.token}/`);
  assert.equal(page.status, 200);
  assert.ok(!(await page.text()).includes('id="fd-pages-banner"'));

  r = await runCli(['share', 'update', siteId, sched.id, '--banner-text', 'CLI Banner <b>&</b>', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).share.bannerText, 'CLI Banner <b>&</b>');
  page = await fetch(`${baseUrl}/p/${sched.token}/`);
  const pageHtml = await page.text();
  assert.ok(pageHtml.includes('id="fd-pages-banner"'));
  assert.ok(pageHtml.includes('CLI Banner &lt;b&gt;&amp;&lt;/b&gt;'));

  r = await runCli(['share', 'update', siteId, sched.id, '--banner-text', 'none', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).share.bannerText, '');

  r = await runCli(['update', siteId, '--max-versions', '2', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).site.maxVersions, 2);
  r = await runCli(['update', siteId, '--max-versions', 'none', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).site.maxVersions, null);
  r = await runCli(['update', siteId, '--max-versions', 'abc'], env, tmp);
  assert.notEqual(r.status, 0);

  r = await runCli(['audit', '--limit', '2', '--offset', '1', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const audit = JSON.parse(r.stdout);
  assert.equal(audit.limit, 2);
  assert.equal(audit.offset, 1);
  assert.ok(audit.total >= 3);
  assert.equal(audit.events.length, 2);
  assert.ok(Array.isArray(audit.events));
  r = await runCli(['audit', '--from', '2099-01-01', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).total, 0);
  r = await runCli(['audit', '--from', 'bad-date', '--json'], env, tmp);
  assert.notEqual(r.status, 0);
  r = await runCli(['audit', '--from', '2000-01-01', '--to', '2099-01-01', '--limit', '1', '--offset', '0', '--csv'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const auditCsv = r.stdout.trimEnd().split('\n');
  assert.equal(auditCsv[0], 'id,at,action,subject_type,subject_id,detail');
  assert.equal(auditCsv.length, 2);

  r = await runCli(['webhook', 'create', 'https://example.com/hook', '--events', 'share.created', '--site-ids', siteId, '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const wh = JSON.parse(r.stdout).webhook;
  assert.deepEqual(wh.siteIds, [siteId]);
  r = await runCli(['webhook', 'update', wh.id, '--site-ids', 'none', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).webhook.siteIds, []);
  r = await runCli(['webhook', 'update', wh.id, '--site-ids', 'bad id!', '--json'], env, tmp);
  assert.notEqual(r.status, 0);
  r = await runCli(['webhook', 'list', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).webhooks.find((w) => w.id === wh.id).siteIds, []);
  r = await runCli(['webhook', 'delete', wh.id], env, tmp);
  assert.equal(r.status, 0, r.stderr);

  r = await runCli(['delete', siteId], env, tmp);
  assert.equal(r.status, 0, r.stderr);
});
