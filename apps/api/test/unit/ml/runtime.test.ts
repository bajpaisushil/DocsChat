import { describe, expect, it } from 'vitest';
import {
  InferenceQueue,
  createLazyLoader,
  intraOpThreadsFor,
  restoreTrailingSeparator,
} from '../../../src/ml/runtime.js';

/** A promise plus its resolve/reject, to hold a queued task open from the test. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every already-scheduled promise continuation run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('intraOpThreadsFor', () => {
  it('uses one thread on a 2-CPU machine and never more than four', () => {
    expect(intraOpThreadsFor(1)).toBe(1);
    expect(intraOpThreadsFor(2)).toBe(1);
    expect(intraOpThreadsFor(3)).toBe(1);
    expect(intraOpThreadsFor(4)).toBe(2);
    expect(intraOpThreadsFor(8)).toBe(4);
    expect(intraOpThreadsFor(64)).toBe(4);
  });

  it('falls back to one thread for nonsense input', () => {
    expect(intraOpThreadsFor(0)).toBe(1);
    expect(intraOpThreadsFor(Number.NaN)).toBe(1);
    expect(intraOpThreadsFor(Number.POSITIVE_INFINITY)).toBe(1);
  });
});

describe('restoreTrailingSeparator', () => {
  const SEP = 102;

  it('puts [SEP] back on a row that was cut at the token limit', () => {
    expect(restoreTrailingSeparator([101, 7, 8, 9], 4, SEP)).toEqual([101, 7, 8, SEP]);
  });

  it('leaves rows alone that fit or already end in [SEP]', () => {
    expect(restoreTrailingSeparator([101, 7, SEP], 4, SEP)).toEqual([101, 7, SEP]);
    expect(restoreTrailingSeparator([101, 7, 8, SEP], 4, SEP)).toEqual([101, 7, 8, SEP]);
    expect(restoreTrailingSeparator([101, 7], 4, SEP)).toEqual([101, 7]);
    expect(restoreTrailingSeparator([], 4, SEP)).toEqual([]);
  });

  it('does nothing for tokenizers without a separator token', () => {
    expect(restoreTrailingSeparator([1, 2, 3, 4], 4, undefined)).toEqual([1, 2, 3, 4]);
    expect(restoreTrailingSeparator([1, 2, 3, 4], 4, null)).toEqual([1, 2, 3, 4]);
  });
});

describe('createLazyLoader', () => {
  it('loads once and shares the result between concurrent callers', async () => {
    let calls = 0;
    const gate = deferred<string>();
    const loader = createLazyLoader(() => {
      calls++;
      return gate.promise;
    });
    expect(loader.isLoaded()).toBe(false);
    const a = loader.get();
    const b = loader.get();
    gate.resolve('model');
    expect(await a).toBe('model');
    expect(await b).toBe('model');
    expect(await loader.get()).toBe('model');
    expect(calls).toBe(1);
    expect(loader.isLoaded()).toBe(true);
  });

  it('fails fast during the cooldown after a failed load, then retries', async () => {
    let calls = 0;
    let clock = 1_000;
    const loader = createLazyLoader(
      () => {
        calls++;
        return calls === 1 ? Promise.reject(new Error('offline')) : Promise.resolve('model');
      },
      { cooldownMs: 60_000, now: () => clock },
    );
    await expect(loader.get()).rejects.toThrow('offline');
    expect(loader.isLoaded()).toBe(false);

    clock += 59_000;
    await expect(loader.get()).rejects.toThrow('offline');
    expect(calls).toBe(1);

    clock += 2_000;
    expect(await loader.get()).toBe('model');
    expect(calls).toBe(2);
    expect(loader.isLoaded()).toBe(true);
  });

  it('turns a non-Error failure into an Error', async () => {
    const reason: unknown = 'offline';
    const loader = createLazyLoader<string>(() => {
      throw reason;
    });
    const failure: unknown = await loader.get().catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('offline');
  });
});

describe('InferenceQueue', () => {
  it('runs one task at a time, in arrival order within a lane', async () => {
    const queue = new InferenceQueue();
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const task = (name: string) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await settle();
      order.push(name);
      active--;
      return name;
    };
    const results = await Promise.all([
      queue.run('bulk', task('a')),
      queue.run('bulk', task('b')),
      queue.run('bulk', task('c')),
    ]);
    expect(results).toEqual(['a', 'b', 'c']);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(maxActive).toBe(1);
    expect(queue.busy).toBe(false);
    expect(queue.waiting).toBe(0);
  });

  it('lets interactive work overtake bulk work that is still waiting', async () => {
    const queue = new InferenceQueue();
    const order: string[] = [];
    const gate = deferred();
    const first = queue.run('bulk', async () => {
      await gate.promise;
      order.push('bulk-1');
    });
    const second = queue.run('bulk', () => void order.push('bulk-2'));
    const third = queue.run('bulk', () => void order.push('bulk-3'));
    const query = queue.run('interactive', () => void order.push('query'));
    expect(queue.waiting).toBe(3);
    gate.resolve();
    await Promise.all([first, second, third, query]);
    expect(order).toEqual(['bulk-1', 'query', 'bulk-2', 'bulk-3']);
  });

  it('still advances bulk work under a constant stream of interactive work', async () => {
    const queue = new InferenceQueue(3);
    const order: string[] = [];
    const gate = deferred();
    const pending = [
      queue.run('interactive', async () => {
        await gate.promise;
        order.push('i0');
      }),
      queue.run('bulk', () => void order.push('bulk')),
    ];
    for (let i = 1; i <= 6; i++) pending.push(queue.run('interactive', () => void order.push(`i${i}`)));
    gate.resolve();
    await Promise.all(pending);
    expect(order).toEqual(['i0', 'i1', 'i2', 'i3', 'bulk', 'i4', 'i5', 'i6']);
  });

  it('drops a waiting task when its signal aborts, and keeps going', async () => {
    const queue = new InferenceQueue();
    const gate = deferred();
    const controller = new AbortController();
    let ran = false;
    const first = queue.run('bulk', () => gate.promise);
    const doomed = queue.run(
      'bulk',
      () => {
        ran = true;
      },
      controller.signal,
    );
    const last = queue.run('bulk', () => 'last');
    const reason = new Error('upload cancelled');
    controller.abort(reason);
    await expect(doomed).rejects.toBe(reason);
    expect(queue.waiting).toBe(1);
    gate.resolve();
    await first;
    expect(await last).toBe('last');
    expect(ran).toBe(false);
  });

  it('rejects at once, without queueing, when the signal is already aborted', async () => {
    const queue = new InferenceQueue();
    let ran = false;
    const promise = queue.run(
      'interactive',
      () => {
        ran = true;
      },
      AbortSignal.abort(),
    );
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(ran).toBe(false);
    expect(queue.waiting).toBe(0);
  });

  it('finishes a task that had already started when its signal aborts', async () => {
    const queue = new InferenceQueue();
    const gate = deferred();
    const controller = new AbortController();
    const running = queue.run(
      'bulk',
      async () => {
        await gate.promise;
        return 'done';
      },
      controller.signal,
    );
    await settle();
    controller.abort();
    gate.resolve();
    expect(await running).toBe('done');
  });

  it('passes a task failure to its caller and carries on with the next task', async () => {
    const queue = new InferenceQueue();
    const failed = queue.run('bulk', () => Promise.reject(new Error('inference failed')));
    const thrown = queue.run('bulk', () => {
      throw new Error('sync failure');
    });
    const next = queue.run('bulk', () => 42);
    await expect(failed).rejects.toThrow('inference failed');
    await expect(thrown).rejects.toThrow('sync failure');
    expect(await next).toBe(42);
    expect(queue.busy).toBe(false);
  });
});
