import { migrate } from './db/migrate.js';
import { closePool } from './db/pool.js';
import { createDeps, warmup } from './deps.js';
import { runWorkerLoop } from './jobs/runner.js';
import { logger } from './logger.js';

/**
 * Ingestion worker process: migrate, warm the models, then drain the jobs table one job at a time.
 * SIGTERM/SIGINT: the current job stops after its current batch and is handed back to the queue
 * (the pipeline is resumable), then the process exits. A second signal exits immediately.
 */

const stop = new AbortController();
let stopping = false;

function onSignal(signal: string): void {
  if (stopping) {
    logger.warn('second signal: exiting now');
    process.exit(1);
  }
  stopping = true;
  logger.info({ signal }, 'worker stopping after the current batch');
  stop.abort();
}

process.on('SIGTERM', () => onSignal('SIGTERM'));
process.on('SIGINT', () => onSignal('SIGINT'));

async function main(): Promise<void> {
  await migrate((m) => logger.info(m));
  const deps = createDeps();
  // Models load in the background; a job that needs them before they are ready loads them itself.
  warmup().catch((err: unknown) => logger.warn({ err: err instanceof Error ? err.message : 'unknown' }, 'warmup failed'));
  await runWorkerLoop(deps, { signal: stop.signal });
}

main()
  .catch((err: unknown) => {
    logger.error({ err: err instanceof Error ? err.message : 'unknown' }, 'worker crashed');
    process.exitCode = 1;
  })
  .finally(() => {
    closePool()
      .catch(() => undefined)
      .finally(() => process.exit());
  });
