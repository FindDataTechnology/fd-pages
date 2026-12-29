// Lightweight in-process request metrics for Prometheus text exposition.
// Keeps cardinality bounded: only route groups (not raw paths) and status
// classes are labelled, so arbitrary public share tokens never leak into
// metric labels.
export const DEFAULT_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function statusClassOf(status) {
  const n = Number(status);
  if (!Number.isFinite(n) || n < 100 || n > 599) return 'other';
  return `${Math.floor(n / 100)}xx`;
}

function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export function createRequestMetrics({ buckets = DEFAULT_DURATION_BUCKETS } = {}) {
  const bounds = [...buckets].filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  const routes = new Map();

  function entry(route) {
    let item = routes.get(route);
    if (!item) {
      item = {
        requests: 0,
        byClass: new Map(),
        durationSum: 0,
        durationCount: 0,
        bucketCounts: new Array(bounds.length).fill(0),
      };
      routes.set(route, item);
    }
    return item;
  }

  function observe(route, status, durationMs) {
    const item = entry(route || 'other');
    item.requests += 1;
    const cls = statusClassOf(status);
    item.byClass.set(cls, (item.byClass.get(cls) || 0) + 1);
    const seconds = Math.max(0, Number(durationMs)) / 1000;
    const safe = Number.isFinite(seconds) ? seconds : 0;
    item.durationSum += safe;
    item.durationCount += 1;
    for (let i = 0; i < bounds.length; i += 1) {
      if (safe <= bounds[i]) item.bucketCounts[i] += 1;
    }
  }

  function render() {
    const lines = [];
    lines.push('# HELP fd_pages_http_requests_total Total HTTP requests handled since process start.');
    lines.push('# TYPE fd_pages_http_requests_total counter');
    const sortedRoutes = [...routes.keys()].sort();
    for (const route of sortedRoutes) {
      const item = routes.get(route);
      for (const cls of [...item.byClass.keys()].sort()) {
        lines.push(`fd_pages_http_requests_total{route="${escapeLabel(route)}",status_class="${escapeLabel(cls)}"} ${item.byClass.get(cls)}`);
      }
    }
    lines.push('# HELP fd_pages_http_request_duration_seconds HTTP request handling duration in seconds.');
    lines.push('# TYPE fd_pages_http_request_duration_seconds histogram');
    for (const route of sortedRoutes) {
      const item = routes.get(route);
      for (let i = 0; i < bounds.length; i += 1) {
        lines.push(`fd_pages_http_request_duration_seconds_bucket{route="${escapeLabel(route)}",le="${bounds[i]}"} ${item.bucketCounts[i]}`);
      }
      lines.push(`fd_pages_http_request_duration_seconds_bucket{route="${escapeLabel(route)}",le="+Inf"} ${item.durationCount}`);
      lines.push(`fd_pages_http_request_duration_seconds_sum{route="${escapeLabel(route)}"} ${item.durationSum}`);
      lines.push(`fd_pages_http_request_duration_seconds_count{route="${escapeLabel(route)}"} ${item.durationCount}`);
    }
    return lines;
  }

  return { observe, render };
}
