import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  aggregateChecks,
  compareEngines,
  normalizeDigest,
  parseDeployedValues,
  parseReleaseManifest,
  parseResultLine,
  splitImageRef,
} from './lib/release-verify.mjs';

const digest = (char) => `sha256:${char.repeat(64)}`;

test('normalizeDigest accepts a bare digest and a pinned reference', () => {
  assert.equal(normalizeDigest(digest('a')), digest('a'));
  assert.equal(normalizeDigest(`ghcr.io/o/r/api@${digest('b')}`), digest('b'));
  assert.equal(normalizeDigest(` ${digest('c')} `), digest('c'));
});

test('normalizeDigest rejects what is not an immutable digest', () => {
  assert.equal(normalizeDigest('latest'), null);
  assert.equal(normalizeDigest('sha256:abc'), null);
  assert.equal(normalizeDigest(digest('A')), null);
  assert.equal(normalizeDigest(''), null);
  assert.equal(normalizeDigest(null), null);
});

test('splitImageRef keeps repository and digest apart', () => {
  assert.deepEqual(splitImageRef(`ghcr.io/o/r/api@${digest('d')}`), {
    repository: 'ghcr.io/o/r/api',
    digest: digest('d'),
  });
  assert.deepEqual(splitImageRef('ghcr.io/o/r/api:sha-1234567'), {
    repository: 'ghcr.io/o/r/api:sha-1234567',
    digest: null,
  });
});

test('parseReleaseManifest reads the Actions attestation', () => {
  const manifest = parseReleaseManifest(
    JSON.stringify({
      version: '0.3.3',
      commit: '64561135e9dc84a29140ae8fffc0f546fcfdabad',
      images: {
        api: `ghcr.io/o/r/api@${digest('1')}`,
        worker: `ghcr.io/o/r/worker@${digest('2')}`,
        web: `ghcr.io/o/r/web@${digest('3')}`,
      },
    }),
  );
  assert.equal(manifest.version, '0.3.3');
  assert.equal(manifest.images.api.digest, digest('1'));
  assert.equal(manifest.images.web.repository, 'ghcr.io/o/r/web');
  assert.equal(manifest.images.worker.digest, digest('2'));
});

test('parseReleaseManifest tolerates missing components without inventing values', () => {
  const manifest = parseReleaseManifest(JSON.stringify({ version: '1.0.0', images: {} }));
  assert.equal(manifest.images.api, null);
  assert.equal(manifest.commit, null);
});

test('parseDeployedValues reads only the images block', () => {
  const values = [
    'environment: local',
    '',
    'images:',
    '  api:',
    '    repository: ghcr.io/o/r/api',
    `    digest: ${digest('4')}`,
    '  worker:',
    '    repository: ghcr.io/o/r/worker',
    `    digest: "${digest('5')}"`,
    '  web:',
    '    repository: ghcr.io/o/r/web',
    `    digest: ${digest('6')}`,
    '',
    'postgres:',
    '  digest: should-be-ignored',
  ].join('\n');
  const deployed = parseDeployedValues(values);
  assert.equal(deployed.api.digest, digest('4'));
  assert.equal(deployed.worker.digest, digest('5'));
  assert.equal(deployed.web.repository, 'ghcr.io/o/r/web');
  assert.equal(deployed.api.repository, 'ghcr.io/o/r/api');
});

test('parseResultLine returns the last valid result in the log', () => {
  const log = [
    'noise',
    `PARITY_RESULT {"result":"fail","digests":{"api":"${digest('7')}"}}`,
    'more noise',
    `[2026-12-10T16:28:33.305Z] PARITY_RESULT {"result":"pass","digests":{"api":"${digest('8')}"}}`,
    'PARITY_RESULT not-json',
  ].join('\n');
  assert.equal(parseResultLine(log).result, 'pass');
  assert.equal(parseResultLine('nothing here'), null);
});

test('aggregateChecks fails on fail and shadow only softens the exit code', () => {
  const checks = [
    { name: 'a', status: 'pass' },
    { name: 'b', status: 'fail' },
    { name: 'c', status: 'warn' },
  ];
  const enforce = aggregateChecks(checks, 'enforce');
  assert.equal(enforce.result, 'fail');
  assert.equal(enforce.exitCode, 1);
  assert.deepEqual(enforce.failed, ['b']);
  assert.deepEqual(enforce.warnings, ['c']);

  const shadow = aggregateChecks(checks, 'shadow');
  assert.equal(shadow.result, 'fail');
  assert.equal(shadow.wouldBlock, true);
  assert.equal(shadow.exitCode, 0);
});

test('aggregateChecks rejects an unknown mode instead of guessing', () => {
  assert.throws(() => aggregateChecks([], 'report'), /unknown gate mode/);
});

test('compareEngines accepts identical claims and names every difference', () => {
  const left = {
    digests: { api: digest('a'), worker: digest('b'), web: digest('c') },
    checks: [
      { name: 'registry.api', status: 'pass' },
      { name: 'scan.api', status: 'pass' },
    ],
    result: 'pass',
  };
  assert.deepEqual(compareEngines(left, structuredClone(left)), { agree: true, differences: [] });

  const right = structuredClone(left);
  right.digests.api = digest('f');
  right.checks[1].status = 'fail';
  right.result = 'fail';
  const compared = compareEngines(left, right);
  assert.equal(compared.agree, false);
  assert.ok(compared.differences.some((entry) => entry.startsWith('digest.api')));
  assert.ok(compared.differences.some((entry) => entry.startsWith('check.scan.api')));
  assert.ok(compared.differences.some((entry) => entry.startsWith('result')));
});

test('the committed evidence shape still parses', () => {
  // Guard against a refactor silently changing the files reviewers read.
  const release = JSON.parse(
    readFileSync(new URL('../docs/evidence/actions-release-v0.3.3.json', import.meta.url), 'utf8'),
  );
  const manifest = parseReleaseManifest(JSON.stringify(release));
  assert.equal(manifest.version, '0.3.3');
  for (const component of ['api', 'worker', 'web']) {
    assert.ok(manifest.images[component].digest, `${component} digest missing`);
  }
});
