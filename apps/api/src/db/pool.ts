import pg from 'pg';
import { config } from '../config.js';

/**
 * Database access — two doors, deliberately typed differently:
 *
 *  - withTenant(userId, fn): for ANYTHING touching a user's documents, chunks, chats or jobs.
 *    Runs in a transaction as the restricted `docschat_app` role with `app.user_id` set, so
 *    Postgres row-level security guarantees the user can only ever see/modify their own rows.
 *
 *  - systemDb / withSystemTx: the connecting (owner) role. ONLY for users, sessions,
 *    app_settings, job claiming, migrations and whole-account deletion. Never use it to read
 *    tenant content.
 *
 * Keep transactions short: never hold one open across an LLM call or a network request.
 */

// int8 (e.g. size_bytes) -> number. Safe: our int8 values are far below 2^53.
pg.types.setTypeParser(20, (v) => Number.parseInt(v, 10));

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: config.DEPLOYMENT === 'vercel' ? 3 : 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', () => {
  // Idle client errors (e.g. server restart) must not crash the process; the pool reconnects.
});

export type QueryResultRow = pg.QueryResultRow;
export type QueryResult<R extends QueryResultRow = QueryResultRow> = pg.QueryResult<R>;

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}

declare const tenantBrand: unique symbol;
declare const systemBrand: unique symbol;

/** A transaction scoped to ONE user via row-level security. */
export type TenantTx = Queryable & { readonly userId: string; readonly [tenantBrand]: true };
/** Owner-role access. See the rules above. */
export type SystemDb = Queryable & { readonly [systemBrand]: true };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function withTenant<T>(userId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
  if (!UUID_RE.test(userId)) throw new Error('withTenant: invalid user id');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE docschat_app');
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const tx = {
      userId,
      query: <R extends QueryResultRow>(text: string, values?: unknown[]) => client.query<R>(text, values),
    } as unknown as TenantTx;
    const result = await fn(tx);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Single statements as the owner role (auto-commit). */
export const systemDb: SystemDb = {
  query: <R extends QueryResultRow>(text: string, values?: unknown[]) => pool.query<R>(text, values),
} as unknown as SystemDb;

/** Multi-statement owner-role transaction. */
export async function withSystemTx<T>(fn: (tx: SystemDb) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tx = {
      query: <R extends QueryResultRow>(text: string, values?: unknown[]) => client.query<R>(text, values),
    } as unknown as SystemDb;
    const result = await fn(tx);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  await pool.end();
}
