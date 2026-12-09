#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

/**
 * Small, dependency-free load generator.
 *
 * It exists to make one claim measurable: "a deployment caused no errors".
 * Client-side status codes are the authority — if a real user would have seen
 * a 502, it is counted here, regardless of what the dashboards say.
 *
 * Latencies are kept in a 1 ms histogram (0..10000 ms) so a long run cannot
 * grow memory without bound.
 */

const LATENCY_BUCKETS = 10_001;

const ENDPOINTS = [
  { weight: 70, method: 'GET', path: '/api/items' },
  { weight: 20, method: 'GET', path: '/api/version' },
  { weight: 5, method: 'GET', path: '/api/jobs' },
  { weight: 5, method: 'POST', path: '/api/items' },
];

function pickEndpoint(random = Math.random) {
  let roll = random() * 100;
  for (const endpoint of ENDPOINTS) {
    roll -= endpoint.weight;
    if (roll <= 0) return endpoint;
  }
  return ENDPOINTS[0];
}

function quantile(buckets, count, q) {
  if (count === 0) return 0;
  const target = Math.ceil(count * q);
  let seen = 0;
  for (let ms = 0; ms < LATENCY_BUCKETS; ms += 1) {
    seen += buckets[ms];
    if (seen >= target) return ms;
  }
  return LATENCY_BUCKETS;
}

function parseArgs(argv) {
  const args = {
    url: 'http://localhost:8080',
    duration: 30,
    concurrency: 8,
    timeoutMs: 5_000,
    out: null,
    failOn5xx: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => argv[++i];
    if (flag === '--url') args.url = next();
    else if (flag === '--duration') args.duration = Number(next());
    else if (flag === '--concurrency') args.concurrency = Number(next());
    else if (flag === '--timeout-ms') args.timeoutMs = Number(next());
    else if (flag === '--out') args.out = next();
    else if (flag === '--fail-on-5xx') args.failOn5xx = true;
    else if (flag === '--help') args.help = true;
  }
  return args;
}

export async function runLoad({ url, durationSeconds, concurrency, timeoutMs = 5_000 }) {
  const base = url.replace(/\/$/, '');
  const buckets = new Uint32Array(LATENCY_BUCKETS);
  const statusCounts = new Map();
  const failures = [];
  let networkErrors = 0;
  let requests = 0;
  let latencySum = 0;
  let running = true;

  const startedAt = new Date();
  const deadline = Date.now() + durationSeconds * 1000;

  async function worker() {
    while (running && Date.now() < deadline) {
      const endpoint = pickEndpoint();
      const body =
        endpoint.method === 'POST' ? JSON.stringify({ name: `load-${process.pid}-${Date.now()}` }) : undefined;
      const started = process.hrtime.bigint();
      let status = 0;
      let error = null;

      try {
        const response = await fetch(`${base}${endpoint.path}`, {
          method: endpoint.method,
          headers: endpoint.method === 'POST' ? { 'content-type': 'application/json' } : undefined,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = response.status;
        await response.arrayBuffer();
      } catch (err) {
        error = err.name === 'TimeoutError' ? 'timeout' : err.message;
      }

      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      requests += 1;
      latencySum += ms;
      buckets[Math.min(Math.round(ms), LATENCY_BUCKETS - 1)] += 1;

      if (error) {
        networkErrors += 1;
        if (failures.length < 20) failures.push({ path: endpoint.path, method: endpoint.method, error });
      } else {
        statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
        if (status >= 500 && failures.length < 20) {
          failures.push({ path: endpoint.path, method: endpoint.method, status });
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  running = false;

  const finishedAt = new Date();
  let ok = 0;
  let clientErrors = 0;
  let serverErrors = 0;
  for (const [status, count] of statusCounts) {
    if (status >= 500) serverErrors += count;
    else if (status >= 400) clientErrors += count;
    else ok += count;
  }

  const elapsedSeconds = Math.max((finishedAt - startedAt) / 1000, 0.001);

  return {
    url: base,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    elapsedSeconds: Number(elapsedSeconds.toFixed(2)),
    concurrency,
    requests,
    ok,
    clientErrors,
    serverErrors,
    networkErrors,
    rps: Number((requests / elapsedSeconds).toFixed(1)),
    avgMs: Number((requests ? latencySum / requests : 0).toFixed(1)),
    p50Ms: quantile(buckets, requests, 0.5),
    p95Ms: quantile(buckets, requests, 0.95),
    p99Ms: quantile(buckets, requests, 0.99),
    statusCounts: Object.fromEntries([...statusCounts.entries()].sort((a, b) => a[0] - b[0])),
    failures,
  };
}

export function printReport(report) {
  const bad = report.serverErrors + report.networkErrors;
  const colour = bad === 0 ? '\x1b[32m' : '\x1b[31m';
  const reset = '\x1b[0m';

  console.log('');
  console.log(`  requests      ${report.requests} in ${report.elapsedSeconds}s (${report.rps}/s)`);
  console.log(`  status        ok=${report.ok} 4xx=${report.clientErrors} 5xx=${report.serverErrors} network=${report.networkErrors}`);
  console.log(`  latency       avg=${report.avgMs}ms p50=${report.p50Ms}ms p95=${report.p95Ms}ms p99=${report.p99Ms}ms`);
  console.log(`  ${colour}verdict       ${bad === 0 ? 'PASS - zero server errors' : `FAIL - ${bad} error(s)`}${reset}`);
  if (report.failures.length > 0) {
    console.log('  samples:');
    for (const failure of report.failures.slice(0, 5)) {
      console.log(`    ${failure.method} ${failure.path} -> ${failure.status ?? failure.error}`);
    }
  }
  console.log('');
}

async function cli() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: node scripts/load.mjs --url URL [--duration 30] [--concurrency 8] [--out file] [--fail-on-5xx]');
    return;
  }

  console.log(`load: ${args.url} for ${args.duration}s at concurrency ${args.concurrency}`);
  const report = await runLoad({
    url: args.url,
    durationSeconds: args.duration,
    concurrency: args.concurrency,
    timeoutMs: args.timeoutMs,
  });
  printReport(report);

  if (args.out) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(args.out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`report written to ${args.out}`);
  }

  if (args.failOn5xx && report.serverErrors + report.networkErrors > 0) {
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  cli().catch((err) => {
    console.error(`load failed: ${err.message}`);
    process.exit(1);
  });
}
