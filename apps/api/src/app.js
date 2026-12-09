import { randomUUID } from 'node:crypto';
import express from 'express';
import { config } from './config.js';
import { isDependencyError } from './errors.js';
import { metrics, renderMetrics } from './metrics.js';
import { router } from './routes.js';
import { log } from './util.js';

/**
 * Builds the Express app without opening a port or touching the database.
 * Keeping the app separate from the process is what makes it testable.
 */
export function createApp() {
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

  // Four arguments are required for Express to treat this as an error handler.
  app.use((err, req, res, _next) => {
    // A dependency being down is not this process's bug. Report it as
    // retryable so clients (and proxies) behave correctly, and so the error
    // rate tells you which layer actually failed.
    if (isDependencyError(err)) {
      log('warn', 'dependency_unavailable', { id: req.id, error: err.message });
      res.setHeader('Retry-After', '1');
      return res.status(503).json({ error: 'dependency unavailable' });
    }
    log('error', 'unhandled_error', { id: req.id, error: err.message });
    return res.status(500).json({ error: 'internal error' });
  });

  return app;
}
