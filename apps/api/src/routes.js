import { Router } from 'express';
import { config } from './config.js';
import { ping, pool, schemaReady } from './db.js';
import { isReady } from './state.js';

export const router = Router();

const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

// Liveness: "is the process alive?". Must NOT touch the database,
// otherwise a DB blip would restart every pod.
router.get('/healthz', (req, res) => {
  res.json({ status: 'ok', uptime_s: Math.round(process.uptime()) });
});

// Readiness: "may I receive traffic right now?".
router.get(
  '/readyz',
  wrap(async (req, res) => {
    if (!isReady()) {
      return res.status(503).json({ status: 'draining' });
    }
    try {
      await ping();
    } catch (err) {
      return res.status(503).json({ status: 'not_ready', error: err.message });
    }
    // Reachable database, wrong schema = still not safe to serve.
    if (!(await schemaReady())) {
      return res.status(503).json({ status: 'migrating' });
    }
    return res.json({ status: 'ready' });
  }),
);

// Build identity: the proof that what you tested is what you deployed.
router.get('/api/version', (req, res) => {
  res.json({
    version: config.version,
    gitSha: config.gitSha,
    env: config.env,
    imageDigest: config.imageDigest,
    node: process.version,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  });
});

router.get(
  '/api/items',
  wrap(async (req, res) => {
    const { rows } = await pool.query(
      'SELECT id, name, note, created_at FROM items ORDER BY id DESC LIMIT 100',
    );
    res.json({ items: rows });
  }),
);

router.post(
  '/api/items',
  wrap(async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 1 || name.length > 80) {
      return res.status(400).json({ error: 'name must be between 1 and 80 characters' });
    }
    // Added in migration 0002. Optional, so clients written against the
    // previous release keep working unchanged.
    const rawNote = req.body?.note;
    if (rawNote !== undefined && (typeof rawNote !== 'string' || rawNote.length > 500)) {
      return res.status(400).json({ error: 'note must be a string of at most 500 characters' });
    }
    const note = typeof rawNote === 'string' && rawNote.trim() ? rawNote.trim() : null;

    const { rows } = await pool.query(
      'INSERT INTO items (name, note) VALUES ($1, $2) RETURNING id, name, note, created_at',
      [name, note],
    );
    return res.status(201).json(rows[0]);
  }),
);

router.delete(
  '/api/items/:id',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'invalid id' });
    }
    const { rowCount } = await pool.query('DELETE FROM items WHERE id = $1', [id]);
    if (rowCount === 0) {
      return res.status(404).json({ error: 'not found' });
    }
    return res.status(204).end();
  }),
);

router.post(
  '/api/jobs',
  wrap(async (req, res) => {
    const kind = typeof req.body?.kind === 'string' && req.body.kind ? req.body.kind : 'echo';
    const payload = req.body?.payload ?? { message: `job at ${new Date().toISOString()}` };
    const { rows } = await pool.query(
      'INSERT INTO jobs (kind, payload) VALUES ($1, $2) RETURNING id, kind, status, created_at',
      [kind, payload],
    );
    return res.status(202).json(rows[0]);
  }),
);

router.get(
  '/api/jobs',
  wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT id, kind, status, attempts, result, created_at, updated_at
         FROM jobs ORDER BY id DESC LIMIT 20`,
    );
    res.json({ jobs: rows });
  }),
);

router.get(
  '/api/jobs/:id',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'invalid id' });
    }
    const { rows } = await pool.query('SELECT * FROM jobs WHERE id = $1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'not found' });
    }
    return res.json(rows[0]);
  }),
);
