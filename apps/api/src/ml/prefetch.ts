/**
 * Downloads the embedding model and the reranker into MODEL_CACHE_DIR and runs each once.
 *
 *   npm run prefetch-models -w @docschat/api
 *
 * The Docker build runs this so a running container never needs the internet to search documents.
 * Exits non-zero if a model could not be loaded.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.js';
import { createLocalEmbedder } from './embedder.js';
import { createLocalReranker } from './reranker.js';
import { allowRemoteModelDownloads, errorMessage } from './runtime.js';

async function directorySize(dir: string): Promise<number> {
  let total = 0;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(dir, entry);
    const info = await stat(path);
    total += info.isDirectory() ? await directorySize(path) : info.size;
  }
  return total;
}

const megabytes = (bytes: number): string => `${(bytes / 1_048_576).toFixed(1)} MB`;

async function timed(label: string, work: () => Promise<void>): Promise<void> {
  const started = performance.now();
  await work();
  const size = await directorySize(join(config.MODEL_CACHE_DIR, label));
  console.log(`  ${label}: ready in ${((performance.now() - started) / 1000).toFixed(1)} s (${megabytes(size)})`);
}

async function main(): Promise<void> {
  console.log(`Fetching local models into ${config.MODEL_CACHE_DIR}`);
  await allowRemoteModelDownloads();

  await timed(config.EMBEDDING_MODEL, async () => {
    const vector = await createLocalEmbedder(config.EMBEDDING_MODEL).embedQuery('warm-up');
    if (vector.length === 0) throw new Error('the embedding model returned an empty vector');
  });

  if (config.RERANK_ENABLED) {
    await timed(config.RERANKER_MODEL, async () => {
      const scores = await createLocalReranker(config.RERANKER_MODEL).score('warm-up', ['warm-up passage']);
      if (scores.length !== 1) throw new Error('the reranker returned no score');
    });
  }

  console.log(`Done. Cache size: ${megabytes(await directorySize(config.MODEL_CACHE_DIR))}`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(`Model prefetch failed: ${errorMessage(err)}`);
    process.exit(1);
  },
);
