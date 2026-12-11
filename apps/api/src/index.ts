import type { Server } from 'node:http';
import { attachDatabasePool } from '@vercel/functions';
import type { ApiErrorBody } from '@docschat/shared';
import express, { type ErrorRequestHandler, type Express } from 'express';
import { createApp } from './app.js';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { closePool, pool } from './db/pool.js';
import { createDeps, warmup } from './deps.js';
import { logger } from './logger.js';

/**
 * HTTP server entry.
 *  - docker / local: migrate, warm the models in the background, listen on PORT, shut down gracefully.
 *  - Vercel (zero-config Express): export the app as default and never call listen(); migrations
 *    run once per instance before the first request is served.
 */

const isVercel = Boolean(process.env.VERCEL);
const app = createApp(createDeps());

function serverlessEntry(inner: Express): Express {
  attachDatabasePool(pool);
  let ready: Promise<unknown> | null = null;
  const outer = express();
  outer.disable('x-powered-by');
  outer.use((_req, _res, next) => {
    ready ??= migrate((m) => logger.info(m)).catch((err: unknown) => {
      ready = null; // try again on the next request
      throw err;
    });
    ready.then(
      () => next(),
      (err: unknown) => next(err),
    );
  });
  outer.use(inner);
  // Errors from the migration gate above never reach the inner app's JSON error handler.
  const startupError: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
    logger.error({ err: err instanceof Error ? err.message : 'unknown' }, 'request failed before reaching the app');
    const body: ApiErrorBody = {
      error: {
        code: 'unavailable',
        message: 'The service is starting up or the database is unavailable. Please try again in a moment.',
      },
    };
    res.status(503).json(body);
  };
  outer.use(startupError);
  return outer;
}

async function main(): Promise<void> {
  await migrate((m) => logger.info(m));
  warmup().catch((err: unknown) => logger.warn({ err: err instanceof Error ? err.message : 'unknown' }, 'warmup failed'));

  const server: Server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT, deployment: config.DEPLOYMENT, jobRunner: config.JOB_RUNNER }, 'API listening');
  });
  server.on('error', (err) => {
    logger.error({ err: err.message }, 'HTTP server error');
    process.exit(1);
  });

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) {
      logger.warn('second signal: exiting now');
      process.exit(1);
    }
    stopping = true;
    logger.info({ signal }, 'shutting down');
    // Stop accepting connections; in-flight requests (including SSE answers) get 10 s to finish.
    server.close(() => {
      closePool()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    });
    server.closeIdleConnections();
    setTimeout(() => {
      server.closeAllConnections();
    }, 10_000).unref();
    setTimeout(() => process.exit(1), 15_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const entry: Express = isVercel ? serverlessEntry(app) : app;

if (!isVercel) {
  main().catch((err: unknown) => {
    logger.error({ err: err instanceof Error ? err.message : 'unknown' }, 'API failed to start');
    process.exit(1);
  });
}

export default entry;
