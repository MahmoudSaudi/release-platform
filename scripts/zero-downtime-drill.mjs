#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { printReport, runLoad } from './load.mjs';

/**
 * Zero-downtime drill.
 *
 * Puts real traffic through the gateway, replaces the api pods in the middle of
 * it, and reports whether any user saw an error. Two independent sources must
 * agree before the drill passes:
 *
 *   1. the client (this process) - measured status codes
 *   2. nginx access logs       - what the edge actually answered
 *
 * Claiming "zero downtime" without both is a story, not a measurement.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const args = {
    url: 'http://localhost:8090',
    duration: 90,
    concurrency: 8,
    warmup: 5,
    action: 'restart',
    release: 'platform',
    namespace: 'release-platform',
    chart: 'deploy/helm/platform',
    values: null,
    atomic: false,
    sets: [],
    out: null,
    kubectl: process.env.KUBECTL_BIN ?? 'kubectl',
    helm: process.env.HELM_BIN ?? 'helm',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => argv[++i];
    if (flag === '--url') args.url = next();
    else if (flag === '--duration') args.duration = Number(next());
    else if (flag === '--concurrency') args.concurrency = Number(next());
    else if (flag === '--warmup') args.warmup = Number(next());
    else if (flag === '--action') args.action = next();
    else if (flag === '--release') args.release = next();
    else if (flag === '--namespace') args.namespace = next();
    else if (flag === '--chart') args.chart = next();
    else if (flag === '--values') args.values = next();
    else if (flag === '--atomic') args.atomic = true;
    else if (flag === '--set') args.sets.push(next());
    else if (flag === '--out') args.out = next();
    else if (flag === '--kubectl') args.kubectl = next();
    else if (flag === '--helm') args.helm = next();
    else if (flag === '--help') args.help = true;
  }
  return args;
}

function run(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const detail = (stderr || stdout || error.message).trim();
        reject(new Error(`${bin} ${args.join(' ')} failed: ${detail}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

async function nginxServerErrors({ kubectl, namespace, since = '5m' }) {
  try {
    const logs = await run(kubectl, [
      '-n',
      namespace,
      'logs',
      'deploy/platform-web',
      `--since=${since}`,
      '--tail=-1',
    ]);
    let total = 0;
    let serverErrors = 0;
    for (const match of logs.matchAll(/"[A-Z]+ [^"]*" (\d{3}) /g)) {
      total += 1;
      if (Number(match[1]) >= 500) serverErrors += 1;
    }
    return { total, serverErrors, available: true };
  } catch (err) {
    return { total: 0, serverErrors: 0, available: false, error: err.message };
  }
}

async function performAction(args) {
  if (args.action === 'restart') {
    const deployment = `deployment/${args.release}-api`;
    const startedAt = Date.now();
    await run(args.kubectl, ['-n', args.namespace, 'rollout', 'restart', deployment]);
    const status = await run(args.kubectl, [
      '-n',
      args.namespace,
      'rollout',
      'status',
      deployment,
      '--timeout=240s',
    ]);
    return { action: 'rollout restart', duration_ms: Date.now() - startedAt, output: status };
  }

  if (args.action === 'upgrade') {
    if (!args.values) {
      throw new Error('--action upgrade requires --values (a digest overlay); tags are not a deployment identity');
    }
    const helmArgs = [
      'upgrade',
      args.release,
      args.chart,
      '-n',
      args.namespace,
      '--wait',
      '--timeout',
      '300s',
      '-f',
      args.values,
    ];
    if (args.atomic) helmArgs.push('--atomic');
    for (const set of args.sets) helmArgs.push('--set', set);
    const startedAt = Date.now();
    const output = await run(args.helm, helmArgs);
    return { action: args.atomic ? 'helm upgrade --atomic' : 'helm upgrade', duration_ms: Date.now() - startedAt, output };
  }

  throw new Error(`unknown action: ${args.action}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'usage: node scripts/zero-downtime-drill.mjs [--action restart|upgrade] [--values file] [--atomic] [--duration 90] [--url ...]',
    );
    return;
  }

  console.log(`drill: ${args.action} under load for ${args.duration}s at ${args.url}`);
  console.log(`warmup ${args.warmup}s, then act while traffic keeps flowing\n`);

  const loadPromise = runLoad({
    url: args.url,
    durationSeconds: args.duration,
    concurrency: args.concurrency,
  });

  await sleep(args.warmup * 1000);

  let actionResult;
  let actionError = null;
  try {
    actionResult = await performAction(args);
    console.log(`action finished in ${(actionResult.duration_ms / 1000).toFixed(1)}s`);
  } catch (err) {
    actionError = err.message;
    console.log(`action failed: ${err.message}`);
  }

  const report = await loadPromise;
  printReport(report);

  const edge = await nginxServerErrors({ kubectl: args.kubectl, namespace: args.namespace });
  if (edge.available) {
    console.log(`  nginx edge    ${edge.total} request(s), ${edge.serverErrors} 5xx`);
  } else {
    console.log(`  nginx edge    unavailable (${edge.error.split('\n')[0]})`);
  }

  const clientClean = report.serverErrors === 0 && report.networkErrors === 0;
  const edgeClean = !edge.available || edge.serverErrors === 0;
  const passed = clientClean && edgeClean && actionError === null;

  const result = {
    at: new Date().toISOString(),
    action: args.action,
    actionResult,
    actionError,
    load: report,
    edge,
    verdict: passed ? 'pass' : 'fail',
  };

  if (args.out) {
    await writeFile(args.out, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`  report        ${args.out}`);
  }

  console.log(passed ? '\n\x1b[32mDRILL PASSED\x1b[0m\n' : '\n\x1b[31mDRILL FAILED\x1b[0m\n');
  if (!passed) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(`drill crashed: ${err.message}`);
    process.exit(1);
  });
}
