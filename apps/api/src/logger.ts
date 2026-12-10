import { pino } from 'pino';
import { config } from './config.js';

/**
 * Structured logger. Privacy rule: never log document text, chunk content, prompts, answers,
 * passwords, cookies or API keys — log ids, counts and timings only. The redact list is a
 * safety net, not a licence to pass content in.
 */
export const logger = pino({
  level: config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
  base: { service: 'docschat-api' },
  redact: {
    paths: [
      'req.headers.cookie',
      'req.headers.authorization',
      'res.headers["set-cookie"]',
      '*.password',
      '*.passwordHash',
      '*.apiKey',
      '*.content',
      '*.prompt',
      '*.text',
    ],
    censor: '[redacted]',
  },
});

export type Logger = typeof logger;
