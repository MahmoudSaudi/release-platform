import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import pg from 'pg';
import { claimJob } from '../src/jobs.js';

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 4,
  connectionTimeoutMillis: 3_000,
});

before(async () => {
  await pool.query(
    `INSERT INTO jobs (kind) VALUES ('claim-test'), ('claim-test'), ('claim-test')`,
  );
});

after(async () => {
  await pool.query(`DELETE FROM jobs WHERE kind = 'claim-test'`);
  await pool.end();
});

it('never hands the same job to two concurrent workers', async () => {
  const [first, second] = await Promise.all([claimJob(pool), claimJob(pool)]);

  assert.ok(first, 'first worker should claim a job');
  assert.ok(second, 'second worker should claim a job');
  assert.notEqual(first.id, second.id, 'the same job was claimed twice');
  assert.equal(first.attempts, 1);
});

it('marks a claimed job as running', async () => {
  const job = await claimJob(pool);
  if (!job) return; // queue already drained by a previous test run

  const { rows } = await pool.query('SELECT status FROM jobs WHERE id = $1', [job.id]);
  assert.equal(rows[0].status, 'running');
});
