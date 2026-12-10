#!/usr/bin/env node
/**
 * Prove that the legacy engine and the new engine reach the same conclusion
 * about the same artifact.
 *
 *   host verification (engine=actions)  ─┐
 *                                        ├─ compare digests + check statuses
 *   Jenkins verification (engine=jenkins)┘
 *
 * The comparison is the product of Phase 4. A single green run proves the
 * artifact is good; two engines agreeing proves the migration is safe.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { COMPONENTS, compareEngines, normalizeDigest, parseResultLine } from './lib/release-verify.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const jobName = 'release-platform-parity';

const DEFAULTS = {
  jenkinsUrl: process.env.JENKINS_URL || 'http://127.0.0.1:8081',
  jenkinsUser: process.env.JENKINS_USER || 'admin',
  jenkinsPassword: process.env.JENKINS_ADMIN_PASSWORD || 'parity-local-only',
  gate: process.env.PARITY_GATE || 'shadow',
};

function usage() {
  return `Usage: node scripts/jenkins-parity.mjs [options]

  --root <dir>              repository root (default: this checkout)
  --repo <owner/repo>       registry prefix (default: derived by the verifier)
  --tag <sha-xxxxxxx>       release tag (default: sha-<git short>)
  --version <x.y.z>         version baked into the artifact
  --commit <sha>            commit baked into the artifact
  --release <file>          Actions attestation (repo-relative)
  --deployed <file>         values file with the deployed digests
  --require-deployed        a lagging deployed digest is a failure
  --expected-digest api=<d> override the api digest (negative test)
  --gate <shadow|enforce>   shadow reports, enforce blocks (default: shadow)
  --skip-host               do not run the Actions-side verification
  --host-result <file>      compare with a previously produced result
  --expect-fail             assert that both engines fail (negative drill)
  --out <file>              evidence path
  --jenkins-url <url>       default: env JENKINS_URL or http://127.0.0.1:8081
  --help                    this text
`;
}

function parseArgs(argv) {
  const args = { gate: DEFAULTS.gate };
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
      case '--root': args.root = value(); break;
      case '--repo': args.repo = value(); break;
      case '--tag': args.tag = value(); break;
      case '--version': args.version = value(); break;
      case '--commit': args.commit = value(); break;
      case '--release': args.release = value(); break;
      case '--deployed': args.deployed = value(); break;
      case '--require-deployed': args.requireDeployed = true; break;
      case '--expected-digest': args.expectedDigest = value(); break;
      case '--gate': args.gate = value(); break;
      case '--skip-host': args.skipHost = true; break;
      case '--host-result': args.hostResult = value(); break;
      case '--expect-fail': args.expectFail = true; break;
      case '--out': args.out = value(); break;
      case '--jenkins-url': args.jenkinsUrl = value(); break;
      case '--help': args.help = true; break;
      default: throw new Error(`unknown option: ${flag}`);
    }
  }
  if (!['shadow', 'enforce'].includes(args.gate)) throw new Error('--gate must be shadow or enforce');
  return args;
}

const asPosix = (path) => path.split('\\').join('/');
const relativeToRoot = (path, repoRoot) => {
  const absolute = isAbsolute(path) ? path : resolve(repoRoot, path);
  const rel = relative(repoRoot, absolute);
  if (rel.startsWith('..')) throw new Error(`${path} is outside the repository root`);
  return asPosix(rel);
};
const text = (value) => String(value ?? '').trim();

function validate(args) {
  const patterns = {
    tag: /^sha-[0-9a-f]{7,40}$/,
    version: /^\d+\.\d+\.\d+$/,
    commit: /^[0-9a-f]{7,40}$/,
    repo: /^[a-z0-9._/-]+$/,
  };
  if (args.tag && !patterns.tag.test(args.tag)) throw new Error(`invalid --tag ${args.tag}`);
  if (args.version && !patterns.version.test(args.version)) throw new Error(`invalid --version ${args.version}`);
  if (args.commit && !patterns.commit.test(args.commit)) throw new Error(`invalid --commit ${args.commit}`);
  if (args.repo && !patterns.repo.test(args.repo)) throw new Error(`invalid --repo ${args.repo}`);
  if (args.expectedDigest) {
    const [component, digest] = args.expectedDigest.split('=');
    // The legacy job exposes a single override parameter (the api digest).
    // Pretending to support worker/web here would verify a different thing on
    // each engine, which is the opposite of parity.
    if (component !== 'api' || !COMPONENTS.includes(component) || !normalizeDigest(digest)) {
      throw new Error(`invalid --expected-digest ${args.expectedDigest} (expected api=sha256:…)`);
    }
  }
}

async function git(args, cwd) {
  return new Promise((done) => {
    execFile('git', args, { cwd, windowsHide: true }, (error, stdout) => {
      done(error ? null : text(stdout));
    });
  });
}

async function resolveSubject(args, repoRoot) {
  const [commit, shortSha, remote] = await Promise.all([
    git(['rev-parse', 'HEAD'], repoRoot),
    git(['rev-parse', '--short=7', 'HEAD'], repoRoot),
    git(['remote', 'get-url', 'origin'], repoRoot),
  ]);
  // The release manifest describes the artifact under test. It is a better
  // default than HEAD, which may already be a commit that has no image.
  let releaseMeta = null;
  if (args.release) {
    try {
      releaseMeta = JSON.parse(readFileSync(resolve(repoRoot, args.release), 'utf8'));
    } catch {
      releaseMeta = null;
    }
  }
  const derivedRepo = (() => {
    const match = text(remote).match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/i);
    return match ? `ghcr.io/${match[1]}/${match[2]}`.toLowerCase() : '';
  })();
  let packageVersion = null;
  try {
    packageVersion = JSON.parse(readFileSync(join(repoRoot, 'apps/api/package.json'), 'utf8')).version ?? null;
  } catch {
    packageVersion = null;
  }
  return {
    tag: text(args.tag) || (shortSha ? `sha-${shortSha}` : ''),
    version: text(args.version) || text(releaseMeta?.version) || text(packageVersion),
    commit: text(args.commit) || text(releaseMeta?.commit) || text(commit),
    repo: text(args.repo) || derivedRepo,
  };
}

async function runHost(args, repoRoot, subject) {
  // Follow --root: the verifier must come from the checkout under test, not
  // from the checkout that happens to contain this orchestrator.
  const argv = [join(repoRoot, 'scripts/verify-release.mjs')];
  if (subject.repo) argv.push('--repo', subject.repo);
  argv.push('--tag', subject.tag, '--version', subject.version, '--commit', subject.commit);
  argv.push('--gate', args.gate);
  if (args.release) argv.push('--release', args.release);
  if (args.deployed) argv.push('--deployed', args.deployed);
  if (args.requireDeployed) argv.push('--require-deployed');
  if (args.expectedDigest) argv.push('--expected-digest', args.expectedDigest);

  console.log('\n=== Actions-side verification (same script, host engine) ===');
  const result = await new Promise((done) => {
    const child = spawn(process.execPath, argv, {
      cwd: repoRoot,
      env: { ...process.env, PARITY_ENGINE: 'actions' },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; process.stdout.write(chunk); });
    child.stderr.on('data', (chunk) => { stderr += chunk; process.stderr.write(chunk); });
    child.on('close', (code) => done({ code, stdout, stderr }));
  });

  const parsed = parseResultLine(result.stdout);
  if (!parsed) throw new Error(`host verification produced no PARITY_RESULT (exit ${result.code})`);
  return parsed;
}

async function json(url, options = {}) {
  // A controller that accepts a connection and then stalls must not hold the
  // drill for its whole 40-minute budget. Every request is bounded.
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000), ...options });
  if (!response.ok) {
    throw new Error(`${options.method ?? 'GET'} ${url} -> ${response.status} ${response.statusText}`);
  }
  return response.json();
}

async function waitForJenkins(base, authorization, deadline) {
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      await json(`${base}/api/json?tree=mode`, { headers: { Authorization: authorization } });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((done) => setTimeout(done, 2000));
    }
  }
  throw new Error(`Jenkins is not reachable at ${base}: ${lastError?.message ?? 'timeout'}`);
}

async function triggerJenkins(args, base, authorization, subject) {
  const crumbResponse = await fetch(`${base}/crumbIssuer/api/json`, {
    headers: { Authorization: authorization },
    signal: AbortSignal.timeout(15_000),
  });
  if (!crumbResponse.ok) throw new Error(`cannot obtain a CSRF crumb: ${crumbResponse.status}`);
  const crumb = await crumbResponse.json();
  const cookies = (crumbResponse.headers.getSetCookie?.() ?? []).map((entry) => entry.split(';')[0]);

  const query = new URLSearchParams({
    REPO: subject.repo,
    TAG: subject.tag,
    GATE_MODE: args.gate,
    EXPECTED_VERSION: subject.version,
    EXPECTED_COMMIT: subject.commit,
    REQUIRE_DEPLOYED: args.requireDeployed ? 'true' : 'false',
    EXPECTED_DIGEST_API: args.expectedDigest ? args.expectedDigest.split('=').slice(1).join('=') : '',
    RELEASE_FILE: args.release ? asPosix(args.release) : '',
  });

  const headers = {
    Authorization: authorization,
    [crumb.crumbRequestField]: crumb.crumb,
  };
  if (cookies.length) headers.Cookie = cookies.join('; ');

  const response = await fetch(`${base}/job/${jobName}/buildWithParameters?${query}`, {
    method: 'POST',
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
  if (![200, 201, 302].includes(response.status)) {
    throw new Error(`trigger failed: ${response.status} ${response.statusText}`);
  }
  const queue = response.headers.get('location');
  if (!queue) throw new Error('trigger succeeded but no queue location was returned');
  return new URL(queue, base).toString();
}

async function waitForBuild(base, authorization, queueUrl, deadline) {
  let buildNumber = null;
  while (Date.now() < deadline) {
    const queue = await json(`${queueUrl}api/json?tree=executable[number],cancelled`, {
      headers: { Authorization: authorization },
    });
    if (queue.cancelled) throw new Error('Jenkins cancelled the build while it was queued');
    if (queue.executable?.number) { buildNumber = queue.executable.number; break; }
    await new Promise((done) => setTimeout(done, 2000));
  }
  if (!buildNumber) throw new Error('Jenkins never started the build');

  const buildUrl = `${base}/job/${jobName}/${buildNumber}`;
  console.log(`\n=== Jenkins-side verification (build #${buildNumber}) ===`);
  let printed = 0;
  let lastState = null;
  while (Date.now() < deadline) {
    const state = await json(`${buildUrl}/api/json?tree=number,building,result,duration`, {
      headers: { Authorization: authorization },
    });
    lastState = state;

    const response = await fetch(`${buildUrl}/consoleText`, {
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) {
      const consoleText = await response.text();
      if (consoleText.length > printed) {
        process.stdout.write(consoleText.slice(printed));
        printed = consoleText.length;
      }
    }
    if (!state.building) break;
    await new Promise((done) => setTimeout(done, 4000));
  }

  const response = await fetch(`${buildUrl}/consoleText`, {
    headers: { Authorization: authorization },
    signal: AbortSignal.timeout(15_000),
  });
  const consoleText = response.ok ? await response.text() : '';
  if (consoleText.length > printed) process.stdout.write(consoleText.slice(printed));

  const parsed = parseResultLine(consoleText);
  if (!parsed) {
    throw new Error(`Jenkins build #${buildNumber} produced no PARITY_RESULT (result ${lastState?.result})`);
  }
  return { buildNumber, buildUrl, jenkinsResult: lastState?.result ?? null, parsed, consoleText };
}

function planOutcome({ expectFail, gate, parity, actions, jenkins }) {
  const bothFailed = actions?.result === 'fail' && jenkins?.result === 'fail';
  const bothPassed = actions?.result === 'pass' && jenkins?.result === 'pass';

  if (!parity.agree) {
    return { outcome: 'parity-failed', exitCode: 1, reason: 'the engines disagree' };
  }
  if (!actions) {
    if (jenkins?.result === 'pass') {
      return { outcome: 'single-engine-pass', exitCode: 0, reason: 'the host engine was skipped; Jenkins verified the artifact' };
    }
    return gate === 'shadow'
      ? { outcome: 'would-block', exitCode: 0, reason: 'Jenkins rejected the artifact; shadow does not block' }
      : { outcome: 'blocked', exitCode: 1, reason: 'Jenkins rejected the artifact' };
  }
  if (expectFail) {
    return bothFailed
      ? { outcome: 'negative-pass', exitCode: 0, reason: 'both engines rejected the wrong digest' }
      : { outcome: 'negative-failed', exitCode: 1, reason: 'the gate did not reject the wrong digest' };
  }
  if (bothPassed) return { outcome: 'pass', exitCode: 0, reason: 'both engines agree on a valid artifact' };
  if (bothFailed) {
    return gate === 'shadow'
      ? { outcome: 'would-block', exitCode: 0, reason: 'both engines agree the artifact is invalid; shadow does not block' }
      : { outcome: 'blocked', exitCode: 1, reason: 'both engines agree the artifact is invalid' };
  }
  return { outcome: 'parity-failed', exitCode: 1, reason: 'the engines disagree' };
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
  validate(args);

  const startedAt = Date.now();
  const repoRoot = args.root ? resolve(args.root) : root;
  // Jenkins sees the repository at /workspace, so both engines must be given
  // the same repo-relative path. An absolute path inside the checkout is
  // converted; anything outside it is refused rather than silently skipped.
  if (args.release) args.release = relativeToRoot(args.release, repoRoot);
  if (args.deployed) args.deployed = relativeToRoot(args.deployed, repoRoot);
  const subject = await resolveSubject(args, repoRoot);
  if (!subject.tag || !subject.version || !subject.commit) {
    throw new Error('could not resolve tag/version/commit; pass them explicitly');
  }
  if (args.release && !existsSync(resolve(repoRoot, args.release))) {
    throw new Error(`release manifest not found: ${args.release}`);
  }
  if (args.deployed && !existsSync(resolve(repoRoot, args.deployed))) {
    throw new Error(`deployed values not found: ${args.deployed}`);
  }

  console.log(`parity drill · gate=${args.gate} · expectFail=${Boolean(args.expectFail)}`);
  console.log(`subject ${subject.repo || '(derived)'} · ${subject.tag} · ${subject.version} · ${subject.commit}`);

  let actions = null;
  if (args.hostResult) {
    const loaded = JSON.parse(readFileSync(resolve(repoRoot, args.hostResult), 'utf8'));
    actions = loaded.engines?.actions ?? loaded;
    console.log(`loaded the Actions-side result from ${args.hostResult}`);
  } else if (!args.skipHost) {
    actions = await runHost(args, repoRoot, subject);
  }

  // Use the subject the verifier resolved (it can fill gaps from git/package.json).
  if (actions?.subject) {
    subject.repo = actions.subject.repo;
    subject.tag = actions.subject.tag;
    subject.version = actions.subject.version;
    subject.commit = actions.subject.commit;
  }

  const base = text(args.jenkinsUrl || DEFAULTS.jenkinsUrl).replace(/\/+$/, '');
  const authorization = `Basic ${Buffer.from(`${DEFAULTS.jenkinsUser}:${DEFAULTS.jenkinsPassword}`).toString('base64')}`;
  // A controller that is down must fail in minutes, not consume the whole
  // build budget before reporting that it was never reachable.
  await waitForJenkins(base, authorization, Date.now() + 3 * 60 * 1000);
  const deadline = Date.now() + 40 * 60 * 1000;
  const queueUrl = await triggerJenkins(args, base, authorization, subject);
  const build = await waitForBuild(base, authorization, queueUrl, deadline);

  const parity = actions
    ? compareEngines(actions, build.parsed)
    : { agree: true, differences: ['host verification skipped'] };
  const plan = planOutcome({ expectFail: args.expectFail, gate: args.gate, parity, actions, jenkins: build.parsed });

  const evidence = {
    kind: args.expectFail ? 'jenkins-parity-negative' : 'jenkins-parity',
    generatedAt: new Date().toISOString(),
    subject: {
      repo: subject.repo,
      tag: subject.tag,
      version: subject.version,
      commit: subject.commit,
    },
    gateMode: args.gate,
    expectFail: Boolean(args.expectFail),
    engines: {
      actions: actions ?? { skipped: true },
      jenkins: {
        buildNumber: build.buildNumber,
        buildUrl: build.buildUrl,
        buildResult: build.jenkinsResult,
        ...build.parsed,
      },
    },
    parity,
    outcome: plan.outcome,
    reason: plan.reason,
    wouldBlock: build.parsed.result === 'fail' || actions?.result === 'fail',
    durationMs: Date.now() - startedAt,
  };

  const out = args.out
    || join('docs/evidence', `${args.expectFail ? 'jenkins-parity-negative' : `jenkins-parity-${subject.tag}`}.json`);
  const outPath = resolve(repoRoot, out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);

  console.log('\n=== parity ===');
  console.log(`actions: ${actions?.result ?? 'skipped'} (${actions?.digests?.api ?? 'no api digest'})`);
  console.log(`jenkins: ${build.parsed.result} (${build.parsed.digests?.api ?? 'no api digest'})`);
  console.log(`agree: ${parity.agree}${parity.agree ? '' : ` — ${parity.differences.join(', ')}`}`);
  console.log(`outcome: ${plan.outcome} — ${plan.reason}`);
  console.log(`evidence: ${out}`);

  process.exitCode = plan.exitCode;
}

main().catch((error) => {
  console.error(`\nparity drill failed: ${error.message}`);
  process.exitCode = 2;
});
