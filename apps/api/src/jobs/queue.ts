import { systemDb, withTenant } from '../db/pool.js';
import { GENERIC_FAILURE_MESSAGE } from './errors.js';

/**
 * Durable job queue on the `jobs` table. Claiming, heartbeats and job bookkeeping run as the
 * system role (the queue spans all users); anything touching a user's document rows goes through
 * withTenant(job.user_id).
 */

export const HEARTBEAT_INTERVAL_MS = 10_000;
export const STALE_AFTER_SECONDS = 90;
export const ABANDONED_UPLOAD_HOURS = 2;

export interface ClaimedJob {
  id: string;
  user_id: string;
  version_id: string;
  attempts: number;
  max_attempts: number;
}

export async function claimJob(workerId: string): Promise<ClaimedJob | null> {
  const { rows } = await systemDb.query<ClaimedJob>(
    `UPDATE jobs
        SET status = 'running', attempts = attempts + 1, locked_by = $1, heartbeat_at = now(), updated_at = now()
      WHERE id = (
        SELECT id FROM jobs
         WHERE status = 'queued' AND run_after <= now()
         ORDER BY created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1)
      RETURNING id, user_id, version_id, attempts, max_attempts`,
    [workerId],
  );
  return rows[0] ?? null;
}

/** false = we no longer own the job (deleted with its version, or reclaimed after going stale). */
export async function heartbeat(jobId: string, workerId: string): Promise<boolean> {
  const res = await systemDb.query(
    `UPDATE jobs SET heartbeat_at = now() WHERE id = $1 AND locked_by = $2 AND status = 'running'`,
    [jobId, workerId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function completeJob(jobId: string, workerId: string): Promise<void> {
  await systemDb.query(
    `UPDATE jobs SET status = 'done', locked_by = NULL, heartbeat_at = NULL, last_error = NULL, updated_at = now()
      WHERE id = $1 AND locked_by = $2`,
    [jobId, workerId],
  );
}

export async function failJob(jobId: string, workerId: string, lastError: string): Promise<void> {
  await systemDb.query(
    `UPDATE jobs SET status = 'failed', locked_by = NULL, heartbeat_at = NULL, last_error = $3, updated_at = now()
      WHERE id = $1 AND locked_by = $2`,
    [jobId, workerId, lastError],
  );
}

export async function retryJob(jobId: string, workerId: string, delayMs: number, lastError: string): Promise<void> {
  await systemDb.query(
    `UPDATE jobs
        SET status = 'queued', locked_by = NULL, heartbeat_at = NULL, last_error = $4, updated_at = now(),
            run_after = now() + make_interval(secs => $3)
      WHERE id = $1 AND locked_by = $2`,
    [jobId, workerId, delayMs / 1000, lastError],
  );
}

/**
 * Give a job back for another run. A worker that is shutting down did nothing wrong, so by default
 * the interrupted attempt does not count. A serverless deadline is different (`refundAttempt:
 * false`): there the attempt stands, or a file that never fits in one invocation would be picked
 * up again forever.
 */
export async function releaseJob(
  jobId: string,
  workerId: string,
  opts: { refundAttempt: boolean } = { refundAttempt: true },
): Promise<void> {
  await systemDb.query(
    `UPDATE jobs
        SET status = 'queued', locked_by = NULL, heartbeat_at = NULL,
            attempts = CASE WHEN $3::boolean THEN GREATEST(attempts - 1, 0) ELSE attempts END,
            run_after = now(), updated_at = now()
      WHERE id = $1 AND locked_by = $2`,
    [jobId, workerId, opts.refundAttempt],
  );
}

/** Version state while a job waits for its next attempt. */
export async function markVersionQueued(userId: string, versionId: string): Promise<void> {
  await withTenant(userId, async (tx) => {
    await tx.query(
      `UPDATE document_versions SET status = 'queued', stage = 'queued'
        WHERE id = $1 AND status IN ('queued', 'processing')`,
      [versionId],
    );
  });
}

export async function markVersionFailed(userId: string, versionId: string, userMessage: string): Promise<void> {
  await withTenant(userId, async (tx) => {
    await tx.query(
      `UPDATE document_versions SET status = 'failed', stage = NULL, error = $2
        WHERE id = $1 AND status IN ('queued', 'processing')`,
      [versionId, userMessage],
    );
  });
}

/**
 * Crash recovery: a running job whose heartbeat is older than 90 s lost its worker. Re-queue it
 * (its work is resumable), or fail it once it has used all attempts — a file that kills the worker
 * every time must not loop forever.
 */
export async function recoverStaleJobs(): Promise<number> {
  const { rows } = await systemDb.query<{ user_id: string; version_id: string; status: 'queued' | 'failed' }>(
    `UPDATE jobs
        SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
            locked_by = NULL, heartbeat_at = NULL, run_after = now(), updated_at = now(),
            last_error = COALESCE(last_error, 'worker stopped responding')
      WHERE status = 'running' AND heartbeat_at < now() - make_interval(secs => $1)
      RETURNING user_id, version_id, status`,
    [STALE_AFTER_SECONDS],
  );
  for (const row of rows) {
    if (row.status === 'failed') await markVersionFailed(row.user_id, row.version_id, GENERIC_FAILURE_MESSAGE);
    else await markVersionQueued(row.user_id, row.version_id);
  }
  return rows.length;
}

/**
 * Housekeeping: uploads still 'uploading' after 2 h were abandoned. Only ids are read with the
 * system role; the deletes run per user under row-level security.
 */
export async function deleteAbandonedUploads(): Promise<number> {
  const { rows } = await systemDb.query<{ user_id: string }>(
    `SELECT DISTINCT user_id FROM document_versions
      WHERE status = 'uploading' AND created_at < now() - make_interval(hours => $1)`,
    [ABANDONED_UPLOAD_HOURS],
  );
  let deleted = 0;
  for (const { user_id } of rows) {
    deleted += await withTenant(user_id, async (tx) => {
      const gone = await tx.query<{ document_id: string }>(
        `DELETE FROM document_versions
          WHERE status = 'uploading' AND created_at < now() - make_interval(hours => $1)
          RETURNING document_id`,
        [ABANDONED_UPLOAD_HOURS],
      );
      const docIds = [...new Set(gone.rows.map((r) => r.document_id))];
      if (docIds.length) {
        await tx.query(
          `DELETE FROM documents d WHERE d.id = ANY($1::uuid[])
              AND NOT EXISTS (SELECT 1 FROM document_versions v WHERE v.document_id = d.id)`,
          [docIds],
        );
      }
      return gone.rowCount ?? 0;
    });
  }
  return deleted;
}
