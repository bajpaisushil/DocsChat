import cookieParser from 'cookie-parser';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import type { ApiErrorBody } from '@docschat/shared';
import { requireUser } from './auth/middleware.js';
import { SESSION_COOKIE } from './auth/sessions.js';
import { config } from './config.js';
import type { AppDeps } from './deps-types.js';
import { csrfProtection } from './lib/csrf.js';
import { toErrorResponse } from './lib/error-response.js';
import { DEFAULT_RATE_LIMITS, ipRateLimit, userRateLimit, type RateLimits } from './lib/rate-limit.js';
import { logger } from './logger.js';
import { authRouter } from './routes/auth.js';
import { conversationsRouter } from './routes/conversations.js';
import { documentsRouter } from './routes/documents.js';
import { healthRouter } from './routes/health.js';
import { settingsRouter } from './routes/settings.js';
import { systemRouter } from './routes/system.js';
import { uploadsRouter } from './routes/uploads.js';

/**
 * The HTTP app. It only knows the module CONTRACTS (AppDeps): src/deps.ts wires the real
 * implementations, tests pass deterministic fakes.
 */

export interface AppOptions {
  /** Override SPEC §11 rate limits (tests). */
  rateLimits?: Partial<RateLimits>;
}

const MINUTE = 60_000;

function stripQuery(url: string | undefined): string {
  return (url ?? '').split('?')[0] ?? '';
}

const NOT_FOUND: ApiErrorBody = { error: { code: 'not_found', message: 'Not found.' } };

export function createApp(deps: AppDeps, options: AppOptions = {}): Express {
  const limits = { ...DEFAULT_RATE_LIMITS, ...options.rateLimits };
  const app = express();

  // Behind the Next.js rewrite / docker network / Vercel edge: trust private-network proxies only.
  app.set('trust proxy', config.DEPLOYMENT === 'vercel' ? 1 : 'loopback, linklocal, uniquelocal');
  app.disable('x-powered-by');
  app.set('etag', false);

  app.use(
    pinoHttp({
      logger,
      // Never log bodies, cookies or query strings — method, path, status and timing only.
      serializers: {
        req: (req: { id?: unknown; method?: string; url?: string }) => ({
          id: req.id,
          method: req.method,
          url: stripQuery(req.url),
        }),
        res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
      },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : 'info'),
      autoLogging: { ignore: (req) => stripQuery(req.url) === '/api/health' },
    }),
  );
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cookieParser());
  app.use(csrfProtection(config.appOrigins, SESSION_COOKIE));
  app.use(express.json({ limit: '1mb' }));

  // Rate limiters are created once, at app initialisation (express-rate-limit requirement).
  const authLimiter = ipRateLimit(15 * MINUTE, limits.auth);
  const messageLimiter = userRateLimit(MINUTE, limits.messages);
  // Its own counter: an answer from the browser model must not eat into the questions a user may ask.
  const browserAnswerLimiter = userRateLimit(MINUTE, limits.messages);
  const uploadLimiter = userRateLimit(MINUTE, limits.uploads);
  const keyTestLimiter = userRateLimit(MINUTE, limits.keyTests);

  // Public routes.
  app.use('/api/health', healthRouter());
  app.use('/api/auth', authRouter(authLimiter));

  // Everything else requires a session.
  const authed: RequestHandler[] = [requireUser];
  app.use('/api/documents', authed, documentsRouter(deps, uploadLimiter));
  app.use('/api/uploads', authed, uploadsRouter(deps, uploadLimiter));
  app.use('/api/conversations', authed, conversationsRouter(deps, messageLimiter, browserAnswerLimiter));
  app.use('/api/settings', authed, settingsRouter(deps, keyTestLimiter));
  app.use('/api/system', authed, systemRouter(deps));

  app.use((_req, res) => {
    res.status(404).json(NOT_FOUND);
  });

  const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
    const { status, body, unexpected } = toErrorResponse(err);
    if (unexpected) {
      // Name, message, code and stack only: some library errors carry request data as properties.
      const e = err instanceof Error ? err : new Error('non-error thrown');
      const code = (e as { code?: unknown }).code;
      req.log.error(
        { err: { type: e.name, message: e.message, code: typeof code === 'string' ? code : undefined, stack: e.stack } },
        'request failed',
      );
    }
    if (res.headersSent) {
      // Streaming responses (SSE, file download) cannot change status any more.
      res.destroy();
      return;
    }
    if (status === 401 && body.error.code === 'unauthorized') res.setHeader('Cache-Control', 'no-store');
    res.status(status).json(body);
  };
  app.use(errorHandler);

  return app;
}
