import { migrate } from './migrate.js';
import { closePool } from './pool.js';

try {
  const applied = await migrate((m) => console.log(m));
  console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Database is up to date.');
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await closePool();
}
