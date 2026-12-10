#!/usr/bin/env node
/**
 * Verify a *published* release without rebuilding it.
 *
 * This file is the single definition of the post-build gate. Two engines run
 * it: GitHub Actions (the new system) and Jenkins (the system being retired).
 * Same inputs, same rules, same machine-readable result — that is what makes
 * the migration measurable instead of rhetorical.
 *
 * A digest is the only identity that counts. A tag is resolved, never trusted.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  COMPONENTS,
  RESULT_PREFIX,
  aggregateChecks,
  normalizeDigest,
  parseDeployedValues,
  parseReleaseManifest,
} from './lib/release-verify.mjs';

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULT_TRIVY = 'aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36';
const DUMMY_DATABASE_URL = 'postgres://parity:parity@127.0.0.1:1/parity';

function usage() {
  return `Usage: node scripts/verify-release.mjs [options]

  --tag <sha-xxxxxxx>       image tag to resolve (default: sha-<git short>)
  --repo <owner/repo>       registry prefix (default: derived from origin)
  --version <x.y.z>         version baked into the artifact (default: apps/api/package.json)
  --commit <sha>            commit baked into the artifact (default: git HEAD)
  --release <file>          Actions release manifest to compare against (release.json)
  --deployed <file>         values file with the currently deployed digests
  --require-deployed        a lagging deployed digest is a failure, not a warning
  --expected-digest <c=d>   override the expected digest (repeatable; negative test)
  --gate <shadow|enforce>   shadow reports, enforce exits non-zero (default: enforce)
  --skip-scan               skip Trivy (local debugging only; never in the drill)
  --out <file>              write the JSON result to a file
  --help                    this text
`;
}

function parseArgs(argv) {
  const args = { expectedDigests: [], gate: 'enforce', skipScan: false, requireDeployed: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const [flag, inline] = token.includes('=') ? token.split(/=(.*)/s) : [token, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      index += 1;
      if (index >= argv.length) throw new Error(`${flag} needs a value`);
      return argv[index];
    };
    switch (flag) {
      case '--tag': args.tag = value(); break;
      case '--repo': args.repo = value(); break;
      case '--version': args.version = value(); break;
      case '--commit': args.commit = value(); break;
      case '--release': args.release = value(); break;
      case '--deployed': args.deployed = value(); break;
      case '--require-deployed': args.requireDeployed = true; break;
      case '--expected-digest': args.expectedDigests.push(value()); break;
      case '--gate': args.gate = value(); break;
      case '--skip-scan': args.skipScan = true; break;
      case '--out': args.out = value(); break;
      case '--help': args.help = true; break;
      default:
        throw new Error(`unknown option: ${flag}`);
    }
  }
  if (!['shadow', 'enforce'].includes(args.gate)) throw new Error(`--gate must be shadow or enforce`);
  return args;
}

const startedAt = Date.now();

async function run(command, args, { timeout = 300_000, cwd } = {}) {
  const began = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      cwd,
    });
    return { ok: true, stdout, stderr, ms: Date.now() - began };
  } catch (error) {
    return {
      ok: false,
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? error.message ?? String(error),
      ms: Date.now() - began,
    };
  }
}

const text = (value) => String(value ?? '').trim();
const tail = (value, size = 500) => {
  const clean = text(value).replace(/\s+/g, ' ');
  return clean.length > size ? `…${clean.slice(-size)}` : clean;
};
const sameCommit = (left, right) => {
  const a = text(left).toLowerCase();
  const b = text(right).toLowerCase();
  return a.length >= 7 && b.length >= 7 && (a === b || a.startsWith(b) || b.startsWith(a));
};

function deriveRepo(remote) {
  const match = text(remote).match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/i);
  return match ? `ghcr.io/${match[1]}/${match[2]}`.toLowerCase() : null;
}

async function resolveSubject(args) {
  // Run git against the repository, not against the caller's working
  // directory: under Jenkins the cwd is a pipeline workspace, not the repo.
  const gitOptions = { timeout: 15_000, cwd: root };
  const gitHead = await run('git', ['rev-parse', 'HEAD'], gitOptions);
  const gitShort = await run('git', ['rev-parse', '--short=7', 'HEAD'], gitOptions);
  const gitRemote = await run('git', ['remote', 'get-url', 'origin'], gitOptions);

  let packageVersion = null;
  try {
    packageVersion = JSON.parse(readFileSync(join(root, 'apps/api/package.json'), 'utf8')).version ?? null;
  } catch {
    packageVersion = null;
  }

  // When the caller points at a release manifest, that manifest is the subject:
  // HEAD may have moved past the commit the images were built from.
  let releaseMeta = null;
  if (args.release) {
    try {
      releaseMeta = parseReleaseManifest(
        readFileSync(isAbsolute(args.release) ? args.release : join(root, args.release), 'utf8'),
      );
    } catch {
      releaseMeta = null;
    }
  }

  const commit = text(args.commit) || text(releaseMeta?.commit) || (gitHead.ok ? text(gitHead.stdout) : '');
  const version = text(args.version) || text(releaseMeta?.version) || text(packageVersion) || '0.0.0';
  const tag = text(args.tag) || (gitShort.ok ? `sha-${text(gitShort.stdout)}` : `sha-${commit.slice(0, 7)}`);
  const repo = text(args.repo) || deriveRepo(gitRemote.stdout) || process.env.IMAGE_REPO || null;

  return {
    tag,
    version,
    commit,
    repo,
    shortSha: gitShort.ok ? text(gitShort.stdout) : commit.slice(0, 7),
    packageVersion,
  };
}

function envMap(entries) {
  const map = {};
  for (const entry of entries ?? []) {
    const at = entry.indexOf('=');
    if (at < 0) map[entry] = '';
    else map[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return map;
}

function add(checks, name, status, detail) {
  checks.push({ name, status, detail: text(detail) || null });
  const marker = status === 'pass' ? 'ok  ' : status === 'warn' ? 'warn' : status === 'skip' ? 'skip' : 'FAIL';
  console.log(`[${marker}] ${name}${detail ? ` — ${detail}` : ''}`);
}

async function bootApi(checks, pinned, expected) {
  const name = `release-parity-api-${process.pid}`;
  await run('docker', ['rm', '-f', name]);
  const begin = await run('docker', [
    'run', '-d', '--rm', '--name', name, '--network', 'none',
    '-e', `DATABASE_URL=${DUMMY_DATABASE_URL}`,
    '-e', 'APP_ENV=parity',
    '-e', `IMAGE_DIGEST=${expected.digest}`,
    '-e', 'SHUTDOWN_TIMEOUT_MS=2000',
    pinned,
  ], { timeout: 120_000 });

  if (!begin.ok) {
    add(checks, 'boot.api', 'fail', tail(begin.stderr));
    return;
  }

  try {
    let healthy = false;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const probe = await run('docker', ['exec', name, 'wget', '-qO-', 'http://127.0.0.1:3000/healthz'], { timeout: 10_000 });
      if (probe.ok) { healthy = true; break; }
      await new Promise((done) => setTimeout(done, 500));
    }
    if (!healthy) {
      const logs = await run('docker', ['logs', '--tail', '20', name]);
      add(checks, 'boot.api', 'fail', `no /healthz: ${tail(logs.stdout || logs.stderr)}`);
      return;
    }

    const response = await run('docker', ['exec', name, 'wget', '-qO-', 'http://127.0.0.1:3000/api/version'], { timeout: 10_000 });
    let identity = null;
    try { identity = JSON.parse(response.stdout); } catch { identity = null; }
    if (!identity) {
      add(checks, 'boot.api', 'fail', 'the process did not answer /api/version with JSON');
      return;
    }
    const problems = [];
    if (identity.version !== expected.version) problems.push(`version=${identity.version} expected=${expected.version}`);
    if (!sameCommit(identity.gitSha, expected.commit)) problems.push(`gitSha=${identity.gitSha} expected=${expected.commit}`);
    if (identity.imageDigest !== expected.digest) problems.push(`imageDigest=${identity.imageDigest} expected=${expected.digest}`);
    add(checks, 'boot.api', problems.length ? 'fail' : 'pass', problems.join('; ') || `reports ${identity.imageDigest}`);
  } finally {
    await run('docker', ['rm', '-f', name], { timeout: 30_000 });
  }
}

async function bootWorker(checks, pinned, expected) {
  const name = `release-parity-worker-${process.pid}`;
  await run('docker', ['rm', '-f', name]);
  const begin = await run('docker', [
    'run', '-d', '--rm', '--name', name, '--network', 'none',
    '-e', `DATABASE_URL=${DUMMY_DATABASE_URL}`,
    '-e', 'WORKER_POLL_INTERVAL_MS=500',
    pinned,
  ], { timeout: 120_000 });
  if (!begin.ok) {
    add(checks, 'boot.worker', 'fail', tail(begin.stderr));
    return;
  }
  try {
    await new Promise((done) => setTimeout(done, 2000));
    const state = await run('docker', ['inspect', '-f', '{{.State.Running}}', name]);
    const logs = await run('docker', ['logs', '--tail', '30', name]);
    const running = text(state.stdout) === 'true';
    const started = /worker_started/.test(logs.stdout + logs.stderr);
    add(
      checks,
      'boot.worker',
      running && started ? 'pass' : 'fail',
      running && started ? 'started and stayed alive without a database' : `running=${running} started=${started} ${tail(logs.stdout || logs.stderr)}`,
    );
  } finally {
    await run('docker', ['rm', '-f', name], { timeout: 30_000 });
  }
}

async function bootWeb(checks, pinned) {
  const name = `release-parity-web-${process.pid}`;
  await run('docker', ['rm', '-f', name]);
  const begin = await run('docker', [
    'run', '-d', '--rm', '--name', name, '--add-host', 'api:127.0.0.1', pinned,
  ], { timeout: 120_000 });
  if (!begin.ok) {
    add(checks, 'boot.web', 'fail', tail(begin.stderr));
    return;
  }
  try {
    let healthy = false;
    let last = '';
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const probe = await run('docker', ['exec', name, 'wget', '-qO-', 'http://127.0.0.1:8080/healthz'], { timeout: 10_000 });
      last = probe.ok ? probe.stdout : probe.stderr;
      if (probe.ok) { healthy = true; break; }
      await new Promise((done) => setTimeout(done, 500));
    }
    add(checks, 'boot.web', healthy ? 'pass' : 'fail', healthy ? 'nginx answers /healthz' : tail(last));
  } finally {
    await run('docker', ['rm', '-f', name], { timeout: 30_000 });
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(usage());
    process.exit(2);
  }
  if (args.help) {
    console.log(usage());
    return;
  }

  const checks = [];
  const engine = text(process.env.PARITY_ENGINE) || 'local';
  const subject = await resolveSubject(args);
  if (!subject.repo) {
    console.error('cannot derive the registry prefix; pass --repo ghcr.io/<owner>/<repo>');
    process.exit(2);
  }

  console.log(`release verification · engine=${engine} · gate=${args.gate}`);
  console.log(`subject ${subject.repo} · ${subject.tag} · version ${subject.version} · commit ${subject.commit}`);

  const dockerVersion = await run('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 30_000 });
  if (!dockerVersion.ok) {
    add(checks, 'docker.daemon', 'fail', tail(dockerVersion.stderr));
  } else {
    add(checks, 'docker.daemon', 'pass', `server ${text(dockerVersion.stdout)}`);
  }

  const digests = {};
  for (const component of COMPONENTS) {
    const tagRef = `${subject.repo}/${component}:${subject.tag}`;
    const resolved = await run('docker', ['buildx', 'imagetools', 'inspect', '--format', '{{.Manifest.Digest}}', tagRef], { timeout: 120_000 });
    const digest = resolved.ok ? normalizeDigest(resolved.stdout) : null;
    digests[component] = digest;
    add(checks, `registry.resolve.${component}`, digest ? 'pass' : 'fail', digest ?? tail(resolved.stderr));
  }

  let release = null;
  if (args.release) {
    try {
      release = parseReleaseManifest(readFileSync(isAbsolute(args.release) ? args.release : join(root, args.release), 'utf8'));
      add(checks, 'release.read', 'pass', args.release);
    } catch (error) {
      add(checks, 'release.read', 'fail', error.message);
    }
  }
  if (release) {
    add(checks, 'release.version', release.version === subject.version ? 'pass' : 'fail', `${release.version} vs ${subject.version}`);
    add(checks, 'release.commit', sameCommit(release.commit, subject.commit) ? 'pass' : 'fail', `${release.commit} vs ${subject.commit}`);
    for (const component of COMPONENTS) {
      const expected = release.images[component];
      const actual = digests[component];
      const problems = [];
      if (!expected?.digest) problems.push('manifest has no digest');
      else if (expected.digest !== actual) problems.push(`${expected.digest} != ${actual}`);
      if (expected?.repository && expected.repository !== `${subject.repo}/${component}`) {
        problems.push(`repository ${expected.repository}`);
      }
      add(checks, `release.match.${component}`, problems.length ? 'fail' : 'pass', problems.join('; ') || expected.digest);
    }
  }

  if (args.deployed) {
    let deployed = null;
    try {
      deployed = parseDeployedValues(readFileSync(isAbsolute(args.deployed) ? args.deployed : join(root, args.deployed), 'utf8'));
      add(checks, 'deployed.read', 'pass', args.deployed);
    } catch (error) {
      add(checks, 'deployed.read', 'fail', error.message);
    }
    if (deployed) {
      for (const component of COMPONENTS) {
        const actual = digests[component];
        const expected = deployed[component]?.digest ?? null;
        const status = expected === actual ? 'pass' : args.requireDeployed ? 'fail' : 'warn';
        add(
          checks,
          `deployed.match.${component}`,
          status,
          expected === actual ? expected : `deployed=${expected ?? 'missing'} published=${actual ?? 'missing'}`,
        );
      }
    }
  }

  for (const entry of args.expectedDigests) {
    const at = entry.indexOf('=');
    const component = at > 0 ? entry.slice(0, at).trim() : '';
    const expected = at > 0 ? normalizeDigest(entry.slice(at + 1)) : null;
    if (!COMPONENTS.includes(component) || !expected) {
      add(checks, 'expected.override', 'fail', `invalid --expected-digest ${entry}`);
      continue;
    }
    add(
      checks,
      `expected.match.${component}`,
      expected === digests[component] ? 'pass' : 'fail',
      `${expected} vs ${digests[component] ?? 'missing'}`,
    );
  }

  const inspected = {};
  for (const component of COMPONENTS) {
    const digest = digests[component];
    if (!digest) continue;
    const pinned = `${subject.repo}/${component}@${digest}`;
    const pull = await run('docker', ['pull', pinned], { timeout: 600_000 });
    if (!pull.ok) {
      add(checks, `pull.${component}`, 'fail', tail(pull.stderr));
      continue;
    }
    add(checks, `pull.${component}`, 'pass', pinned);

    const inspect = await run('docker', ['image', 'inspect', pinned], { timeout: 60_000 });
    if (!inspect.ok) {
      add(checks, `inspect.${component}`, 'fail', tail(inspect.stderr));
      continue;
    }
    const [image] = JSON.parse(inspect.stdout);
    inspected[component] = image;
    const labels = image?.Config?.Labels ?? {};
    const env = envMap(image?.Config?.Env);
    const problems = [];
    if (!(image?.RepoDigests ?? []).includes(pinned)) problems.push('RepoDigests does not contain the pinned reference');
    if (labels['org.opencontainers.image.version'] !== subject.version) {
      problems.push(`label version=${labels['org.opencontainers.image.version'] ?? 'missing'}`);
    }
    if (!sameCommit(labels['org.opencontainers.image.revision'], subject.commit)) {
      problems.push(`label revision=${labels['org.opencontainers.image.revision'] ?? 'missing'}`);
    }
    if (env.APP_VERSION !== subject.version) problems.push(`APP_VERSION=${env.APP_VERSION ?? 'missing'}`);
    if (component !== 'web' && !sameCommit(env.GIT_SHA, subject.commit)) {
      problems.push(`GIT_SHA=${env.GIT_SHA ?? 'missing'}`);
    }
    add(checks, `inspect.${component}`, problems.length ? 'fail' : 'pass', problems.join('; ') || 'digest, labels and baked env agree');
  }

  if (digests.api) await bootApi(checks, `${subject.repo}/api@${digests.api}`, { ...subject, digest: digests.api });
  if (digests.worker) await bootWorker(checks, `${subject.repo}/worker@${digests.worker}`, { ...subject, digest: digests.worker });
  if (digests.web) await bootWeb(checks, `${subject.repo}/web@${digests.web}`);

  if (!args.skipScan) {
    const trivy = text(process.env.TRIVY_IMAGE) || DEFAULT_TRIVY;
    const socket = text(process.env.DOCKER_SOCK) || '/var/run/docker.sock';
    for (const component of COMPONENTS) {
      const digest = digests[component];
      if (!digest) continue;
      const scan = await run('docker', [
        'run', '--rm',
        '-v', `${socket}:/var/run/docker.sock`,
        // The vulnerability database is ~100 MB. Without a cache every scan
        // re-downloads it; with it, the second engine in the parity drill
        // reuses exactly what the first one fetched.
        '-v', 'release-parity-trivy-cache:/root/.cache/trivy',
        trivy, 'image',
        '--severity', 'CRITICAL',
        '--ignore-unfixed',
        '--exit-code', '1',
        '--no-progress', '--quiet',
        `${subject.repo}/${component}@${digest}`,
      ], { timeout: 600_000 });
      add(
        checks,
        `scan.${component}`,
        scan.ok ? 'pass' : 'fail',
        scan.ok ? 'no fixable CRITICAL vulnerability' : tail(scan.stdout || scan.stderr),
      );
    }
  }

  const aggregate = aggregateChecks(checks, args.gate);
  const result = {
    kind: 'release-verification',
    generatedAt: new Date().toISOString(),
    engine,
    gateMode: args.gate,
    subject: {
      repo: subject.repo,
      tag: subject.tag,
      version: subject.version,
      commit: subject.commit,
    },
    digests,
    release: release ? { version: release.version, commit: release.commit, source: args.release } : null,
    deployed: args.deployed
      ? { source: args.deployed, required: args.requireDeployed }
      : null,
    checks,
    result: aggregate.result,
    failed: aggregate.failed,
    warnings: aggregate.warnings,
    wouldBlock: aggregate.wouldBlock,
    durationMs: Date.now() - startedAt,
  };

  if (args.out) writeFileSync(args.out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(RESULT_PREFIX + JSON.stringify(result));
  if (aggregate.wouldBlock && args.gate === 'shadow') {
    console.log(`shadow gate: this would have blocked a release (${aggregate.failed.join(', ')})`);
  }
  process.exitCode = aggregate.exitCode;
}

main().catch((error) => {
  console.error(error.stack ?? error.message ?? String(error));
  process.exitCode = 2;
});
