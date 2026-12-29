import crypto from 'node:crypto';

import { newEventId, newWebhookDeliveryId } from './store-util.js';

export const WEBHOOK_EVENTS = [
  'site.created',
  'site.deleted',
  'site.version.created',
  'site.version.activated',
  'site.suspended',
  'site.resumed',
  'site.domain.created',
  'site.domain.verified',
  'site.domain.activated',
  'site.domain.deleted',
  'share.created',
  'share.updated',
  'share.revoked',
  'report.created',
  'report.takedown',
  'webhook.test',
];

export const MAX_WEBHOOK_EVENTS = 20;
export const MAX_WEBHOOK_SITE_IDS = 20;

export class WebhookConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function normalizeWebhookEvents(input) {
  if (input === undefined || input === null) return ['*'];
  if (!Array.isArray(input) || input.length === 0) {
    throw new WebhookConfigError('invalid_events', 'events must be a non-empty array of event names or ["*"]');
  }
  const allowed = new Set(WEBHOOK_EVENTS);
  const out = [];
  for (const raw of input) {
    if (typeof raw !== 'string') throw new WebhookConfigError('invalid_events', 'events must contain strings');
    const event = raw.trim();
    if (event === '*') return ['*'];
    if (!allowed.has(event)) {
      throw new WebhookConfigError('invalid_events', `unknown webhook event: ${event}`);
    }
    if (!out.includes(event)) out.push(event);
  }
  if (out.length === 0) throw new WebhookConfigError('invalid_events', 'events must not be empty');
  if (out.length > MAX_WEBHOOK_EVENTS) {
    throw new WebhookConfigError('invalid_events', `at most ${MAX_WEBHOOK_EVENTS} events are allowed`);
  }
  return out;
}

export function normalizeWebhookSiteIds(input) {
  if (input === undefined) return undefined;
  if (input === null) return [];
  let parts;
  if (Array.isArray(input)) parts = input;
  else if (typeof input === 'string') parts = input.split(',');
  else throw new WebhookConfigError('invalid_site_ids', 'site_ids must be an array of site IDs or a comma-separated string');
  const out = [];
  for (const raw of parts) {
    if (typeof raw !== 'string') throw new WebhookConfigError('invalid_site_ids', 'site_ids must contain strings');
    const id = raw.trim();
    if (!id) continue;
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(id)) {
      throw new WebhookConfigError('invalid_site_ids', `invalid site id: ${id}`);
    }
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > MAX_WEBHOOK_SITE_IDS) {
    throw new WebhookConfigError('too_many_site_ids', `at most ${MAX_WEBHOOK_SITE_IDS} site IDs are allowed`);
  }
  return out;
}

function eventSiteId(data) {
  if (!data || typeof data !== 'object') return null;
  const candidates = [data.site?.id, data.siteId, data.share?.siteId, data.report?.siteId, data.target?.siteId];
  for (const value of candidates) {
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

function matchesSiteFilter(webhook, event, data) {
  if (event === 'webhook.test') return true;
  const siteIds = Array.isArray(webhook.siteIds) ? webhook.siteIds : [];
  if (siteIds.length === 0) return true;
  const siteId = eventSiteId(data);
  return Boolean(siteId && siteIds.includes(siteId));
}

export function signWebhookPayload(secret, timestamp, rawBody) {
  const digest = crypto
    .createHmac('sha256', String(secret))
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(secret, timestamp, rawBody, signature) {
  const expected = signWebhookPayload(secret, timestamp, rawBody);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function matchesEvent(webhook, event) {
  if (!webhook || !webhook.enabled) return false;
  const events = Array.isArray(webhook.events) ? webhook.events : [];
  return events.includes('*') || events.includes(event);
}

export function createWebhookDispatcher({
  store,
  config,
  logger = console,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
}) {
  let timer = null;
  let processing = null;
  let kicked = false;

  function deliveryPayload(event, data) {
    return {
      id: newEventId(),
      event,
      createdAt: now().toISOString(),
      data: data ?? {},
    };
  }

  async function enqueueForWebhook(webhook, event, data, deliveriesOut) {
    const payload = deliveryPayload(event, data);
    const row = await store.createWebhookDelivery({
      id: newWebhookDeliveryId(),
      webhookId: webhook.id,
      event,
      payload,
      status: 'pending',
      attempts: 0,
      lastStatusCode: null,
      lastError: '',
      nextAttemptAt: now(),
      deliveredAt: null,
    });
    if (deliveriesOut) deliveriesOut.push(row);
    return row;
  }

  function kick() {
    if (kicked) return;
    kicked = true;
    setImmediate(() => {
      kicked = false;
      processDue().catch((err) => {
        logger.error?.(JSON.stringify({
          level: 'error',
          msg: 'webhook worker error',
          error: err?.message || String(err),
        }));
      });
    });
  }

  async function emit(event, data) {
    const webhooks = await store.listWebhooks();
    const created = [];
    for (const webhook of webhooks) {
      if (!matchesEvent(webhook, event)) continue;
      if (!matchesSiteFilter(webhook, event, data)) continue;
      await enqueueForWebhook(webhook, event, data, created);
    }
    if (created.length > 0) kick();
    return created;
  }

  async function enqueueTest(webhook) {
    const created = [];
    await enqueueForWebhook(webhook, 'webhook.test', {
      message: 'test event from fd-pages',
      webhookId: webhook.id,
    }, created);
    kick();
    return created[0];
  }

  async function updateDelivery(id, patch) {
    const updated = await store.updateWebhookDelivery(id, patch);
    return updated;
  }

  async function deliverOne(delivery) {
    const webhook = await store.getWebhook(delivery.webhookId);
    const attemptTime = now();
    const attempts = Number(delivery.attempts || 0) + 1;
    if (!webhook) {
      return updateDelivery(delivery.id, {
        status: 'failed',
        attempts,
        lastError: 'webhook no longer exists',
        nextAttemptAt: null,
      });
    }
    if (!webhook.enabled) {
      return updateDelivery(delivery.id, {
        status: 'failed',
        attempts: Number(delivery.attempts || 0),
        lastError: 'webhook is disabled',
        nextAttemptAt: null,
      });
    }

    const rawBody = JSON.stringify(delivery.payload ?? {});
    const timestamp = String(Math.floor(attemptTime.getTime() / 1000));
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': `fd-pages-webhook/${config.version || '0.15.0'}`,
      'X-FD-Pages-Event': delivery.event,
      'X-FD-Pages-Delivery': delivery.id,
      'X-FD-Pages-Attempt': String(attempts),
      'X-FD-Pages-Timestamp': timestamp,
      'X-FD-Pages-Signature': signWebhookPayload(webhook.secret, timestamp, rawBody),
    };

    let statusCode = null;
    let errorMessage = '';
    let ok = false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.max(1, Number(config.webhookTimeoutMs) || 5000));
    try {
      const response = await fetchImpl(webhook.url, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: controller.signal,
      });
      statusCode = typeof response.status === 'number' ? response.status : null;
      ok = Boolean(response.ok) || (statusCode !== null && statusCode >= 200 && statusCode < 300);
      if (!ok) {
        let text = '';
        try { text = await response.text(); } catch { /* ignore */ }
        errorMessage = `HTTP ${statusCode}${text ? `: ${String(text).slice(0, 200)}` : ''}`;
      } else {
        try { await response.text(); } catch { /* ignore */ }
      }
    } catch (err) {
      const aborted = err?.name === 'AbortError' || controller.signal.aborted;
      errorMessage = aborted
        ? `timeout after ${config.webhookTimeoutMs}ms`
        : String(err?.message || err || 'network error');
    } finally {
      clearTimeout(timeout);
    }
    errorMessage = errorMessage.slice(0, 500);

    if (ok) {
      return updateDelivery(delivery.id, {
        status: 'success',
        attempts,
        lastStatusCode: statusCode,
        lastError: '',
        nextAttemptAt: null,
        deliveredAt: now(),
      });
    }

    const maxAttempts = Math.max(1, Number(config.webhookMaxAttempts) || 5);
    if (attempts >= maxAttempts) {
      return updateDelivery(delivery.id, {
        status: 'failed',
        attempts,
        lastStatusCode: statusCode,
        lastError: errorMessage || 'delivery failed',
        nextAttemptAt: null,
      });
    }
    const baseMs = Math.max(1, Number(config.webhookRetryBaseMs) || 2000);
    const backoffMs = Math.min(baseMs * (2 ** (attempts - 1)), 60 * 60 * 1000);
    return updateDelivery(delivery.id, {
      status: 'pending',
      attempts,
      lastStatusCode: statusCode,
      lastError: errorMessage || 'delivery failed',
      nextAttemptAt: new Date(now().getTime() + backoffMs),
    });
  }

  async function processDue() {
    if (processing) return processing;
    processing = (async () => {
      let delivered = 0;
      for (let round = 0; round < 50; round += 1) {
        const due = await store.listDueWebhookDeliveries(now(), 20);
        if (due.length === 0) break;
        for (const delivery of due) {
          await deliverOne(delivery);
          delivered += 1;
        }
      }
      return delivered;
    })().finally(() => {
      processing = null;
    });
    return processing;
  }

  async function flush() {
    if (processing) await processing;
    let last = 0;
    for (let i = 0; i < 20; i += 1) {
      last = await processDue();
      if (last === 0) break;
      // Retry backoff is measured from the configured clock; when tests use a
      // tiny backoff the next pass picks the retry up immediately.
      const due = await store.listDueWebhookDeliveries(now(), 1);
      if (due.length === 0) break;
    }
    return last;
  }

  function start() {
    if (timer || !config.webhookIntervalMs || Number(config.webhookIntervalMs) <= 0) return;
    timer = setInterval(() => {
      processDue().catch((err) => {
        logger.error?.(JSON.stringify({
          level: 'error',
          msg: 'webhook worker tick failed',
          error: err?.message || String(err),
        }));
      });
    }, Number(config.webhookIntervalMs));
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    emit,
    enqueueTest,
    processDue,
    flush,
    kick,
    start,
    stop,
    deliverOne,
  };
}