const startedAt = Date.now();
const counters = new Map();
const durations = new Map();

export const metrics = {
  observeRequest(method, status, durationMs) {
    const key = `${method}|${status}`;
    counters.set(key, (counters.get(key) ?? 0) + 1);
    const bucket = durations.get(method) ?? { count: 0, sum: 0 };
    bucket.count += 1;
    bucket.sum += durationMs;
    durations.set(method, bucket);
  },
};

/**
 * Minimal Prometheus text exposition. No dependencies on purpose:
 * Phase 5 replaces/augments this with a real scrape stack.
 */
export function renderMetrics({ version, env }) {
  const lines = [
    '# HELP app_info Build identity',
    '# TYPE app_info gauge',
    `app_info{version="${version}",env="${env}"} 1`,
    '# HELP app_uptime_seconds Seconds since process start',
    '# TYPE app_uptime_seconds gauge',
    `app_uptime_seconds ${Math.round((Date.now() - startedAt) / 1000)}`,
    '# HELP http_requests_total Total HTTP requests',
    '# TYPE http_requests_total counter',
  ];

  for (const [key, value] of counters) {
    const [method, status] = key.split('|');
    lines.push(`http_requests_total{method="${method}",status="${status}"} ${value}`);
  }

  lines.push(
    '# HELP http_request_duration_seconds_sum Sum of request durations',
    '# TYPE http_request_duration_seconds_sum counter',
    '# HELP http_request_duration_seconds_count Number of timed requests',
    '# TYPE http_request_duration_seconds_count counter',
  );

  for (const [method, bucket] of durations) {
    lines.push(`http_request_duration_seconds_sum{method="${method}"} ${(bucket.sum / 1000).toFixed(6)}`);
    lines.push(`http_request_duration_seconds_count{method="${method}"} ${bucket.count}`);
  }

  return `${lines.join('\n')}\n`;
}
