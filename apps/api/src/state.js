// Readiness is not liveness. On SIGTERM we flip this to false so the proxy
// stops routing to us while in-flight requests drain.
let ready = false;

export function setReady(value) {
  ready = Boolean(value);
}

export function isReady() {
  return ready;
}
