import { defineConfig } from 'vitest/config';

const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://docschat:docschat@localhost:5433/docschat_test';
const TEST_RAG_DB =
  process.env.TEST_RAG_DATABASE_URL ?? 'postgres://docschat:docschat@localhost:5433/docschat_test_rag';

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts', 'src/**/*.test.ts'],
          environment: 'node',
          env: { NODE_ENV: 'test' },
          testTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          exclude: ['test/integration/rag/**'],
          environment: 'node',
          env: { NODE_ENV: 'test', DATABASE_URL: TEST_DB, JOB_RUNNER: 'worker', DEPLOYMENT: 'local' },
          // Integration tests share one Postgres database; run files serially.
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'integration-rag',
          include: ['test/integration/rag/**/*.test.ts'],
          environment: 'node',
          env: { NODE_ENV: 'test', DATABASE_URL: TEST_RAG_DB },
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
