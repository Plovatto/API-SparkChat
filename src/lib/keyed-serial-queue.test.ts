import { describe, expect, it } from 'vitest';
import { KeyedSerialQueue } from './keyed-serial-queue.js';

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const flush = () => new Promise((done) => setImmediate(done));

describe('KeyedSerialQueue', () => {
  it('runs tasks of the same key one at a time and in order', async () => {
    const queue = new KeyedSerialQueue();
    const gate = deferred();
    const events: string[] = [];
    const first = queue.run('a', async () => {
      events.push('start-1');
      await gate.promise;
      events.push('end-1');
      return 1;
    });
    const second = queue.run('a', () => {
      events.push('start-2');
      return Promise.resolve(2);
    });
    await flush();
    expect(events).toEqual(['start-1']);
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(events).toEqual(['start-1', 'end-1', 'start-2']);
  });

  it('runs different keys in parallel', async () => {
    const queue = new KeyedSerialQueue();
    const gate = deferred();
    const blocked = queue.run('a', () => gate.promise);
    expect(await queue.run('b', () => Promise.resolve('done'))).toBe('done');
    gate.resolve();
    await blocked;
  });

  it('keeps going after a failed task and hands the failure to its caller', async () => {
    const queue = new KeyedSerialQueue();
    const failed = queue.run('a', () => Promise.reject(new Error('boom')));
    const next = queue.run('a', () => Promise.resolve('next'));
    await expect(failed).rejects.toThrow('boom');
    expect(await next).toBe('next');
  });

  it('drops a key once it is idle', async () => {
    const queue = new KeyedSerialQueue();
    const gate = deferred();
    const first = queue.run('a', () => gate.promise);
    const second = queue.run('a', () => Promise.resolve());
    const other = queue.run('b', () => Promise.reject(new Error('boom')));
    expect(queue.size()).toBe(2);
    await expect(other).rejects.toThrow('boom');
    expect(queue.size()).toBe(1);
    gate.resolve();
    await first;
    expect(queue.size()).toBe(1);
    await second;
    expect(queue.size()).toBe(0);
  });
});
