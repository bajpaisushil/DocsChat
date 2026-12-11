import { ParseError } from '../ingest/types.js';

/** The version (or its job) disappeared mid-processing — e.g. the user deleted it. Not a failure. */
export class IngestionCancelled extends Error {
  constructor(message = 'The document version no longer exists.') {
    super(message);
    this.name = 'IngestionCancelled';
  }
}

/** Processing was asked to stop (shutdown, serverless deadline, lost lock). The job is resumable. */
export class IngestionInterrupted extends Error {
  constructor(message = 'Processing was interrupted.') {
    super(message);
    this.name = 'IngestionInterrupted';
  }
}

export const GENERIC_FAILURE_MESSAGE = 'Something went wrong while processing this file. Try again.';
/** Serverless only: every attempt hit the invocation deadline before the file was processed. */
export const OUT_OF_TIME_MESSAGE =
  'This file takes longer to process than this server allows. Try a smaller file, or split it into parts.';

export type FailureDecision =
  | { action: 'fail'; userMessage: string }
  | { action: 'retry'; delayMs: number }
  | { action: 'cancelled' };

/** run_after = now() + 15 s · 2^attempts */
export function backoffMs(attempts: number): number {
  return 15_000 * 2 ** Math.max(0, Math.min(attempts, 10));
}

/**
 * What to do with a job whose pipeline threw. Permanent parse errors fail immediately with the
 * parser's user message; anything else is retried with backoff until max_attempts, then fails with
 * a generic message (internal error text is never shown to users).
 */
export function decideFailure(err: unknown, attempts: number, maxAttempts: number): FailureDecision {
  if (err instanceof IngestionCancelled) return { action: 'cancelled' };
  if (err instanceof ParseError && err.permanent) return { action: 'fail', userMessage: err.userMessage };
  if (attempts < maxAttempts) return { action: 'retry', delayMs: backoffMs(attempts) };
  if (err instanceof ParseError) return { action: 'fail', userMessage: err.userMessage };
  return { action: 'fail', userMessage: GENERIC_FAILURE_MESSAGE };
}

/** Short, content-free description of an error for jobs.last_error and logs. */
export function describeError(err: unknown): string {
  if (err instanceof ParseError) return `ParseError: ${err.userMessage}`.slice(0, 500);
  if (err instanceof Error) return `${err.name}: ${err.message}`.slice(0, 500);
  return 'Unknown error';
}
