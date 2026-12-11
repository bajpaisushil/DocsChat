import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
const LOCK_KEY = 4_172_026; // arbitrary constant: serialises concurrent migrators (api + worker)

/**
 * Applies pending `migrations/*.sql` files in filename order, all in one transaction.
 * Safe to call from every process on boot.
 */
export async function migrate(log: (msg: string) => void = () => undefined): Promise<string[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  const client = await pool.connect();
  const applied: string[] = [];
  let current = 'setup';
  try {
    await client.query('BEGIN');
    // Transaction-scoped lock: released at COMMIT or ROLLBACK. A session lock (pg_advisory_lock) can
    // leak through a transaction-mode pooler such as PgBouncer (managed Postgres), where statements
    // outside a transaction may run on different server connections.
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const done = new Set(
      (await client.query<{ version: string }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version),
    );
    for (const file of files) {
      if (done.has(file)) continue;
      current = file;
      await client.query(await readFile(join(MIGRATIONS_DIR, file), 'utf8'));
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      applied.push(file);
    }
    await client.query('COMMIT');
    for (const file of applied) log(`applied migration ${file}`);
    return applied;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error(`Migration ${current} failed: ${(err as Error).message}`, { cause: err });
  } finally {
    client.release();
  }
}
