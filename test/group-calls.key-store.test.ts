import { describe, expect, it } from 'vitest';
import { GroupKeyStore } from '@/modules/group-calls/group-call.key-store.js';

const key = (from: string, envelope: string, epoch = 1, callId = 'c1') => ({ callId, epoch, from, envelope });

describe('GroupKeyStore', () => {
  it('keeps only the latest envelope per sender and recipient', () => {
    const store = new GroupKeyStore();
    store.remember('bob', key('alice', 'old'));
    store.remember('bob', key('carol', 'from-carol'));
    store.remember('carol', key('alice', 'for-carol'));
    store.remember('bob', key('alice', 'new'));

    expect(store.latestFor('c1', 'bob', 1)).toEqual([key('alice', 'new'), key('carol', 'from-carol')]);
    expect(store.latestFor('c1', 'bob', 1)).toHaveLength(2);
    expect(store.latestFor('c1', 'carol', 1)).toEqual([key('alice', 'for-carol')]);
    expect(store.latestFor('c1', 'alice', 1)).toEqual([]);
  });

  it('never returns envelopes of another epoch and drops them once a newer epoch is stored', () => {
    const store = new GroupKeyStore();
    store.remember('bob', key('alice', 'first'));
    expect(store.latestFor('c1', 'bob', 2)).toEqual([]);
    store.remember('carol', key('alice', 'second', 2));
    expect(store.latestFor('c1', 'bob', 1)).toEqual([]);
    expect(store.latestFor('c1', 'bob', 2)).toEqual([]);
    expect(store.latestFor('c1', 'carol', 2)).toEqual([key('alice', 'second', 2)]);
  });

  it('forgets one call without touching the others', () => {
    const store = new GroupKeyStore();
    store.remember('bob', key('alice', 'a'));
    store.remember('bob', key('alice', 'b', 1, 'c2'));
    store.delete('c1');

    expect(store.latestFor('c1', 'bob', 1)).toEqual([]);
    expect(store.latestFor('c2', 'bob', 1)).toEqual([key('alice', 'b', 1, 'c2')]);
  });
});
