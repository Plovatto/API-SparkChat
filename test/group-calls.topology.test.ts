import { describe, expect, it } from 'vitest';
import {
  INITIAL_TOPOLOGY,
  stepTopology as step,
  type TopologyEvent,
  type TopologyState,
} from '@/modules/group-calls/group-call.topology.js';

const direct = INITIAL_TOPOLOGY;
const sfu: TopologyState = { topology: 'sfu', directAt: null, migrationStartedAt: null, ready: [] };

function toDirectAt(startedAt: number, ready: string[] = []): TopologyState {
  return { topology: 'to-direct', directAt: null, migrationStartedAt: startedAt, ready };
}

const toDirect = toDirectAt(0);

function participants(active: string[], now = 0): TopologyEvent {
  return { type: 'participants', active, now };
}

function tick(active: string[], now: number): TopologyEvent {
  return { type: 'tick', active, now };
}

function ready(userId: string, active = ['a', 'b'], now = 0): TopologyEvent {
  return { type: 'ready', userId, active, now };
}

describe('group call topology', () => {
  it('starts direct with nothing pending', () => {
    expect(INITIAL_TOPOLOGY).toEqual({ topology: 'direct', directAt: null, migrationStartedAt: null, ready: [] });
  });

  it('goes to sfu at 3 and asks for leases', () => {
    expect(step(direct, participants(['a', 'b', 'c']))).toMatchObject({
      state: { topology: 'sfu' },
      changed: true,
      closeSfu: false,
      needsLeases: true,
    });
  });

  it('reports no change while an sfu call keeps 3 or more', () => {
    expect(step(sfu, participants(['a', 'b', 'c', 'd']))).toEqual({
      state: sfu,
      changed: false,
      closeSfu: false,
      needsLeases: false,
    });
  });

  it('stays direct with 2', () => {
    expect(step(direct, participants(['a', 'b']))).toEqual({
      state: direct,
      changed: false,
      closeSfu: false,
      needsLeases: false,
    });
  });

  it('waits 30 s before migrating back to direct', () => {
    const s = step(sfu, participants(['a', 'b'], 0)).state;
    expect(step(s, tick(['a', 'b'], 29_999)).state.topology).toBe('sfu');
    expect(step(s, tick(['a', 'b'], 30_000)).state).toEqual(toDirectAt(30_000));
  });

  it('keeps the first return deadline across later membership events', () => {
    const s = step(sfu, participants(['a', 'b'], 0)).state;
    expect(step(s, participants(['a', 'b'], 40_000))).toMatchObject({ state: { topology: 'sfu', directAt: 30_000 }, changed: false });
  });

  it('cancels the pending return when a third joins again', () => {
    const s = step(sfu, participants(['a', 'b'], 0)).state;
    expect(step(s, participants(['a', 'b', 'c'], 10_000))).toMatchObject({ state: sfu, changed: true, needsLeases: false });
  });

  it('drops the sfu only after both are ready on direct', () => {
    const s1 = step(toDirect, ready('a')).state;
    expect(step(toDirect, ready('a'))).toMatchObject({ changed: true, closeSfu: false });
    expect(step(s1, ready('b'))).toEqual({ state: direct, changed: true, closeSfu: true, needsLeases: false });
  });

  it('counts a repeated ready only once', () => {
    const s1 = step(toDirect, ready('a')).state;
    expect(step(s1, ready('a'))).toMatchObject({ state: { topology: 'to-direct', ready: ['a'] }, changed: false, closeSfu: false });
  });

  it('ignores ready from a non participant', () => {
    expect(step(toDirect, ready('z')).state.ready).toEqual([]);
  });

  it('forgets the readiness of someone no longer active', () => {
    expect(step(toDirectAt(0, ['a']), ready('c', ['b', 'c'])).state).toEqual(toDirectAt(0, ['c']));
  });

  it('keeps migrating on a tick before the timeout', () => {
    expect(step(toDirect, tick(['a', 'b'], 44_999))).toMatchObject({ state: toDirect, changed: false });
  });

  it('restarts the return countdown when membership changes during a migration', () => {
    expect(step(toDirectAt(0, ['a']), participants(['a', 'b'], 10_000))).toEqual({
      state: { topology: 'sfu', directAt: 40_000, migrationStartedAt: null, ready: [] },
      changed: true,
      closeSfu: false,
      needsLeases: false,
    });
  });

  it('does not carry the readiness of a staying member across a swap', () => {
    const swapped = step(toDirectAt(0, ['a']), participants(['a', 'c'], 10_000)).state;
    expect(swapped).toEqual({ topology: 'sfu', directAt: 40_000, migrationStartedAt: null, ready: [] });
    expect(step(swapped, ready('c', ['a', 'c'], 11_000))).toMatchObject({ state: swapped, closeSfu: false });
    const migrating = step(swapped, tick(['a', 'c'], 40_000)).state;
    expect(step(migrating, ready('c', ['a', 'c'], 41_000))).toMatchObject({
      state: { topology: 'to-direct', ready: ['c'] },
      closeSfu: false,
    });
  });

  it('accepts a ready that arrives after the timeout but before any tick', () => {
    expect(step(toDirectAt(0, ['a']), ready('b', ['a', 'b'], 46_000))).toMatchObject({ state: direct, closeSfu: true });
  });

  it('retries in 2 min after a failed migration', () => {
    expect(step(toDirectAt(0, ['a']), tick(['a', 'b'], 45_000))).toEqual({
      state: { topology: 'sfu', directAt: 165_000, migrationStartedAt: null, ready: [] },
      changed: true,
      closeSfu: false,
      needsLeases: false,
    });
  });

  it('aborts a migration when a third joins', () => {
    expect(step(toDirectAt(0, ['a']), participants(['a', 'b', 'c']))).toEqual({
      state: sfu,
      changed: true,
      closeSfu: false,
      needsLeases: false,
    });
  });

  it('closes the sfu when left alone', () => {
    expect(step(sfu, participants(['a']))).toMatchObject({ state: { topology: 'direct' }, closeSfu: true });
    expect(step(toDirectAt(0, ['a']), participants([]))).toMatchObject({ state: direct, closeSfu: true });
  });

  it('has no sfu to close when a direct call is left alone', () => {
    expect(step(direct, participants(['a']))).toMatchObject({ state: direct, changed: false, closeSfu: false });
  });
});
