import pg from 'pg';
import { config } from './config.js';
import { REQUIRED_SCHEMA_VERSION } from './schema.js';
import { log } from './util.js';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 3_000,
});

// BIGINT (OID 20) is returned as a string by default to avoid precision loss.
// Our ids stay far below 2^53, so parse them as numbers and keep the JSON
// contract numeric instead of leaking "id": "12" to clients.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));

pool.on('error', (err) => {
  log('error', 'db_idle_client_error', { error: err.message });
});

export async function ping() {
  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
    return true;
  } finally {
    client.release();
  }
}

/**
 * True when the schema this build needs has been applied.
 *
 * A pod that talks to a database without its migrations is ready in the TCP
 * sense and broken in the API sense. Readiness must reflect the API.
 */
export async function schemaReady() {
  try {
    const { rows } = await pool.query(
      'SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = $1) AS ok',
      [REQUIRED_SCHEMA_VERSION],
    );
    return rows[0].ok === true;
  } catch {
    // The ledger table itself may not exist yet.
    return false;
  }
}

/**
 * Wait for the database, forever.
 *
 * Giving up and exiting is what turns a slow database start into a CrashLoop:
 * the process is healthy, only its dependency is late. Readiness stays false
 * while we wait, so no traffic arrives; /healthz keeps the container alive.
 */
export async function waitForDb({ initialDelayMs = 250, maxDelayMs = 5000 } = {}) {
  let delay = initialDelayMs;

  for (let attempt = 1; ; attempt += 1) {
    try {
      await ping();
      return;
    } catch (err) {
      // Loud at first, then throttled: an unreachable database must be visible
      // in the logs without flooding them.
      if (attempt <= 5 || attempt % 10 === 0) {
        log('warn', 'db_not_ready', { attempt, retry_in_ms: delay, error: err.message });
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, maxDelayMs);
    }
  }
}

