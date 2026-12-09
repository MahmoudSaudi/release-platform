// PostgreSQL SQLSTATE classes and socket errors that mean "a dependency is
// unavailable", not "this process has a bug".
//
// The distinction is operationally useful: a 5xx caused by a database restart
// must be retryable (503 + Retry-After), because the correct client reaction is
// to wait, not to page someone about an application exception.
const DEPENDENCY_SQLSTATE_PREFIXES = [
  '08', // connection exception
  '53', // insufficient resources (too many connections, out of memory)
  '57', // operator intervention (shutdown, cannot connect now)
  '58', // system error
];

const DEPENDENCY_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND']);

export function isDependencyError(err) {
  if (!err) return false;
  if (DEPENDENCY_ERROR_CODES.has(err.code)) return true;
  if (typeof err.code === 'string' && DEPENDENCY_SQLSTATE_PREFIXES.some((p) => err.code.startsWith(p))) {
    return true;
  }
  // pg wraps the socket error; the outer error is generic.
  return isDependencyError(err.cause);
}
