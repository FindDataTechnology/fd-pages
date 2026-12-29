import assert from 'node:assert/strict';
import test from 'node:test';

import { createRequestMetrics } from '../src/metrics.js';
import { createSiteWithShare, startTestServer, TEST_TOKEN, uploadZip } from './helpers.js';

test('request metrics: bounded route labels, status classes and cumulative histogram buckets', () => {
  const m = createRequestMetrics({ buckets: [0.01, 0.1] });
  m.observe('admin', 200, 5);
  m.observe('admin', 500, 50);
  m.observe('public', 404, 150);
  const text = m.render().join('\n');
  assert.match(text, /fd_pages_http_requests_total\{route="admin",status_class="2xx"\} 1/);
  assert.match(text, /fd_pages_http_requests_total\{route="admin",status_class="5xx"\} 1/);
  assert.match(text, /fd_pages_http_request_duration_seconds_bucket\{route="admin",le="0.01"\} 1/);
  assert.match(text, /fd_pages_http_request_duration_seconds_bucket\{route="admin",le="0.1"\} 2/);
  assert.match(text, /fd_pages_http_request_duration_seconds_bucket\{route="admin",le="\+Inf"\} 2/);
  assert.match(text, /fd_pages_http_request_duration_seconds_count\{route="public"\} 1/);
});

test('metrics expose request counters, storage/filesystem gauges, backlog gauges and no share tokens', async (t) => {
  const { baseUrl, store, config } = await startTestServer(t);
  const { site, share } = await createSiteWithShare(t, baseUrl, { 'index.html': '<h1>metrics</h1>' });

  await fetch(`${baseUrl}/v1/stats`, { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  await fetch(`${baseUrl}/p/${share.token}/`);
  await fetch(`${baseUrl}/definitely-missing`);

  const first = await (await fetch(`${baseUrl}/metrics`)).text();
  assert.match(first, /fd_pages_http_requests_total\{route="admin",status_class="2xx"\} \d+/);
  assert.match(first, /fd_pages_http_requests_total\{route="public",status_class="2xx"\} \d+/);
  assert.match(first, /fd_pages_http_requests_total\{route="other",status_class="4xx"\} \d+/);
  assert.match(first, /fd_pages_http_request_duration_seconds_count\{route="admin"\} \d+/);
  assert.match(first, /fd_pages_storage_quota_bytes \d+/);
  assert.match(first, /fd_pages_data_fs_free_bytes \d+/);
  assert.match(first, /fd_pages_data_fs_total_bytes \d+/);
  assert.equal(first.includes(share.token), false, 'share token must never become a metric label');
  assert.equal(first.includes(`fd_pages_storage_quota_bytes ${config.maxTotalBytes}`), true);

  // Scheduled activation backlog: a due schedule that has not been processed.
  const up2 = await uploadZip(baseUrl, { 'index.html': '<h1>v2</h1>' }, { name: 'metrics' });
  assert.equal(up2.status, 201);
  const versionRes = await fetch(`${baseUrl}/v1/sites/${site.id}/versions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Content-Type': 'application/zip' },
    body: (await import('./helpers.js')).makeZip({ 'index.html': '<h1>v2</h1>' }),
  });
  assert.equal(versionRes.status, 201);
  const { site: site2 } = await versionRes.json();
  assert.equal(site2.currentVersion, 2);
  await store.updateSite(site.id, {
    scheduledVersion: 2,
    scheduledActivateAt: new Date(Date.now() - 120_000),
  });

  // Webhook pending + failed backlog gauges.
  const webhookRes = await fetch(`${baseUrl}/v1/webhooks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.invalid/hook', events: ['webhook.test'] }),
  });
  assert.equal(webhookRes.status, 201);
  const { webhook } = await webhookRes.json();
  await store.createWebhookDelivery({
    id: 'whd_metrics_pending',
    webhookId: webhook.id,
    event: 'webhook.test',
    payload: { event: 'webhook.test' },
    status: 'pending',
    attempts: 0,
    nextAttemptAt: new Date(Date.now() + 3600_000),
    createdAt: new Date(Date.now() - 600_000),
  });
  await store.createWebhookDelivery({
    id: 'whd_metrics_failed',
    webhookId: webhook.id,
    event: 'webhook.test',
    payload: { event: 'webhook.test' },
    status: 'failed',
    attempts: 5,
    createdAt: new Date(Date.now() - 60_000),
  });

  const stats = await store.getStats();
  assert.equal(stats.scheduledPending, 1);
  assert.equal(stats.scheduledOverdue, 1);
  assert.ok(stats.scheduledOldestOverdueSeconds >= 100);
  assert.equal(stats.webhookPending, 1);
  assert.ok(stats.webhookOldestPendingSeconds >= 500);
  assert.equal(stats.webhookFailedRecent, 1);

  const second = await (await fetch(`${baseUrl}/metrics`)).text();
  assert.match(second, /fd_pages_scheduled_activations_pending 1/);
  assert.match(second, /fd_pages_scheduled_activations_overdue 1/);
  assert.match(second, /fd_pages_scheduled_activations_oldest_overdue_seconds \d+/);
  assert.match(second, /fd_pages_webhook_deliveries_pending 1/);
  assert.match(second, /fd_pages_webhook_deliveries_oldest_pending_seconds \d+/);
  assert.match(second, /fd_pages_webhook_deliveries_failed_recent_24h 1/);
  assert.match(second, /fd_pages_custom_domains_active 0/);
});
