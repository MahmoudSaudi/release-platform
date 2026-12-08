import pg from 'pg';

const config = {
  databaseUrl: process.env.DATABASE_URL,
  pollMs: Number(process.env.WORKER_POLL_INTERVAL_MS ?? 1000),
  jobMs: Number(process.env.WORKER_JOB_DURATION_MS ?? 1500),
  version: process.env.APP_VERSION ?? '0.0.0',
};

if (!config.databaseUrl) {
  console.error(JSON.stringify({ level: 'fatal', msg: 'missing DATABASE_URL' }));
  process.exit(1);
}

const log = (level, msg, extra = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));

const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 4,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 3_000,
});

pool.on('error', (err) => log('error', 'db_idle_client_error', { error: err.message }));

let running = true;
let currentJobId = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Claim exactly one queued job atomically. SKIP LOCKED is what makes it safe
 * to run N workers in parallel without double-processing.
 */
async function claim() {
  const { rows } = await pool.query(
    `UPDATE jobs
        SET status = 'running', attempts = attempts + 1, updated_at = now()
      WHERE id = (
        SELECT id FROM jobs
         WHERE status = 'queued'
         ORDER BY id
         LIMIT 1
         FOR UPDATE SKIP LOCKED
      )
      RETURNING id, kind, payload, attempts`,
  );
  return rows[0] ?? null;
}

async function loop() {
  log('info', 'worker_started', { version: config.version, poll_ms: config.pollMs });

  while (running) {
    let job = null;
    try {
      job = await claim();
    } catch (err) {
      log('error', 'claim_failed', { error: err.message });
    }

    if (!job) {
      await sleep(config.pollMs);
      continue;
    }

    currentJobId = job.id;
    log('info', 'job_started', { job_id: job.id, kind: job.kind, attempt: job.attempts });

    try {
      await sleep(config.jobMs);
      await pool.query(
        `UPDATE jobs SET status = 'done', result = $2, updated_at = now() WHERE id = $1`,
        [job.id, { processedBy: config.version, durationMs: config.jobMs }],
      );
      log('info', 'job_done', { job_id: job.id });
    } catch (err) {
      await pool.query(
        `UPDATE jobs SET status = 'failed', result = $2, updated_at = now() WHERE id = $1`,
        [job.id, { error: err.message }],
      );
      log('error', 'job_failed', { job_id: job.id, error: err.message });
    } finally {
      currentJobId = null;
    }
  }
}

async function shutdown(signal) {
  if (!running) return;
  running = false;
  log('info', 'worker_stopping', { signal, in_flight_job: currentJobId });

  // Let the in-flight job finish, bounded by the orchestrator grace period.
  const deadline = Date.now() + 15_000;
  while (currentJobId && Date.now() < deadline) {
    await sleep(100);
  }

  await pool.end().catch(() => {});
  log('info', 'worker_stopped', { signal });
  process.exit(0);
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    shutdown(signal).catch((err) => {
      log('error', 'shutdown_failed', { error: err.message });
      process.exit(1);
    });
  });
}

loop().catch(async (err) => {
  log('fatal', 'worker_crashed', { error: err.message });
  await pool.end().catch(() => {});
  process.exit(1);
});
