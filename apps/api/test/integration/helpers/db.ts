import { migrate } from '../../../src/db/migrate.js';
import { closePool, systemDb } from '../../../src/db/pool.js';

const TABLES = [
  'message_citations',
  'messages',
  'conversations',
  'chunks',
  'file_parts',
  'jobs',
  'document_versions',
  'documents',
  'user_api_keys',
  'user_ai_settings',
  'user_rag_settings',
  'sessions',
  'users',
  'app_settings',
];

/** Migrate the test database and empty every table (call in beforeAll of each test file). */
export async function resetDatabase(): Promise<void> {
  await migrate();
  await systemDb.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
}

export async function closeDatabase(): Promise<void> {
  await closePool();
}

/** Test-only row counts via the owner role (bypasses RLS on purpose, to prove rows are gone). */
export async function countRows(table: string, where = 'true', params: unknown[] = []): Promise<number> {
  if (!TABLES.includes(table)) throw new Error(`unknown table ${table}`);
  const { rows } = await systemDb.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, params);
  return rows[0]?.n ?? 0;
}

export { systemDb };
