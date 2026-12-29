import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { startTestServer, TEST_TOKEN } from './helpers.js';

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
  assert.equal(r.stdout.trim(), '0.6.0');

  r = await runCli(['meta', '--json'], env, tmp);
  assert.equal(r.status, 0, r.stderr);
  const meta = JSON.parse(r.stdout);
  assert.equal(meta.version, '0.6.0');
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