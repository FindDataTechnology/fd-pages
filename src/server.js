import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { PgStore } from './pg-store.js';

const log = (level, msg, extra = {}) => {
  console.log(JSON.stringify({ level, msg, ...extra }));
};

async function main() {
  const config = loadConfig(process.env);
  await fsp.mkdir(path.join(config.dataDir, 'sites'), { recursive: true });
  await fsp.mkdir(path.join(config.dataDir, 'tmp'), { recursive: true });

  const store = new PgStore(config.databaseUrl);
  let lastErr = null;
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      await store.init();
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      log('error', 'db init failed', { attempt, error: err.message });
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
  if (lastErr) {
    log('error', 'database unavailable, exiting', { error: lastErr.message });
    process.exit(1);
  }

  const app = createApp({ store, config });
  app.gc.start();
  app.webhooks.start();
  app.schedules.start();
  const server = http.createServer(app.handler);
  server.on('error', (err) => {
    log('error', 'http server error', { error: err.message });
    process.exit(1);
  });
  server.listen(config.port, '0.0.0.0', () => {
    log('info', 'fd-pages listening', { port: config.port, version: config.version });
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', 'shutting down', { signal });
    app.gc.stop();
    app.webhooks.stop();
    app.schedules.stop();
    server.close(async () => {
      await store.close().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});