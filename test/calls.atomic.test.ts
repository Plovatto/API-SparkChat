import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { calls as callsTable } from '@/database/schema.js';
import { CallRepository, type GroupCallBridge } from '@/modules/calls/index.js';
import { GroupCallRepository } from '@/modules/group-calls/group-call.repository.js';
import { createTestDb } from './support/create-test-db.js';
import { startSocketHarness, waitForEvent } from './support/socket-harness.js';

const base = { roomId: 'r', kind: 'voice' as const, createdAt: '2026-06-15T12:00:00.000Z' };

describe('call repository atomic writes', () => {
  const dbs: Awaited<ReturnType<typeof createTestDb>>[] = [];

  afterEach(() => {
    dbs.length = 0;
  });

  async function repo(): Promise<CallRepository> {
    const db = await createTestDb();
    dbs.push(db);
    return new CallRepository(db);
  }

  it('inserts only one call when both sides race for each other', async () => {
    const calls = await repo();

    const results = await Promise.all([
      calls.insertIfBothFree({ ...base, id: 'a', callerId: 'u1', calleeId: 'u2' }),
      calls.insertIfBothFree({ ...base, id: 'b', callerId: 'u2', calleeId: 'u1' }),
      calls.insertIfBothFree({ ...base, id: 'c', callerId: 'u3', calleeId: 'u1' }),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await calls.findOpen()).toHaveLength(1);
  });

  it('allows a new call once the previous one ended', async () => {
    const calls = await repo();
    expect(await calls.insertIfBothFree({ ...base, id: 'a', callerId: 'u1', calleeId: 'u2' })).toBe(true);
    expect(await calls.end('a', 'ringing', 'cancelled', base.createdAt)).not.toBeNull();
    expect(await calls.end('a', 'ringing', 'missed', base.createdAt)).toBeNull();
    expect(await calls.insertIfBothFree({ ...base, id: 'b', callerId: 'u2', calleeId: 'u1' })).toBe(true);
  });

  it('accepts once and never after the ring window', async () => {
    const calls = await repo();
    await calls.insertIfBothFree({ ...base, id: 'a', callerId: 'u1', calleeId: 'u2' });

    const attempts = await Promise.all(
      ['d1', 'd2', 'd3'].map((device) => calls.accept('a', 'u2', device, '2026-06-15T12:00:05.000Z', '2026-06-15T11:59:20.000Z')),
    );
    expect(attempts.filter(Boolean)).toHaveLength(1);

    await calls.insertIfBothFree({ ...base, id: 'late', callerId: 'u5', calleeId: 'u6' });
    expect(await calls.accept('late', 'u6', 'd', '2026-06-15T12:01:00.000Z', '2026-06-15T12:00:15.000Z')).toBeNull();
    expect(await calls.accept('late', 'u1', 'd', '2026-06-15T12:00:05.000Z', '2026-06-15T11:59:20.000Z')).toBeNull();
  });
});

describe('call start with a group call bridge', () => {
  let harness: Awaited<ReturnType<typeof startSocketHarness>> | null = null;

  afterEach(async () => {
    await harness?.close();
    harness = null;
  });

  async function setup(options: { callerJoinsDuringStart?: boolean } = {}) {
    const state: { repository?: GroupCallRepository; callerId?: string; joined?: boolean } = {};
    const joinGroup = async (userId: string): Promise<void> => {
      const nowIso = new Date().toISOString();
      const outcome = await state.repository!.createRoomCall(
        { id: `group-${userId}`, origin: 'room', roomId: `room-${userId}`, sourceCallId: null, kind: 'voice', createdBy: userId, createdAt: nowIso },
        { id: `participant-${userId}`, userId, deviceToken: 'device', authSessionId: 'session', joinedAt: nowIso },
      );
      expect(outcome).toBe('created');
    };
    const h = await startSocketHarness({
      calls: {
        groups: (db): GroupCallBridge => {
          const repository = new GroupCallRepository(db);
          state.repository = repository;
          return {
            enabled: () => false,
            isInCall: async (userId) => {
              if (options.callerJoinsDuringStart && !state.joined && userId !== state.callerId) {
                state.joined = true;
                await joinGroup(state.callerId!);
              }
              return repository.isUserInCall(userId);
            },
            relaySecondsForUser: (userId, fromIso, toIso) => repository.relaySecondsForUser(userId, fromIso, toIso),
          };
        },
      },
    });
    harness = h;
    const alice = await h.createAccount('Alice');
    const bob = await h.createAccount('Bobby');
    state.callerId = alice.user.id;
    const room = await h.roomService.createPrivateRoom(alice.user.id, bob.user.id);
    await h.roomService.makeVisibleForAll(room, new Date().toISOString());
    const aliceClient = await h.connectAs(alice);
    const callId = randomBytes(16).toString('base64url');
    const start = async (): Promise<string> => {
      const error = waitForEvent<{ code: string; event?: string }>(aliceClient, 'error', (payload) => payload.event === 'call:start');
      aliceClient.emit('call:start', { callId, roomId: room.id, kind: 'voice', envelope: 'envelope' });
      return (await error).code;
    };
    return { h, alice, bob, callId, joinGroup, start };
  }

  it('rejects call:start with call.alreadyInCall while the caller is in a group call', async () => {
    const { h, alice, joinGroup, start } = await setup();
    await joinGroup(alice.user.id);

    expect(await start()).toBe('call.alreadyInCall');
    expect(await h.db.select().from(callsTable)).toEqual([]);
  });

  it('answers busy when the callee is in a group call', async () => {
    const { h, bob, callId, joinGroup, start } = await setup();
    await joinGroup(bob.user.id);

    expect(await start()).toBe('call.peerBusy');
    expect(await h.callRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'busy' });
  });

  it('still reports the caller as busy when they join a group call during the start', async () => {
    const { h, start } = await setup({ callerJoinsDuringStart: true });

    expect(await start()).toBe('call.alreadyInCall');
    expect(await h.db.select().from(callsTable)).toEqual([]);
  });
});
