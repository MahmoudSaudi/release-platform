import { randomUUID } from 'node:crypto';
import express from 'express';
import { config } from './config.js';
import { pool, waitForDb } from './db.js';
import { metrics, renderMetrics } from './metrics.js';
import { router } from './routes.js';
import { setReady } from './state.js';
import { log } from './util.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '100kb' }));

// Correlate logs across nginx -> api. Nginx already sends X-Request-Id.
app.use((req, res, next) => {
  const id = req.headers['x-request-id'] ?? randomUUID();
  req.id = id;
  res.setHeader('X-Request-Id', id);

  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    metrics.observeRequest(req.method, res.statusCode, durationMs);
    log('info', 'http', {
      id,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      duration_ms: Math.round(durationMs),
    });
  });

  next();
});

app.get('/metrics', (req, res) => {
  res.type('text/plain; version=0.0.4');
  res.send(renderMetrics({ version: config.version, env: config.env }));
});

app.use(router);

app.use((req, res) => {
  res.status(404).json({ error: 'not found' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  log('error', 'unhandled_error', { id: req.id, error: err.message });
  res.status(500).json({ error: 'internal error' });
});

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
    log('fatal', 'startup_failed', { error: err.message });
    process.exit(1);
  });
