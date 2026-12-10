/**
 * Pure helpers shared by the release verifier and its contract tests.
 *
 * Nothing here touches Docker or the network: the rules of the gate must be
 * testable on a machine without a daemon. The CLI (scripts/verify-release.mjs)
 * is the only place that executes anything.
 */

export const COMPONENTS = Object.freeze(['api', 'worker', 'web']);

export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export const RESULT_PREFIX = 'PARITY_RESULT ';

/** Accept a bare digest or `image@sha256:...`; return null when invalid. */
export function normalizeDigest(value) {
  const text = String(value ?? '').trim();
  if (text.length === 0) return null;
  const at = text.lastIndexOf('@');
  const candidate = at >= 0 ? text.slice(at + 1) : text;
  return DIGEST_PATTERN.test(candidate) ? candidate : null;
}

/** Split an immutable reference into its two halves. Never guesses. */
export function splitImageRef(value) {
  const text = String(value ?? '').trim();
  const at = text.lastIndexOf('@');
  if (at < 0) return { repository: text || null, digest: null };
  return {
    repository: text.slice(0, at) || null,
    digest: normalizeDigest(text.slice(at + 1)),
  };
}

/**
 * Parse the manifest written by scripts/write-release.mjs.
 * The manifest is the Actions attestation: it says what was built.
 */
export function parseReleaseManifest(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('release manifest must be a JSON object');
  }
  const images = {};
  for (const component of COMPONENTS) {
    const ref = data.images?.[component];
    images[component] = typeof ref === 'string' && ref.trim() ? splitImageRef(ref) : null;
  }
  return {
    version: typeof data.version === 'string' ? data.version : null,
    commit: typeof data.commit === 'string' ? data.commit : null,
    images,
  };
}

/**
 * Read the deployed identity out of values-local.yaml.
 *
 * A YAML parser would be a dependency for four keys. Instead this is a
 * deliberately narrow scanner: it only understands the `images.<component>`
 * block, and the chart tests fail loudly if that block loses its shape.
 */
export function parseDeployedValues(text) {
  const images = {};
  let current = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const component = line.match(/^\s{2}(api|worker|web):\s*(?:#.*)?$/);
    if (component) {
      current = component[1];
      images[current] = { repository: null, digest: null };
      continue;
    }
    if (!current) continue;
    if (/^\s{0,2}\S/.test(line) && !/^\s{4}/.test(line)) {
      current = null;
      continue;
    }
    const repository = line.match(/^\s{4}repository:\s*["']?([^"'#\s]+)["']?/);
    if (repository) images[current].repository = repository[1];
    const digest = line.match(/^\s{4}digest:\s*["']?([^"'#\s]+)["']?/);
    if (digest) images[current].digest = normalizeDigest(digest[1]);
  }
  return images;
}

/** Parse the machine-readable result from a console log. Last one wins. */
export function parseResultLine(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    // Jenkins' timestamper prefixes every line with `[ISO-8601] `. The marker
    // is the contract, not the start of the line.
    const at = lines[index].indexOf(RESULT_PREFIX);
    if (at < 0) continue;
    try {
      return JSON.parse(lines[index].slice(at + RESULT_PREFIX.length));
    } catch {
      // A truncated line can appear at the end of a streamed console log.
      // Keep walking backwards to the last complete result.
      continue;
    }
  }
  return null;
}

/**
 * The gate rule, in one place:
 * a `fail` is a failure in every mode; `shadow` only changes what the process
 * exits with, never what the evidence says.
 */
export function aggregateChecks(checks, gateMode = 'enforce') {
  if (!['shadow', 'enforce'].includes(gateMode)) {
    throw new Error(`unknown gate mode: ${gateMode}`);
  }
  const failed = checks.filter((check) => check.status === 'fail').map((check) => check.name);
  const warnings = checks.filter((check) => check.status === 'warn').map((check) => check.name);
  const result = failed.length === 0 ? 'pass' : 'fail';
  const wouldBlock = result === 'fail';
  const exitCode = wouldBlock && gateMode === 'enforce' ? 1 : 0;
  return { result, failed, warnings, wouldBlock, exitCode };
}

/** Compare what two engines saw. Different environments, same claims. */
export function compareEngines(left, right) {
  const differences = [];
  const leftDigests = left?.digests ?? {};
  const rightDigests = right?.digests ?? {};

  for (const component of COMPONENTS) {
    if (leftDigests[component] !== rightDigests[component]) {
      differences.push(
        `digest.${component}: ${leftDigests[component] ?? 'missing'} != ${rightDigests[component] ?? 'missing'}`,
      );
    }
  }

  const names = new Set();
  for (const check of [...(left?.checks ?? []), ...(right?.checks ?? [])]) names.add(check.name);
  const leftStatus = new Map((left?.checks ?? []).map((check) => [check.name, check.status]));
  const rightStatus = new Map((right?.checks ?? []).map((check) => [check.name, check.status]));
  for (const name of [...names].sort()) {
    const a = leftStatus.get(name) ?? 'missing';
    const b = rightStatus.get(name) ?? 'missing';
    if (a !== b) differences.push(`check.${name}: ${a} != ${b}`);
  }

  if ((left?.result ?? 'missing') !== (right?.result ?? 'missing')) {
    differences.push(`result: ${left?.result ?? 'missing'} != ${right?.result ?? 'missing'}`);
  }

  return { agree: differences.length === 0, differences };
}
