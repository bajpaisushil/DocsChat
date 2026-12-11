import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { getDeadline, waitUntil } from '@vercel/functions';
import { deleteExpiredSessions } from '../auth/sessions.js';
import type { PipelineDeps } from '../deps-types.js';
import { runIngestion } from '../ingest/pipeline.js';
import { logger as rootLogger, type Logger } from '../logger.js';
import { OUT_OF_TIME_MESSAGE, decideFailure, describeError } from './errors.js';
import {
  HEARTBEAT_INTERVAL_MS,
  claimJob,
  completeJob,
  deleteAbandonedUploads,
  failJob,
  heartbeat,
  markVersionFailed,
  markVersionQueued,
  recoverStaleJobs,
  releaseJob,
  retryJob,
} from './queue.js';

export function newWorkerId(): string {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

export type RunOneResult = 'idle' | 'processed';

export interface RunOneOptions {
  workerId: string;
  /** Abort = stop after the current batch and hand the job back (shutdown / deadline). */
  stopSignal?: AbortSignal;
  /**
   * Serverless: a stop is the invocation deadline, not a shutdown, so the interrupted attempt
   * counts and the last one fails the job. Otherwise a file that cannot be processed inside one
   * invocation would be started again for as long as someone keeps the documents page open.
   */
  interruptionCounts?: boolean;
  log?: Logger;
}

/**
 * Claims one job and runs it to an outcome: done, retry with backoff, failed, cancelled (its
 * version was deleted), or released (we were asked to stop; another run resumes it).
 */
export async function runOneJob(deps: PipelineDeps, opts: RunOneOptions): Promise<RunOneResult> {
  const log = opts.log ?? rootLogger;
  const job = await claimJob(opts.workerId);
  if (!job) return 'idle';

  const lost = new AbortController();
  const signal = opts.stopSignal ? AbortSignal.any([opts.stopSignal, lost.signal]) : lost.signal;
  const beat = setInterval(() => {
    heartbeat(job.id, opts.workerId)
      .then((owned) => {
        if (!owned) lost.abort();
      })
      .catch(() => undefined);
  }, HEARTBEAT_INTERVAL_MS);
  beat.unref();

  const started = Date.now();
  const ids = { jobId: job.id, versionId: job.version_id, attempt: job.attempts };
  try {
    const outcome = await runIngestion(job, { ...deps, signal });
    await completeJob(job.id, opts.workerId);
    log.info({ ...ids, outcome, ms: Date.now() - started }, 'ingestion finished');
  } catch (err) {
    if (lost.signal.aborted) {
      // Deleted with its version, or reclaimed after going stale: not ours to touch any more.
      log.warn(ids, 'job lock lost; leaving the job alone');
      return 'processed';
    }
    if (opts.stopSignal?.aborted) {
      if (opts.interruptionCounts && job.attempts >= job.max_attempts) {
        await markVersionFailed(job.user_id, job.version_id, OUT_OF_TIME_MESSAGE);
        await failJob(job.id, opts.workerId, 'out of time on every attempt');
        log.warn(ids, 'ingestion ran out of time on its last attempt');
      } else {
        await releaseJob(job.id, opts.workerId, { refundAttempt: !opts.interruptionCounts });
        log.info(ids, 'job released for resumption');
      }
      return 'processed';
    }
    const decision = decideFailure(err, job.attempts, job.max_attempts);
    const reason = describeError(err);
    if (decision.action === 'cancelled') {
      await completeJob(job.id, opts.workerId);
      log.info(ids, 'ingestion cancelled: version no longer exists');
    } else if (decision.action === 'retry') {
      await markVersionQueued(job.user_id, job.version_id);
      await retryJob(job.id, opts.workerId, decision.delayMs, reason);
      log.warn({ ...ids, err: reason, retryInMs: decision.delayMs }, 'ingestion failed; will retry');
    } else {
      await markVersionFailed(job.user_id, job.version_id, decision.userMessage);
      await failJob(job.id, opts.workerId, reason);
      log.warn({ ...ids, err: reason }, 'ingestion failed');
    }
  } finally {
    clearInterval(beat);
  }
  return 'processed';
}

/** Periodic chores: crash recovery, abandoned uploads, expired sessions. */
export async function maintenance(log: Logger = rootLogger, opts: { housekeeping: boolean } = { housekeeping: true }) {
  const recovered = await recoverStaleJobs();
  if (recovered) log.warn({ recovered }, 're-queued stale jobs');
  if (!opts.housekeeping) return;
  const uploads = await deleteAbandonedUploads();
  if (uploads) log.info({ uploads }, 'deleted abandoned uploads');
  await deleteExpiredSessions();
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // aborted: wake up early
  }
}

export interface WorkerLoopOptions {
  signal: AbortSignal;
  workerId?: string;
  pollIntervalMs?: number;
  log?: Logger;
}

/**
 * The worker process loop: one job at a time (CPU-bound). On abort (SIGTERM) the current job stops
 * after its current batch and is released; then the loop returns.
 */
export async function runWorkerLoop(deps: PipelineDeps, opts: WorkerLoopOptions): Promise<void> {
  const log = opts.log ?? rootLogger;
  const workerId = opts.workerId ?? newWorkerId();
  const pollMs = opts.pollIntervalMs ?? 1_000;
  let nextRecovery = 0;
  let nextHousekeeping = 0;
  log.info({ workerId }, 'job worker started');
  while (!opts.signal.aborted) {
    try {
      const now = Date.now();
      if (now >= nextRecovery) {
        const housekeeping = now >= nextHousekeeping;
        await maintenance(log, { housekeeping });
        nextRecovery = now + 30_000;
        if (housekeeping) nextHousekeeping = now + 10 * 60_000;
      }
      const result = await runOneJob(deps, { workerId, stopSignal: opts.signal, log });
      if (result === 'idle') await sleep(pollMs, opts.signal);
    } catch (err) {
      log.error({ err: describeError(err) }, 'job loop error');
      await sleep(5_000, opts.signal);
    }
  }
  log.info({ workerId }, 'job worker stopped');
}

export interface JobRunner {
  /** Start draining in the background if not already (inline mode). Never throws. */
  kick(): void;
  /** Drain until the queue is empty (or the time budget ends); shares an in-flight drain. */
  drain(): Promise<void>;
  readonly draining: boolean;
}

export interface JobRunnerOptions {
  workerId?: string;
  log?: Logger;
  /** Stop claiming/working this long before the serverless deadline. */
  deadlineMarginMs?: number;
  /** Upper bound for one drain when the platform reports no deadline. */
  maxDrainMs?: number;
  runOne?: typeof runOneJob;
  /** Runs before each drain (default: stale-job recovery). */
  beforeDrain?: () => Promise<unknown>;
}

/**
 * Inline runner for JOB_RUNNER=inline (Vercel): the API process drains the queue itself, kept alive
 * with waitUntil. One drain at a time per instance; other instances coordinate through SKIP LOCKED.
 */
export function createJobRunner(deps: PipelineDeps, opts: JobRunnerOptions = {}): JobRunner {
  const log = opts.log ?? rootLogger;
  const workerId = opts.workerId ?? newWorkerId();
  const runOne = opts.runOne ?? runOneJob;
  const margin = opts.deadlineMarginMs ?? 20_000;
  const maxDrainMs = opts.maxDrainMs ?? Number.POSITIVE_INFINITY;
  const beforeDrain = opts.beforeDrain ?? (() => maintenance(log, { housekeeping: false }));
  let current: Promise<void> | null = null;

  async function drainOnce(): Promise<void> {
    const stop = new AbortController();
    const deadline = getDeadline();
    const budgetEnd = Math.min(deadline ? deadline.getTime() - margin : Number.POSITIVE_INFINITY, Date.now() + maxDrainMs);
    const timer = Number.isFinite(budgetEnd) ? setTimeout(() => stop.abort(), Math.max(0, budgetEnd - Date.now())) : null;
    timer?.unref();
    try {
      await beforeDrain();
      while (!stop.signal.aborted) {
        const result = await runOne(deps, { workerId, stopSignal: stop.signal, interruptionCounts: true, log });
        if (result === 'idle') break;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function start(): Promise<void> {
    current ??= drainOnce()
      .catch((err: unknown) => {
        log.error({ err: describeError(err) }, 'inline job drain failed');
      })
      .finally(() => {
        current = null;
      });
    return current;
  }

  return {
    kick() {
      try {
        waitUntil(start());
      } catch (err) {
        log.error({ err: describeError(err) }, 'could not start the inline job drain');
      }
    },
    drain: start,
    get draining() {
      return current !== null;
    },
  };
}
