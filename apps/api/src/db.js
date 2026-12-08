import pg from 'pg';
import { config } from './config.js';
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

export async function waitForDb({ attempts = 30, delayMs = 1000 } = {}) {
  for (let i = 1; i <= attempts; i += 1) {
    try {
      await ping();
      return;
    } catch (err) {
      log('warn', 'db_not_ready', { attempt: i, error: err.message });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error('database did not become ready in time');
}
