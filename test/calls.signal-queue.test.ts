import { describe, expect, it } from 'vitest';
import { SIGNAL_QUEUE_LIMIT, SIGNAL_QUEUE_TTL_MS, SignalQueue } from '@/modules/calls/call.signal-queue.js';

const payload = (envelope: string) => ({ callId: 'c1', from: 'u1', envelope });

describe('SignalQueue', () => {
  it('returns queued signals for the role in order and keeps the other role', () => {
    const queue = new SignalQueue();
    queue.enqueue('c1', 'callee', payload('a'), 0);
    queue.enqueue('c1', 'caller', payload('b'), 1);
    queue.enqueue('c1', 'callee', payload('c'), 2);
    expect(queue.take('c1', 'callee', 3).map((p) => p.envelope)).toEqual(['a', 'c']);
    expect(queue.take('c1', 'callee', 3)).toEqual([]);
    expect(queue.take('c1', 'caller', 3).map((p) => p.envelope)).toEqual(['b']);
  });

  it('skips and discards expired entries on take', () => {
    const queue = new SignalQueue();
    queue.enqueue('c1', 'callee', payload('old'), 0);
    queue.enqueue('c1', 'caller', payload('old-peer'), 0);
    queue.enqueue('c1', 'callee', payload('new'), SIGNAL_QUEUE_TTL_MS - 1);
    expect(queue.take('c1', 'callee', SIGNAL_QUEUE_TTL_MS).map((p) => p.envelope)).toEqual(['new']);
    expect(queue.take('c1', 'caller', SIGNAL_QUEUE_TTL_MS)).toEqual([]);
  });

  it('caps fresh entries per call and prunes expired ones on enqueue', () => {
    const queue = new SignalQueue();
    for (let i = 0; i < SIGNAL_QUEUE_LIMIT + 5; i += 1) {
      queue.enqueue('c1', 'callee', payload(String(i)), 0);
    }
    expect(queue.take('c1', 'callee', 1)).toHaveLength(SIGNAL_QUEUE_LIMIT);
    for (let i = 0; i < SIGNAL_QUEUE_LIMIT; i += 1) {
      queue.enqueue('c1', 'callee', payload('stale'), 0);
    }
    queue.enqueue('c1', 'callee', payload('fresh'), SIGNAL_QUEUE_TTL_MS);
    expect(queue.take('c1', 'callee', SIGNAL_QUEUE_TTL_MS).map((p) => p.envelope)).toEqual(['fresh']);
  });

  it('keeps string recipients of one call apart', () => {
    const queue = new SignalQueue();
    queue.enqueue('c1', 'participant-a', payload('a'), 0);
    queue.enqueue('c1', 'participant-b', payload('b'), 0);
    queue.drop('c1', 'participant-c');
    expect(queue.take('c1', 'participant-b', 1).map((p) => p.envelope)).toEqual(['b']);
    queue.drop('c1', 'participant-a');
    expect(queue.take('c1', 'participant-a', 1)).toEqual([]);
  });

  it('delivers to a live socket and still keeps a queued copy in case the socket is half open', () => {
    const queue = new SignalQueue();
    const sent: string[] = [];
    queue.deliver('callee', payload('a'), { socketId: 's1', now: 0 }, (socketId) => sent.push(socketId));
    expect(sent).toEqual(['s1']);
    expect(queue.take('c1', 'callee', 1).map((p) => p.envelope)).toEqual(['a']);
  });

  it('keeps the newest signals once the queue of a call is full', () => {
    const queue = new SignalQueue();
    for (let i = 0; i < SIGNAL_QUEUE_LIMIT + 3; i += 1) {
      queue.deliver('callee', payload(String(i)), { socketId: 's1', now: 0 }, () => undefined);
    }
    const kept = queue.take('c1', 'callee', 1).map((p) => p.envelope);
    expect(kept).toHaveLength(SIGNAL_QUEUE_LIMIT);
    expect(kept[0]).toBe('3');
    expect(kept.at(-1)).toBe(String(SIGNAL_QUEUE_LIMIT + 2));
  });

  it('caps each recipient on its own so traffic to a live peer never evicts signals waiting for another one', () => {
    const queue = new SignalQueue();
    queue.enqueue('c1', 'participant-a', payload('pending'), 0);
    for (let i = 0; i < SIGNAL_QUEUE_LIMIT * 2; i += 1) {
      queue.deliver('participant-b', payload(String(i)), { socketId: 's1', now: 0 }, () => undefined);
    }
    expect(queue.take('c1', 'participant-a', 1).map((p) => p.envelope)).toEqual(['pending']);
    expect(queue.take('c1', 'participant-b', 1)).toHaveLength(SIGNAL_QUEUE_LIMIT);
  });

  it('queues without sending when there is no socket', () => {
    const queue = new SignalQueue();
    const sent: string[] = [];
    queue.deliver('callee', payload('a'), { socketId: null, now: 0 }, (socketId) => sent.push(socketId));
    expect(sent).toEqual([]);
    expect(queue.take('c1', 'callee', 0).map((p) => p.envelope)).toEqual(['a']);
  });

  it('drops only one role, ignoring expiry, and deletes whole calls', () => {
    const queue = new SignalQueue();
    queue.enqueue('c1', 'callee', payload('a'), 0);
    queue.enqueue('c1', 'caller', payload('b'), 0);
    queue.enqueue('c2', 'callee', payload('x'), 0);
    queue.drop('c1', 'callee');
    expect(queue.take('c1', 'callee', 1)).toEqual([]);
    expect(queue.take('c1', 'caller', 1).map((p) => p.envelope)).toEqual(['b']);
    queue.delete('c2');
    expect(queue.take('c2', 'callee', 1)).toEqual([]);
  });
});
