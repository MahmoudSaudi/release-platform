/**
 * Claims exactly one queued job atomically.
 *
 * SKIP LOCKED is what makes it safe to run N workers in parallel:
 * a worker never waits for, and never double-processes, a row another
 * worker already holds.
 */
export async function claimJob(pool) {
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
