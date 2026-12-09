import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * The migrator is the one component whose bugs are unrecoverable (a half
 * applied schema is not "retry-able"), so it gets real tests against a real
 * PostgreSQL, in a throwaway database.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const migrateScript = path.resolve(here, '../src/migrate.js');
const baseUrl = process.env.DATABASE_URL;

let admin;
let dbName;
let dbUrl;
let migrationsDir;
let skipReason = null;

function runMigrate(env = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [migrateScript],
      { env: { ...process.env, DATABASE_URL: dbUrl, MIGRATIONS_DIR: migrationsDir, ...env } },
      (error, stdout, stderr) => {
        resolve({ code: error?.code ?? 0, stdout, stderr });
      },
    );
  });
}

function events(stdout) {
  return stdout
    .split('\n')
    .filter((line) => line.trim().startsWith('{'))
    .map((line) => JSON.parse(line));
}

async function query(sql, params) {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return await client.query(sql, params);
  } finally {
    await client.end();
  }
}

before(async () => {
  if (!baseUrl) {
    skipReason = 'DATABASE_URL is not set';
    return;
  }

  dbName = `mig_test_${Date.now()}`;
  try {
    admin = new pg.Client({ connectionString: baseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
  } catch (err) {
    skipReason = `cannot create a throwaway database: ${err.message}`;
    return;
  }

  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  dbUrl = url.toString();

  migrationsDir = await mkdtemp(path.join(tmpdir(), 'migrations-'));
  await writeFile(path.join(migrationsDir, '0001_create.sql'), 'CREATE TABLE widgets (id serial primary key, name text);\n');
  await writeFile(path.join(migrationsDir, '0002_add_note.sql'), 'ALTER TABLE widgets ADD COLUMN note text;\n');
});

after(async () => {
  if (migrationsDir) await rm(migrationsDir, { recursive: true, force: true });
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  }
});

describe('migration runner', () => {
  it('applies every pending file in order and records a checksum', async (t) => {
    if (skipReason) return t.skip(skipReason);

    const result = await runMigrate();
    assert.equal(result.code, 0, result.stderr || result.stdout);

    const applied = events(result.stdout).filter((e) => e.msg === 'migration_applied');
    assert.deepEqual(
      applied.map((e) => e.version),
      ['0001_create', '0002_add_note'],
    );

    const columns = await query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'widgets' ORDER BY ordinal_position`,
    );
    assert.deepEqual(
      columns.rows.map((row) => row.column_name),
      ['id', 'name', 'note'],
    );

    const ledger = await query('SELECT version, checksum FROM schema_migrations ORDER BY version');
    assert.equal(ledger.rowCount, 2);
    assert.match(ledger.rows[0].checksum, /^[0-9a-f]{64}$/);
  });

  it('is idempotent: a second run applies nothing', async (t) => {
    if (skipReason) return t.skip(skipReason);

    const result = await runMigrate();
    assert.equal(result.code, 0, result.stderr || result.stdout);

    const complete = events(result.stdout).find((e) => e.msg === 'migrations_complete');
    assert.equal(complete.applied_now, 0);
    assert.equal(complete.known, 2);
  });

  it('refuses to run when an applied migration was edited', async (t) => {
    if (skipReason) return t.skip(skipReason);

    const file = path.join(migrationsDir, '0001_create.sql');
    const original = await readFile(file, 'utf8');
    await writeFile(file, `${original}-- edited after being applied\n`);

    try {
      const result = await runMigrate();
      assert.equal(result.code, 1, 'an edited migration must fail the run');
      const fatal = events(result.stdout).find((e) => e.msg === 'migration_edited_after_apply');
      assert.ok(fatal, 'expected migration_edited_after_apply');
      assert.equal(fatal.version, '0001_create');
    } finally {
      await writeFile(file, original);
    }
  });

  it('rolls a failed migration back and records nothing', async (t) => {
    if (skipReason) return t.skip(skipReason);

    const file = path.join(migrationsDir, '0003_broken.sql');
    await writeFile(
      file,
      'CREATE TABLE will_vanish (id int);\nSELECT this_function_does_not_exist();\n',
    );

    try {
      const result = await runMigrate();
      assert.equal(result.code, 1);
      assert.ok(events(result.stdout).some((e) => e.msg === 'migration_failed'));

      const table = await query("SELECT to_regclass('public.will_vanish') AS name");
      assert.equal(table.rows[0].name, null, 'the failed migration must leave no table behind');

      const ledger = await query("SELECT 1 FROM schema_migrations WHERE version = '0003_broken'");
      assert.equal(ledger.rowCount, 0, 'the failed migration must not be recorded');
    } finally {
      await rm(file, { force: true });
    }
  });
});
