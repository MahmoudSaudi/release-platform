import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

/**
 * Migration runner.
 *
 * Design constraints that matter more than the code:
 *
 * 1. One migration at a time, cluster-wide: a PostgreSQL advisory lock. Two
 *    replicas starting together (or a Job retrying) must not race.
 * 2. Each file runs in its own transaction. A failed file leaves no partial
 *    schema and no row in schema_migrations.
 * 3. Applied files are immutable: the checksum is stored, and editing a file
 *    that already ran is a hard failure, not a silent skip. Otherwise "what is
 *    this database" stops being answerable.
 * 4. It waits for the database instead of exiting: on a cold cluster postgres
 *    is not up when the Job starts.
 */

const log = (level, msg, extra = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));

const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR ?? path.resolve('db/migrations');
const WAIT_SECONDS = Number(process.env.MIGRATION_WAIT_SECONDS ?? 120);
// Arbitrary but permanent: changing it would allow two runners to overlap.
const LOCK_KEY = 728_119_001;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checksum = (sql) => createHash('sha256').update(sql).digest('hex');

async function connectWithRetry() {
  if (!process.env.DATABASE_URL) {
    log('fatal', 'missing_database_url');
    process.exit(2);
  }

  const deadline = Date.now() + WAIT_SECONDS * 1000;
  let lastError;

  for (;;) {
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: 1,
      connectionTimeoutMillis: 3_000,
    });
    try {
      const client = await pool.connect();
      client.release();
      return pool;
    } catch (err) {
      lastError = err.message;
      await pool.end().catch(() => {});
      if (Date.now() >= deadline) {
        log('fatal', 'database_unreachable', { waited_s: WAIT_SECONDS, error: lastError });
        process.exit(2);
      }
      log('warn', 'database_unreachable_retrying', { error: lastError });
      await sleep(2_000);
    }
  }
}

async function listMigrations() {
  const files = (await readdir(MIGRATIONS_DIR))
    .filter((file) => file.endsWith('.sql'))
    .sort();

  if (files.length === 0) {
    log('fatal', 'no_migrations_found', { dir: MIGRATIONS_DIR });
    process.exit(2);
  }
  return files;
}

async function ensureLedger(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     TEXT PRIMARY KEY,
      checksum    TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

async function status(client, files) {
  const { rows } = await client.query('SELECT version, applied_at FROM schema_migrations');
  const applied = new Map(rows.map((row) => [row.version, row.applied_at]));
  for (const file of files) {
    const version = file.replace(/\.sql$/, '');
    const at = applied.get(version);
    console.log(`${at ? 'applied' : 'pending'}  ${version}${at ? `  at ${at.toISOString()}` : ''}`);
  }
}

async function main() {
  const wantStatus = process.argv.includes('--status');
  const files = await listMigrations();
  const pool = await connectWithRetry();
  const client = await pool.connect();

  try {
    // Do not block forever behind another runner; a stuck migration is a bug,
    // not something to wait out.
    await client.query("SET lock_timeout = '30s'");
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);

    await ensureLedger(client);
    const { rows } = await client.query('SELECT version, checksum FROM schema_migrations');
    const applied = new Map(rows.map((row) => [row.version, row.checksum]));

    if (wantStatus) {
      await status(client, files);
      return 0;
    }

    let count = 0;
    for (const file of files) {
      const version = file.replace(/\.sql$/, '');
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      const sum = checksum(sql);
      const previous = applied.get(version);

      if (previous !== undefined) {
        if (previous !== sum) {
          log('fatal', 'migration_edited_after_apply', {
            version,
            applied_checksum: previous,
            current_checksum: sum,
            hint: 'add a new migration instead of editing an applied one',
          });
          return 1;
        }
        continue;
      }

      const started = Date.now();
      log('info', 'migration_started', { version });
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (version, checksum, duration_ms) VALUES ($1, $2, $3)',
          [version, sum, Date.now() - started],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        log('fatal', 'migration_failed', { version, error: err.message });
        return 1;
      }
      count += 1;
      log('info', 'migration_applied', { version, duration_ms: Date.now() - started });
    }

    log('info', 'migrations_complete', { applied_now: count, known: files.length });
    return 0;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    client.release();
    await pool.end().catch(() => {});
  }
}

// The exit code is assigned here, not inside main(): a `return` inside the
// try block would skip an assignment placed after the finally.
main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    log('fatal', 'migrate_crashed', { error: err.message });
    process.exit(1);
  });
