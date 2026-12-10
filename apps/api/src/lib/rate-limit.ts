import type { Request, RequestHandler, Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { ApiErrorBody } from '@docschat/shared';
import { getUser } from '../auth/middleware.js';
import { logger } from '../logger.js';

/** Requests allowed per window (SPEC §11). Tests may lower them. */
export interface RateLimits {
  /** signup + login, per IP per 15 minutes */
  auth: number;
  /** chat messages, per user per minute */
  messages: number;
  /** upload creations, per user per minute */
  uploads: number;
  /** API key tests (and saves, which test first), per user per minute */
  keyTests: number;
}

export const DEFAULT_RATE_LIMITS: RateLimits = { auth: 20, messages: 30, uploads: 60, keyTests: 10 };

const TOO_MANY: ApiErrorBody = {
  error: { code: 'rate_limited', message: 'Too many requests. Please wait a moment and try again.' },
};

const limiterLogger = {
  warn: (error: unknown) => logger.warn({ err: error instanceof Error ? error.message : 'unknown' }, 'rate limiter'),
  error: (error: unknown) => logger.error({ err: error instanceof Error ? error.message : 'unknown' }, 'rate limiter'),
};

function base(windowMs: number, limit: number) {
  return {
    windowMs,
    limit,
    standardHeaders: 'draft-8' as const,
    legacyHeaders: false,
    logger: limiterLogger,
    handler: (_req: Request, res: Response) => {
      res.status(429).json(TOO_MANY);
    },
  };
}

/** Per client IP (IPv6 grouped by subnet). */
export function ipRateLimit(windowMs: number, limit: number): RequestHandler {
  return rateLimit(base(windowMs, limit));
}

/** Per signed-in user; must run after requireUser. */
export function userRateLimit(windowMs: number, limit: number): RequestHandler {
  return rateLimit({
    ...base(windowMs, limit),
    keyGenerator: (req) => {
      try {
        return `user:${getUser(req).id}`;
      } catch {
        return `ip:${ipKeyGenerator(req.ip ?? '0.0.0.0')}`;
      }
    },
  });
}
