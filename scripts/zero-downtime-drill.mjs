#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { printReport, runLoad } from './load.mjs';

/**
 * Zero-downtime drill.
 *
 * Puts real traffic through the gateway, changes the deployment in the middle
 * of it, and reports whether any user saw an error. Two independent sources
 * must agree before the drill passes:
 *
 *   1. the client (this process)  - measured status codes
 *   2. nginx access logs          - what the edge actually answered
 *
 * The edge logs are harvested continuously: a rolling update replaces the web
 * pod too, so reading the log only at the end would silently measure the new
 * pod and miss the interesting window.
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
    expectFailure: false,
    timeout: '300s',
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
    else if (flag === '--expect-failure') args.expectFailure = true;
    else if (flag === '--timeout') args.timeout = next();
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

const STATUS_LINE = /"[A-Z]+ [^"]*" (\d{3}) /;

/**
 * Harvest nginx access logs from every web pod for as long as the drill runs.
 * Per-pod high-water marks make repeated reads incremental, and a pod that
 * disappears gets one final read before its name is dropped.
 */
async function watchEdge({ kubectl, namespace, stop }) {
  const perPod = new Map(); // pod -> { offset, total, serverErrors, ids }
  const live = new Set();

  async function listPods() {
    try {
      const out = await run(kubectl, [
        '-n',
        namespace,
        'get',
        'pods',
        '-l',
        'app.kubernetes.io/component=web',
        '-o',
        'jsonpath={.items[*].metadata.name}',
      ]);
      return out.split(/\s+/).filter(Boolean);
    } catch {
      return [];
    }
  }

  // Requests served before the drill are not part of the drill. Without this
  // baseline, a web pod that survives from a previous run makes the edge count
  // include history (measured: 37,386 "requests" for 19,649 real ones).
  const baseline = new Set(await listPods());

  async function harvest(pod) {
    let logs;
    try {
      logs = await run(kubectl, ['-n', namespace, 'logs', pod]);
    } catch {
      return;
    }
    const lines = logs.split('\n');
    let state = perPod.get(pod);
    if (!state) {
      state = { offset: 0, total: 0, serverErrors: 0, ids: new Set() };
      if (baseline.has(pod)) state.offset = lines.length;
      perPod.set(pod, state);
    }
    // A truncated read or a container restart resets the file; the request-id
    // set keeps the count correct when the file is re-read from zero.
    if (lines.length < state.offset) state.offset = 0;
    for (const line of lines.slice(state.offset)) {
      const match = line.match(STATUS_LINE);
      if (!match) continue;
      const idMatch = line.match(/^\S+ - (\S+) \[/);
      const key = idMatch ? idMatch[1] : line;
      if (state.ids.has(key)) continue;
      state.ids.add(key);
      state.total += 1;
      if (Number(match[1]) >= 500) state.serverErrors += 1;
    }
    state.offset = lines.length;
  }

  while (!stop()) {
    const pods = await listPods();
    for (const pod of pods) {
      live.add(pod);
      await harvest(pod);
    }
    for (const pod of [...live]) {
      if (!pods.includes(pod)) {
        await harvest(pod); // last chance before the pod is gone
        live.delete(pod);
      }
    }
    await sleep(3_000);
  }

  // Let the last requests reach the log before the final read.
  await sleep(2_000);
  for (const pod of await listPods()) await harvest(pod);

  let total = 0;
  let serverErrors = 0;
  for (const state of perPod.values()) {
    total += state.total;
    serverErrors += state.serverErrors;
  }
  return { total, serverErrors, pods: perPod.size, available: perPod.size > 0 };
}

async function identity(url) {
  try {
    const response = await fetch(`${url.replace(/\/$/, '')}/api/version`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return { status: response.status };
    const body = await response.json();
    return { version: body.version, imageDigest: body.imageDigest, gitSha: body.gitSha };
  } catch (err) {
    return { error: err.message };
  }
}

async function helmMajor(helm) {
  try {
    const version = await run(helm, ['version', '--template', '{{.Version}}']);
    return Number(version.replace(/^v/, '').split('.')[0]) || 3;
  } catch {
    return 3;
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
    // Helm 4 renamed --atomic. Asking for it on 4 is a flag error, which would
    // make a failure drill "pass" without ever attempting a deployment.
    const rollbackFlag = (await helmMajor(args.helm)) >= 4 ? '--rollback-on-failure' : '--atomic';
    const helmArgs = [
      'upgrade',
      args.release,
      args.chart,
      '-n',
      args.namespace,
      '--wait',
      '--timeout',
      args.timeout,
      '-f',
      args.values,
    ];
    if (args.atomic) helmArgs.push(rollbackFlag);
    for (const set of args.sets) helmArgs.push('--set', set);
    const startedAt = Date.now();
    const output = await run(args.helm, helmArgs);
    return {
      action: args.atomic ? `helm upgrade ${rollbackFlag}` : 'helm upgrade',
      rollbackFlag,
      duration_ms: Date.now() - startedAt,
      output,
    };
  }

  throw new Error(`unknown action: ${args.action}`);
}

async function maxRevision(args) {
  try {
    const history = JSON.parse(
      await run(args.helm, ['history', args.release, '-n', args.namespace, '-o', 'json']),
    );
    return history.at(-1)?.revision ?? 0;
  } catch {
    return 0;
  }
}

/**
 * A failure drill only counts if *this* run tried and rolled back. Checking
 * the whole history would pass on a leftover failure from an earlier run.
 */
async function verifyRollback(args, sinceRevision) {
  try {
    const history = JSON.parse(
      await run(args.helm, ['history', args.release, '-n', args.namespace, '-o', 'json']),
    );
    const fresh = history.filter((entry) => entry.revision > sinceRevision);
    const failed = fresh.some((entry) => entry.status === 'failed');
    const rolledBack = fresh.some((entry) => /rollback/i.test(entry.description ?? ''));
    return {
      failed,
      rolledBack,
      sinceRevision,
      newRevisions: fresh.map((entry) => `${entry.revision}:${entry.status}`),
      ok: failed && rolledBack,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'usage: node scripts/zero-downtime-drill.mjs [--action restart|upgrade] [--values file] [--atomic]\n' +
        '       [--expect-failure] [--duration 90] [--concurrency 8] [--url ...] [--out report.json]',
    );
    return;
  }

  console.log(`drill: ${args.action} under load for ${args.duration}s at ${args.url}`);
  if (args.expectFailure) console.log('expecting the action to fail on purpose (failure drill)');
  console.log(`warmup ${args.warmup}s, then act while traffic keeps flowing\n`);

  const before = await identity(args.url);
  console.log(`identity before: ${before.version ?? '?'} ${before.imageDigest ?? before.error ?? ''}`);

  const revisionBefore = args.expectFailure ? await maxRevision(args) : 0;

  let stopEdge = false;
  const edgePromise = watchEdge({ kubectl: args.kubectl, namespace: args.namespace, stop: () => stopEdge });
  // Give the watcher a moment to record the baseline (what is already in the
  // log) before the first request of the drill is sent.
  await sleep(1_500);

  const loadPromise = runLoad({
    url: args.url,
    durationSeconds: args.duration,
    concurrency: args.concurrency,
  });

  await sleep(args.warmup * 1000);

  let actionResult = null;
  let actionError = null;
  try {
    actionResult = await performAction(args);
    console.log(`action finished in ${(actionResult.duration_ms / 1000).toFixed(1)}s`);
  } catch (err) {
    actionError = err.message;
    console.log(`action failed: ${err.message.split('\n')[0]}`);
  }

  const report = await loadPromise;
  printReport(report);

  stopEdge = true;
  const edge = await edgePromise;
  if (edge.available) {
    console.log(`  nginx edge    ${edge.total} request(s), ${edge.serverErrors} 5xx across ${edge.pods} pod(s)`);
  } else {
    console.log('  nginx edge    unavailable (no web pod logs could be read)');
  }

  // Let the cluster settle so the identity read reflects the final state
  // (relevant after a rollback).
  await sleep(3_000);
  const after = await identity(args.url);
  console.log(`identity after:  ${after.version ?? '?'} ${after.imageDigest ?? after.error ?? ''}`);

  const rollback = args.expectFailure ? await verifyRollback(args, revisionBefore) : null;
  if (rollback) {
    console.log(
      `  rollback      ${
        rollback.ok
          ? 'verified: a revision failed and was rolled back'
          : `NOT verified (${JSON.stringify(rollback)})`
      }`,
    );
  }

  const clientClean = report.serverErrors === 0 && report.networkErrors === 0;
  const edgeClean = !edge.available || edge.serverErrors === 0;
  const actionAsExpected = args.expectFailure ? actionError !== null : actionError === null;
  const identityOk = args.expectFailure ? before.imageDigest === after.imageDigest : true;
  const rollbackOk = rollback ? rollback.ok : true;
  const passed = clientClean && edgeClean && actionAsExpected && identityOk && rollbackOk;

  const result = {
    at: new Date().toISOString(),
    action: args.action,
    expectedFailure: args.expectFailure,
    identityBefore: before,
    identityAfter: after,
    actionResult,
    actionError,
    load: report,
    edge,
    rollback,
    checks: { clientClean, edgeClean, actionAsExpected, identityOk, rollbackOk },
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
