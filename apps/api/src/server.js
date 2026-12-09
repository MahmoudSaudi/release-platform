import { createApp } from './app.js';
import { config } from './config.js';
import { pool, waitForDb } from './db.js';
import { setReady } from './state.js';
import { log } from './util.js';

const app = createApp();

let shuttingDown = false;
const server = app.listen(config.port, () => {
  log('info', 'api_listening', { port: config.port, version: config.version, env: config.env });
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  // 1) Fail readiness so the proxy/Service removes us from rotation.
  setReady(false);
  log('info', 'shutdown_started', { signal, timeout_ms: config.shutdownTimeoutMs });

  // 2) Stop accepting new connections, let in-flight requests finish.
  const forceTimer = setTimeout(() => {
    log('error', 'shutdown_forced', { timeout_ms: config.shutdownTimeoutMs });
    process.exit(1);
  }, config.shutdownTimeoutMs);
  forceTimer.unref();

  server.close(async () => {
    try {
      await pool.end();
      log('info', 'shutdown_complete', { signal });
      process.exit(0);
    } catch (err) {
      log('error', 'shutdown_pool_error', { error: err.message });
      process.exit(1);
    }
  });

  // server.close() stops new connections but leaves idle keep-alive sockets
  // open until their timeout. Those are exactly the connections a proxy like
  // nginx pools and reuses: closing them now makes the proxy reconnect to a
  // ready pod instead of writing into a dying one. This is the difference
  // between "graceful on paper" and zero 5xx during a rollout.
  server.closeIdleConnections?.();
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    shutdown(signal).catch((err) => {
      log('error', 'shutdown_failed', { error: err.message });
      process.exit(1);
    });
  });
}

waitForDb()
  .then(() => {
    setReady(true);
    log('info', 'api_ready');
  })
  .catch((err) => {
    // waitForDb retries forever, so this is a programming error, not a DB
    // outage. Surface it without taking the process down: /healthz still
    // answers, and readiness explains the state to the orchestrator.
    log('error', 'startup_wait_failed', { error: err.message });
  });
