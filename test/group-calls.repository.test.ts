import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { calls, groupCallParticipants, groupCallSfuSessions, groupCallTracks, groupCalls } from '@/database/schema.js';
import { CallRepository } from '@/modules/calls/index.js';
import { GroupCallRepository } from '@/modules/group-calls/group-call.repository.js';
import {
  ALONE_TIMEOUT_MS,
  DIRECT_RETRY_MS,
  DIRECT_RETURN_DELAY_MS,
  GROUP_HEARTBEAT_LIVENESS_MS,
  MAX_GROUP_CALL_PARTICIPANTS,
  MAX_KEY_ENVELOPE_LENGTH,
  MAX_RINGING_ROOM_MEMBERS,
  MAX_SDP_LENGTH,
  MIGRATION_TIMEOUT_MS,
  type NewGroupCall,
  type NewInvite,
  type NewParticipant,
} from '@/modules/group-calls/group-call.types.js';
import { SFU_CLOSE_GRACE_MS } from '@/modules/group-calls/sfu-lease.js';
import { createTestDb } from './support/create-test-db.js';

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const HOUR_MS = 3_600_000;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

const NOW_ISO = iso(NOW);

function participant(userId: string, overrides: Partial<NewParticipant> = {}): NewParticipant {
  return { id: `p-${userId}`, userId, deviceToken: `device-${userId}`, authSessionId: `session-${userId}`, joinedAt: NOW_ISO, ...overrides };
}

function roomCall(id: string, roomId: string, createdBy: string): NewGroupCall {
  return { id, origin: 'room', roomId, sourceCallId: null, kind: 'voice', createdBy, createdAt: NOW_ISO };
}

function upgradeCall(id: string, sourceCallId: string): NewGroupCall {
  return { id, origin: 'private', roomId: null, sourceCallId, kind: 'video', createdBy: 'a', createdAt: NOW_ISO };
}

function oneToOne(callerId: string, calleeId: string, id = `${callerId}-${calleeId}`) {
  return { id, roomId: 'direct', callerId, calleeId, kind: 'voice' as const, createdAt: NOW_ISO };
}

function invite(id: string, inviteeId: string, overrides: Partial<NewInvite> = {}): NewInvite {
  return { id, callId: 'g', inviterId: 'host', inviteeId, createdAt: NOW_ISO, expiresAt: iso(NOW + 45_000), ...overrides };
}

let db: Awaited<ReturnType<typeof createTestDb>>;
let repo: GroupCallRepository;
let callRepo: CallRepository;

beforeEach(async () => {
  db = await createTestDb();
  repo = new GroupCallRepository(db);
  callRepo = new CallRepository(db);
});

async function startCall(id = 'g', host = 'host', roomId = `room-${id}`): Promise<void> {
  expect(await repo.createRoomCall(roomCall(id, roomId, host), participant(host))).toBe('created');
}

async function liveOneToOne(id = 'source', callerId = 's1', calleeId = 's2'): Promise<void> {
  expect(await callRepo.insertIfBothFree(oneToOne(callerId, calleeId, id))).toBe(true);
  expect(await callRepo.accept(id, calleeId, 'socket', NOW_ISO, iso(NOW - 45_000))).not.toBeNull();
}

async function pendingFrom(id: string, sourceCallId = 'source'): Promise<void> {
  await liveOneToOne(sourceCallId);
  expect(await repo.createPendingUpgrade(upgradeCall(id, sourceCallId))).toMatchObject({ id, state: 'pending' });
}

async function emptyCall(id = 'g'): Promise<void> {
  await startCall(id);
  await repo.leave('p-host', 'left', NOW_ISO);
}

async function epochOf(id = 'g'): Promise<number> {
  return (await repo.findById(id))!.epoch;
}

async function addSession(id: string, userId: string, createdAt: number, overrides: Partial<typeof groupCallSfuSessions.$inferInsert> = {}): Promise<void> {
  await db.insert(groupCallSfuSessions).values({ id, callId: 'g', participantId: `p-${userId}`, userId, createdAt, ...overrides });
}

async function addTrack(id: string, overrides: Partial<typeof groupCallTracks.$inferInsert> = {}): Promise<void> {
  await db
    .insert(groupCallTracks)
    .values({ id, sessionId: 's', callId: 'g', direction: 'publish', kind: 'audio', mid: id, trackName: id, createdAt: NOW, ...overrides });
}

async function closeRequests() {
  const sessions = await db.select().from(groupCallSfuSessions).orderBy(groupCallSfuSessions.id);
  const tracks = await db.select().from(groupCallTracks).orderBy(groupCallTracks.id);
  return {
    sessions: sessions.map((row) => [row.id, row.closeRequestedAt]),
    tracks: tracks.map((row) => [row.id, row.closeRequestedAt]),
  };
}

describe('group call constants', () => {
  it('pins the limits of the plan', () => {
    expect({
      MAX_GROUP_CALL_PARTICIPANTS,
      MAX_RINGING_ROOM_MEMBERS,
      ALONE_TIMEOUT_MS,
      DIRECT_RETURN_DELAY_MS,
      MIGRATION_TIMEOUT_MS,
      DIRECT_RETRY_MS,
      GROUP_HEARTBEAT_LIVENESS_MS,
      MAX_KEY_ENVELOPE_LENGTH,
      MAX_SDP_LENGTH,
    }).toEqual({
      MAX_GROUP_CALL_PARTICIPANTS: 8,
      MAX_RINGING_ROOM_MEMBERS: 8,
      ALONE_TIMEOUT_MS: 300_000,
      DIRECT_RETURN_DELAY_MS: 10_000,
      MIGRATION_TIMEOUT_MS: 45_000,
      DIRECT_RETRY_MS: 120_000,
      GROUP_HEARTBEAT_LIVENESS_MS: 180_000,
      MAX_KEY_ENVELOPE_LENGTH: 2048,
      MAX_SDP_LENGTH: 65_536,
    });
  });
});

describe('starting a room call', () => {
  it('stores an active direct call with its first participant', async () => {
    await startCall();

    expect(await repo.findById('g')).toEqual({
      id: 'g',
      origin: 'room',
      roomId: 'room-g',
      sourceCallId: null,
      kind: 'voice',
      state: 'active',
      topology: 'direct',
      epoch: 0,
      createdBy: 'host',
      createdAt: NOW_ISO,
      endedAt: null,
      endReason: null,
    });
    expect(await repo.activeParticipants('g')).toEqual([
      {
        id: 'p-host',
        callId: 'g',
        userId: 'host',
        deviceToken: 'device-host',
        authSessionId: 'session-host',
        joinedAt: NOW_ISO,
        leftAt: null,
        leaveReason: null,
        lastHeartbeatAt: NOW_ISO,
        leaseExpiresAt: null,
        leaseAudio: 0,
        leaseVideo: 0,
        leaseCoveredUntil: null,
        turnUsername: null,
        turnRevokedAt: null,
        relayMs: 0,
        relaySince: null,
      },
    ]);
  });

  it('allows one live call per room under concurrent starts', async () => {
    const results = await Promise.all([
      repo.createRoomCall(roomCall('g1', 'room', 'a'), participant('a')),
      repo.createRoomCall(roomCall('g2', 'room', 'b'), participant('b')),
    ]);

    expect([...results].sort()).toEqual(['created', 'room-busy']);
    expect(await repo.findLive()).toHaveLength(1);
    expect([await repo.isUserInCall('a'), await repo.isUserInCall('b')].filter(Boolean)).toHaveLength(1);
  });

  it('frees the room once the call ended', async () => {
    await startCall('g1', 'a', 'room');
    await repo.end('g1', 'completed', NOW_ISO, NOW);

    expect(await repo.createRoomCall(roomCall('g2', 'room', 'a'), participant('a', { id: 'p2' }))).toBe('created');
  });

  it('gives one user a single call when they start two rooms at once', async () => {
    const results = await Promise.all([
      repo.createRoomCall(roomCall('g1', 'r1', 'a'), participant('a', { id: 'p1' })),
      repo.createRoomCall(roomCall('g2', 'r2', 'a'), participant('a', { id: 'p2' })),
    ]);

    expect([...results].sort()).toEqual(['created', 'user-busy']);
    expect(await repo.findLive()).toHaveLength(1);
  });

  it.each([
    ['caller', oneToOne('a', 'b')],
    ['callee', oneToOne('b', 'a')],
  ])('persists nothing when the starter is the %s of an open 1:1 call', async (_role, open) => {
    await callRepo.insertIfBothFree(open);

    expect(await repo.createRoomCall(roomCall('g', 'room', 'a'), participant('a'))).toBe('user-busy');
    expect(await repo.findById('g')).toBeNull();
    expect(await repo.isUserInCall('a')).toBe(false);
  });

  it('never attaches a busy user to an older call that reuses the id', async () => {
    await startCall('g', 'a');
    await repo.end('g', 'completed', NOW_ISO, NOW);
    await callRepo.insertIfBothFree(oneToOne('a', 'b'));

    expect(await repo.createRoomCall(roomCall('g', 'room', 'a'), participant('a', { id: 'p2' }))).toBe('user-busy');
    expect(await repo.isUserInCall('a')).toBe(false);
  });

  it('does not report a reused call id as a busy room', async () => {
    await startCall('g', 'a');

    await expect(repo.createRoomCall(roomCall('g', 'other', 'b'), participant('b'))).rejects.toThrow();
    expect(await repo.isUserInCall('b')).toBe(false);
  });
});

describe('joining a group call', () => {
  it('lets exactly 8 of 9 concurrent joins in', async () => {
    await emptyCall();
    const users = Array.from({ length: 9 }, (_, index) => `u${index}`);

    const results = await Promise.all(users.map((user) => repo.join('g', participant(user))));

    expect(results.filter((result) => result === 'joined')).toHaveLength(8);
    expect(results.filter((result) => result === 'full')).toHaveLength(1);
    expect(await repo.activeParticipants('g')).toHaveLength(8);
  });

  it('frees a seat when someone leaves', async () => {
    await startCall();
    for (let index = 0; index < 7; index += 1) {
      await repo.join('g', participant(`u${index}`));
    }
    expect(await repo.join('g', participant('late'))).toBe('full');

    await repo.leave('p-u0', 'left', NOW_ISO);

    expect(await repo.join('g', participant('late'))).toBe('joined');
  });

  it('reports a user who is already in this or another call as busy, even when the call is full', async () => {
    await startCall();
    await startCall('other', 'x');
    expect(await repo.join('g', participant('host', { id: 'again' }))).toBe('user-busy');
    expect(await repo.join('g', participant('x', { id: 'again' }))).toBe('user-busy');
    for (let index = 0; index < 7; index += 1) {
      await repo.join('g', participant(`u${index}`));
    }

    expect(await repo.join('g', participant('x', { id: 'again' }))).toBe('user-busy');
  });

  it('refuses unknown, pending and ended calls', async () => {
    await pendingFrom('pending');
    await startCall();
    await repo.end('g', 'completed', NOW_ISO, NOW);

    expect(await repo.join('missing', participant('a'))).toBe('ended');
    expect(await repo.join('pending', participant('a'))).toBe('ended');
    expect(await repo.join('g', participant('a'))).toBe('ended');
    expect(await repo.isUserInCall('a')).toBe(false);
  });

  it('refuses a group join for a user in an open 1:1 call and a 1:1 insert for a user in a group call', async () => {
    await startCall();
    await callRepo.insertIfBothFree(oneToOne('a', 'b'));

    expect(await repo.join('g', participant('a'))).toBe('user-busy');
    expect(await repo.join('g', participant('b'))).toBe('user-busy');
    expect(await repo.join('g', participant('c'))).toBe('joined');
    expect(await callRepo.insertIfBothFree(oneToOne('c', 'd'))).toBe(false);
    expect(await callRepo.insertIfBothFree(oneToOne('d', 'c'))).toBe(false);
  });

  it('frees the user for both kinds of call after the 1:1 ends or the participant leaves', async () => {
    await startCall();
    await callRepo.insertIfBothFree(oneToOne('a', 'b'));
    await callRepo.end('a-b', 'ringing', 'cancelled', NOW_ISO);

    expect(await repo.join('g', participant('a'))).toBe('joined');
    await repo.leave('p-a', 'left', NOW_ISO);
    expect(await callRepo.insertIfBothFree(oneToOne('a', 'c'))).toBe(true);
  });

  it('resolves a 1:1 start racing a group join to exactly one', async () => {
    await startCall();

    const [joined, inserted] = await Promise.all([repo.join('g', participant('a')), callRepo.insertIfBothFree(oneToOne('a', 'b'))]);

    expect([joined === 'joined', inserted].filter(Boolean)).toHaveLength(1);
  });

  it('resolves a group join racing a 1:1 start to exactly one in the other order', async () => {
    await startCall();

    const [inserted, joined] = await Promise.all([callRepo.insertIfBothFree(oneToOne('b', 'a')), repo.join('g', participant('a'))]);

    expect([joined === 'joined', inserted].filter(Boolean)).toHaveLength(1);
  });

  it('stores the lease granted before the join', async () => {
    await startCall();

    await repo.join('g', participant('a', { lease: { window: { coverage: { audio: 2, video: 3 }, coveredUntil: NOW + 420_000 }, expiresAtMs: NOW + 300_000 } }));

    expect(await repo.findActiveForUser('a')).toMatchObject({
      participant: { leaseAudio: 2, leaseVideo: 3, leaseCoveredUntil: NOW + 420_000, leaseExpiresAt: NOW + 300_000 },
    });
  });
});

describe('participants', () => {
  it('finds the active call of a user and orders participants by arrival', async () => {
    await startCall();
    await repo.join('g', participant('a', { joinedAt: iso(NOW + 2000) }));
    await repo.join('g', participant('b', { joinedAt: iso(NOW + 1000) }));

    expect((await repo.activeParticipants('g')).map((row) => row.userId)).toEqual(['host', 'b', 'a']);
    expect(await repo.findActiveForUser('a')).toMatchObject({ call: { id: 'g' }, participant: { id: 'p-a' } });
    expect(await repo.findActiveForUser('z')).toBeNull();
    expect(await repo.isUserInCall('a')).toBe(true);
    expect(await repo.isUserInCall('z')).toBe(false);
  });

  it('leaves once, bumping the epoch once', async () => {
    await startCall();

    expect(await repo.leave('p-host', 'connection-lost', iso(NOW + 1000))).toMatchObject({ userId: 'host', leftAt: iso(NOW + 1000), leaveReason: 'connection-lost' });
    expect(await repo.leave('p-host', 'left', iso(NOW + 2000))).toBeNull();
    expect(await repo.leave('missing', 'left', NOW_ISO)).toBeNull();
    expect(await epochOf()).toBe(1);
    expect(await repo.findActiveForUser('host')).toBeNull();
    expect(await repo.activeParticipants('g')).toEqual([]);
  });

  it('requests the close of the open media of a participant in the same write as the departure', async () => {
    await startCall();
    await repo.join('g', participant('a'));
    await addSession('s-host', 'host', NOW);
    await addSession('s-host-closed', 'host', NOW, { closedAt: NOW });
    await addSession('s-a', 'a', NOW);
    await addTrack('t-host', { sessionId: 's-host' });
    await addTrack('t-host-requested', { sessionId: 's-host', closeRequestedAt: NOW - 1 });
    await addTrack('t-a', { sessionId: 's-a' });

    await repo.leave('p-host', 'left', iso(NOW + 1000));

    expect(await closeRequests()).toEqual({
      sessions: [
        ['s-a', null],
        ['s-host', NOW + 1000],
        ['s-host-closed', null],
      ],
      tracks: [
        ['t-a', null],
        ['t-host', NOW + 1000],
        ['t-host-requested', NOW - 1],
      ],
    });
  });

  it('requests the close of the sessions of the previous device in the same write as a rebind', async () => {
    await startCall();
    await repo.join('g', participant('a'));
    await addSession('s-host', 'host', NOW);
    await addSession('s-a', 'a', NOW);
    await addTrack('t-host', { sessionId: 's-host' });
    await addTrack('t-a', { sessionId: 's-a' });

    expect(await repo.rebindDevice('p-host', 'tablet', 'session-2', NOW + 5)).toBe(true);

    expect(await closeRequests()).toEqual({
      sessions: [
        ['s-a', null],
        ['s-host', NOW + 5],
      ],
      tracks: [
        ['t-a', null],
        ['t-host', NOW + 5],
      ],
    });
  });

  it('rebinds the device and records heartbeats only while live', async () => {
    await startCall();

    expect(await repo.rebindDevice('p-host', 'tablet', 'session-2', NOW)).toBe(true);
    await repo.touchHeartbeat('p-host', iso(NOW + 5000));
    expect((await repo.activeParticipants('g'))[0]).toMatchObject({ deviceToken: 'tablet', authSessionId: 'session-2', lastHeartbeatAt: iso(NOW + 5000) });

    await repo.leave('p-host', 'left', NOW_ISO);
    await repo.touchHeartbeat('p-host', iso(NOW + 9000));
    expect(await repo.rebindDevice('p-host', 'phone', 'session-3', NOW)).toBe(false);
    const [row] = await db.select().from(groupCallParticipants);
    expect(row).toMatchObject({ deviceToken: 'tablet', lastHeartbeatAt: iso(NOW + 5000) });
  });

  it('sets and clears a lease only for live participants', async () => {
    await startCall();
    const lease = { window: { coverage: { audio: 7, video: 8 }, coveredUntil: NOW + 420_000 }, expiresAtMs: NOW + 300_000 };

    expect(await repo.setLease('p-host', lease)).toBe(true);
    expect((await repo.activeParticipants('g'))[0]).toMatchObject({ leaseAudio: 7, leaseVideo: 8, leaseCoveredUntil: NOW + 420_000, leaseExpiresAt: NOW + 300_000 });
    expect(await repo.setLease('p-host', null)).toBe(true);
    expect((await repo.activeParticipants('g'))[0]).toMatchObject({ leaseAudio: 0, leaseVideo: 0, leaseCoveredUntil: null, leaseExpiresAt: null });

    await repo.leave('p-host', 'left', NOW_ISO);
    expect(await repo.setLease('p-host', lease)).toBe(false);
    expect(await repo.setLease('missing', null)).toBe(false);
  });
});

describe('call state', () => {
  it('bumps the epoch and changes the topology of live calls', async () => {
    await startCall();

    expect(await repo.bumpEpoch('g')).toBe(1);
    expect(await repo.bumpEpoch('g')).toBe(2);
    await repo.setTopology('g', 'sfu');
    expect(await repo.findById('g')).toMatchObject({ epoch: 2, topology: 'sfu' });

    await repo.end('g', 'completed', NOW_ISO, NOW);
    await repo.setTopology('g', 'direct');
    expect((await repo.findById('g'))!.topology).toBe('sfu');
    await expect(repo.bumpEpoch('missing')).rejects.toThrow();
  });

  it('returns a call to direct, clearing its leases and requesting the close of its sfu media at once', async () => {
    await startCall();
    await startCall('other', 'x');
    await repo.join('g', participant('a'));
    await repo.setTopology('g', 'to-direct');
    const lease = { window: { coverage: { audio: 2, video: 2 }, coveredUntil: NOW + 420_000 }, expiresAtMs: NOW + 300_000 };
    for (const participantId of ['p-host', 'p-a', 'p-x']) {
      await repo.setLease(participantId, lease);
    }
    await addSession('s-host', 'host', NOW);
    await addSession('s-other', 'x', NOW, { callId: 'other' });
    await addTrack('t-host', { sessionId: 's-host' });
    await addTrack('t-other', { sessionId: 's-other', callId: 'other' });

    await repo.returnToDirect('g', NOW + 10);

    expect(await repo.findById('g')).toMatchObject({ topology: 'direct' });
    expect((await repo.activeParticipants('g')).map((row) => row.leaseExpiresAt)).toEqual([null, null]);
    expect((await repo.activeParticipants('other')).map((row) => row.leaseExpiresAt)).toEqual([NOW + 300_000]);
    expect(await closeRequests()).toEqual({
      sessions: [
        ['s-host', NOW + 10],
        ['s-other', null],
      ],
      tracks: [
        ['t-host', NOW + 10],
        ['t-other', null],
      ],
    });
  });

  it('finds live calls by room and by source', async () => {
    await startCall('g', 'host', 'room');
    await pendingFrom('pending');

    expect(await repo.findLiveByRoom('room')).toMatchObject({ id: 'g' });
    expect(await repo.findLiveBySource('source')).toMatchObject({ id: 'pending', state: 'pending' });
    expect((await repo.findLive()).map((call) => call.id).sort()).toEqual(['g', 'pending']);

    await repo.end('g', 'completed', NOW_ISO, NOW);
    await repo.end('pending', 'cancelled', NOW_ISO, NOW);
    expect(await repo.findLiveByRoom('room')).toBeNull();
    expect(await repo.findLiveBySource('source')).toBeNull();
    expect(await repo.findLive()).toEqual([]);
  });

  it('ends a call, frees its participants and bumps the epoch', async () => {
    await startCall();
    await repo.join('g', participant('a'));
    const before = await epochOf();

    expect(await repo.end('g', 'completed', iso(NOW + 1000), NOW + 1000)).toMatchObject({ state: 'ended', endReason: 'completed', endedAt: iso(NOW + 1000), epoch: before + 1 });

    expect(await repo.isUserInCall('a')).toBe(false);
    expect(await epochOf()).toBe(before + 1);
    expect((await db.select().from(groupCallParticipants)).map((row) => [row.leftAt, row.leaveReason])).toEqual([
      [iso(NOW + 1000), 'call-ended'],
      [iso(NOW + 1000), 'call-ended'],
    ]);
    expect(await repo.end('g', 'alone', iso(NOW + 2000), NOW + 2000)).toBeNull();
    expect(await repo.findById('g')).toMatchObject({ endReason: 'completed', epoch: before + 1 });
  });

  it('cancels ringing invites and requests the close of open tracks and sessions', async () => {
    await startCall();
    await startCall('other', 'x');
    await repo.addInvites([invite('i1', 'a'), invite('i2', 'b'), invite('i3', 'c', { callId: 'other' })]);
    await repo.settleInvite('i2', 'declined');
    await addSession('s-open', 'host', NOW);
    await addSession('s-requested', 'a', NOW, { closeRequestedAt: NOW - 1 });
    await addSession('s-closed', 'b', NOW, { closedAt: NOW });
    await addSession('s-other', 'x', NOW, { callId: 'other' });
    await addTrack('t-open');
    await addTrack('t-requested', { closeRequestedAt: NOW - 1 });
    await addTrack('t-closed', { closedAt: NOW });
    await addTrack('t-other', { callId: 'other' });

    await repo.end('g', 'completed', NOW_ISO, NOW + 10);

    expect(await closeRequests()).toEqual({
      sessions: [
        ['s-closed', null],
        ['s-open', NOW + 10],
        ['s-other', null],
        ['s-requested', NOW - 1],
      ],
      tracks: [
        ['t-closed', null],
        ['t-open', NOW + 10],
        ['t-other', null],
        ['t-requested', NOW - 1],
      ],
    });
    expect(await repo.pendingSeats('g', NOW_ISO)).toBe(0);
    expect(await repo.pendingSeats('other', NOW_ISO)).toBe(1);
    expect(await repo.settleInvite('i2', 'accepted')).toBe(false);
    expect(await repo.isUserInCall('x')).toBe(true);
  });

  it('closes every live call at once', async () => {
    await startCall('g', 'a');
    await startCall('h', 'b');
    await startCall('old', 'c');
    await repo.end('old', 'completed', NOW_ISO, NOW);
    await pendingFrom('pending');
    await repo.addInvites([invite('i1', 'z', { callId: 'pending' })]);
    await addSession('s', 'a', NOW);

    const ended = await repo.closeAllLive('server-restart', iso(NOW + 1000), NOW + 1000);

    expect(ended.sort()).toEqual(['g', 'h', 'pending']);
    expect(await repo.findLive()).toEqual([]);
    expect(await repo.isUserInCall('a')).toBe(false);
    expect(await repo.isUserInCall('b')).toBe(false);
    expect(await repo.findById('g')).toMatchObject({ endReason: 'server-restart', epoch: 1 });
    expect(await repo.findById('old')).toMatchObject({ endReason: 'completed', epoch: 1 });
    expect(await repo.pendingSeats('pending', NOW_ISO)).toBe(0);
    expect(await repo.hasOverdueCloses(NOW + 1000)).toBe(true);
    expect(await repo.closeAllLive('server-restart', NOW_ISO, NOW)).toEqual([]);
  });
});

describe('upgrading a 1:1 call', () => {
  async function pendingUpgrade(): Promise<void> {
    await liveOneToOne('source', 'a', 'b');
    await repo.createPendingUpgrade(upgradeCall('g', 'source'));
  }

  function endSource(guard = repo.userFreeGuard('c')) {
    return db
      .update(calls)
      .set({ state: 'ended', endedAt: NOW_ISO, endReason: 'completed' })
      .where(and(eq(calls.id, 'source'), eq(calls.state, 'accepted'), guard));
  }

  function upgrade(participants: NewParticipant[], endedAtIso = NOW_ISO) {
    return repo.upgradeStatements({ groupCallId: 'g', sourceCallId: 'source', endedAtIso, participants });
  }

  async function runBatch(statements: ReturnType<typeof upgrade>): Promise<void> {
    const [first, ...rest] = statements;
    await db.batch([first!, ...rest]);
  }

  const trio = () => [participant('a'), participant('b'), participant('c')];

  it('creates one pending call per source', async () => {
    await liveOneToOne();
    const [first, second] = await Promise.all([
      repo.createPendingUpgrade(upgradeCall('g', 'source')),
      repo.createPendingUpgrade(upgradeCall('h', 'source')),
    ]);

    expect(first).toMatchObject({ id: 'g', state: 'pending', topology: 'direct', origin: 'private', sourceCallId: 'source' });
    expect(second).toEqual(first);
    expect(await repo.findLive()).toHaveLength(1);
  });

  it('refuses a pending upgrade without a source call', async () => {
    await expect(repo.createPendingUpgrade({ ...upgradeCall('g', 'source'), sourceCallId: null })).rejects.toThrow();
    expect(await repo.findLive()).toEqual([]);
  });

  it('stores a pending upgrade only while the source call is live', async () => {
    expect(await repo.createPendingUpgrade(upgradeCall('missing', 'nowhere'))).toBeNull();
    await callRepo.insertIfBothFree(oneToOne('r1', 'r2', 'ringing'));
    expect(await repo.createPendingUpgrade(upgradeCall('early', 'ringing'))).toBeNull();
    await liveOneToOne();
    await callRepo.end('source', 'accepted', 'completed', NOW_ISO);
    expect(await repo.createPendingUpgrade(upgradeCall('late', 'source'))).toBeNull();

    expect(await repo.findLive()).toEqual([]);
  });

  it('moves everyone over once the source ended in the same batch', async () => {
    await pendingUpgrade();

    await db.batch([endSource(), ...upgrade(trio())]);

    expect(await repo.findById('g')).toMatchObject({ state: 'active' });
    expect((await repo.activeParticipants('g')).map((row) => row.userId).sort()).toEqual(['a', 'b', 'c']);
    expect((await callRepo.findById('source'))!.state).toBe('ended');
  });

  it('activates nothing when another end at the same instant came first', async () => {
    await pendingUpgrade();
    await db.batch([endSource(), db.update(calls).set({ lastHeartbeatAt: NOW_ISO }).where(eq(calls.id, 'source'))]);

    await db.batch([endSource(), ...upgrade(trio())]);

    expect((await repo.findById('g'))!.state).toBe('pending');
    expect(await db.select().from(groupCallParticipants)).toEqual([]);
  });

  it('keeps the 1:1 when the pending call is no longer pending', async () => {
    await pendingUpgrade();
    await repo.end('g', 'cancelled', NOW_ISO, NOW);

    await db.batch([endSource(repo.upgradeGuard({ groupCallId: 'g', sourceCallId: 'source', userIds: ['a', 'b'], inviteeId: 'c' })), ...upgrade(trio())]);

    expect((await callRepo.findById('source'))!.state).toBe('accepted');
    expect(await db.select().from(groupCallParticipants)).toEqual([]);
  });

  it('keeps the 1:1 and the pending call when the invitee became busy', async () => {
    await pendingUpgrade();
    await callRepo.insertIfBothFree(oneToOne('c', 'd'));

    await db.batch([endSource(), ...upgrade(trio())]);

    expect((await callRepo.findById('source'))!.state).toBe('accepted');
    expect((await repo.findById('g'))!.state).toBe('pending');
    expect(await db.select().from(groupCallParticipants)).toEqual([]);
  });

  it('does nothing when the source ended at another instant', async () => {
    await pendingUpgrade();
    await callRepo.end('source', 'accepted', 'completed', iso(NOW - 1000));

    await runBatch(upgrade(trio()));

    expect((await repo.findById('g'))!.state).toBe('pending');
    expect(await db.select().from(groupCallParticipants)).toEqual([]);
  });

  it('adds nobody to a pending call that was cancelled', async () => {
    await pendingUpgrade();
    await repo.end('g', 'cancelled', NOW_ISO, NOW);
    await callRepo.end('source', 'accepted', 'completed', NOW_ISO);

    await runBatch(upgrade(trio()));

    expect((await repo.findById('g'))!.state).toBe('ended');
    expect(await db.select().from(groupCallParticipants)).toEqual([]);
  });

  it('never gives a second call to someone already busy elsewhere', async () => {
    await pendingUpgrade();
    await callRepo.end('source', 'accepted', 'completed', NOW_ISO);
    await callRepo.insertIfBothFree(oneToOne('c', 'd'));

    await runBatch(upgrade(trio()));

    expect(await repo.isUserInCall('c')).toBe(false);
  });

  it('judges the free guard against every open call, not the call being updated', async () => {
    await callRepo.insertIfBothFree(oneToOne('a', 'b', 'source'));
    const free = async (userId: string) => (await db.select({ id: groupCalls.id }).from(groupCalls).where(repo.userFreeGuard(userId))).length > 0;
    await startCall('g', 'member');

    expect(await free('a')).toBe(false);
    expect(await free('b')).toBe(false);
    expect(await free('member')).toBe(false);
    expect(await free('stranger')).toBe(true);
  });
});

describe('invites', () => {
  beforeEach(async () => {
    await startCall();
  });

  it('stores ringing invites once per invitee', async () => {
    expect(await repo.addInvites([])).toBe(0);
    expect(await repo.addInvites([invite('i1', 'a'), invite('i2', 'b')])).toBe(2);
    expect(await repo.addInvites([invite('i3', 'a'), invite('i4', 'c')])).toBe(1);
    expect(await repo.pendingSeats('g', NOW_ISO)).toBe(3);
    expect(await repo.findRingingInvite('g', 'a', NOW_ISO)).toEqual({ ...invite('i1', 'a'), state: 'ringing' });
    expect(await repo.findRingingInvite('g', 'z', NOW_ISO)).toBeNull();
  });

  it('settles an invite once and allows ringing again', async () => {
    await repo.addInvites([invite('i1', 'a')]);

    expect(await repo.settleInvite('i1', 'declined')).toBe(true);
    expect(await repo.settleInvite('i1', 'accepted')).toBe(false);
    expect(await repo.findRingingInvite('g', 'a', NOW_ISO)).toBeNull();
    expect(await repo.addInvites([invite('i2', 'a')])).toBe(1);
  });

  it('stops counting invites at their expiry and returns them once when expired', async () => {
    await repo.addInvites([invite('i1', 'a'), invite('i2', 'b', { expiresAt: iso(NOW + 90_000) })]);
    const later = iso(NOW + 45_000);

    expect(await repo.findRingingInvite('g', 'a', later)).toBeNull();
    expect(await repo.pendingSeats('g', later)).toBe(1);
    expect(await repo.expireInvites(later)).toEqual([{ ...invite('i1', 'a'), state: 'expired' }]);
    expect(await repo.expireInvites(later)).toEqual([]);
  });
});

describe('usage', () => {
  const monthStart = '2026-06-01T00:00:00.000Z';

  it('counts closed and still open relay windows of a user', async () => {
    await startCall('g', 'a');
    await db.update(groupCallParticipants).set({ relayMs: 30_000, relaySince: NOW_ISO }).where(eq(groupCallParticipants.id, 'p-a'));

    expect(await repo.relaySecondsForUser('a', monthStart, iso(NOW + 60_000))).toBe(90);
    expect(await repo.relaySecondsForUser('b', monthStart, iso(NOW + 60_000))).toBe(0);

    await repo.leave('p-a', 'left', iso(NOW + 10_000));
    expect(await repo.relaySecondsForUser('a', monthStart, iso(NOW + HOUR_MS))).toBe(40);
  });

  it('keeps counting a relayed call that started before the window', async () => {
    await startCall('g', 'a');
    await db.update(groupCallParticipants).set({ relayMs: 30_000, relaySince: NOW_ISO }).where(eq(groupCallParticipants.id, 'p-a'));
    const dayLater = NOW + 30 * HOUR_MS;

    expect(await repo.relaySecondsForUser('a', iso(dayLater - 24 * HOUR_MS), iso(dayLater))).toBe(24 * 3600 + 30);

    await repo.leave('p-a', 'left', iso(dayLater));
    expect(await repo.relaySecondsForUser('a', iso(dayLater), iso(dayLater + HOUR_MS))).toBe(0);
  });

  it('counts the live elapsed time of open sfu sessions', async () => {
    await startCall('g', 'a');
    await addSession('s1', 'a', NOW);

    expect(await repo.sfuSecondsForUser('a', monthStart, iso(NOW + 90_000))).toBe(90);
    expect(await repo.sfuSecondsForUser('a', monthStart, iso(NOW + HOUR_MS))).toBe(3600);
    expect(await repo.sfuSecondsForUser('b', monthStart, iso(NOW + HOUR_MS))).toBe(0);
  });

  it('adds closed sessions and clips every session to the window', async () => {
    await addSession('before', 'a', NOW - 3 * HOUR_MS, { closedAt: NOW - 2 * HOUR_MS });
    await addSession('straddling', 'a', NOW - 90 * 60_000, { closedAt: NOW - 30 * 60_000 });
    await addSession('closing', 'a', NOW - 60_000, { closeRequestedAt: NOW - 30_000 });
    await addSession('later', 'a', NOW + HOUR_MS);

    expect(await repo.sfuSecondsForUser('a', iso(NOW - HOUR_MS), NOW_ISO)).toBe(30 * 60 + 60);
    expect(await repo.sfuSecondsForUser('a', monthStart, NOW_ISO)).toBe(3600 + 3600 + 60);
  });

  it('stops counting a session whose close was never confirmed once the close grace has passed', async () => {
    await addSession('stuck', 'a', NOW, { closeRequestedAt: NOW + HOUR_MS });
    const graceSeconds = SFU_CLOSE_GRACE_MS / 1000;

    expect(await repo.sfuSecondsForUser('a', monthStart, iso(NOW + HOUR_MS + 60_000))).toBe(3600 + 60);
    expect(await repo.sfuSecondsForUser('a', monthStart, iso(NOW + 48 * HOUR_MS))).toBe(3600 + graceSeconds);
    expect(await repo.sfuSecondsForUser('a', iso(NOW + 2 * HOUR_MS), iso(NOW + 48 * HOUR_MS))).toBe(0);
  });

  it('stops counting the open session of a participant who left once the close grace has passed', async () => {
    await startCall('g', 'a');
    await addSession('s1', 'a', NOW);
    await repo.leave('p-a', 'connection-lost', iso(NOW + HOUR_MS));
    await db.update(groupCallSfuSessions).set({ closeRequestedAt: null });

    expect(await repo.sfuSecondsForUser('a', monthStart, iso(NOW + 48 * HOUR_MS))).toBe(3600 + SFU_CLOSE_GRACE_MS / 1000);
  });

  it.each([
    ['session', (closeRequestedAt: number | null, closedAt: number | null) => addSession('s', 'a', 0, { closeRequestedAt, closedAt })],
    ['track', (closeRequestedAt: number | null, closedAt: number | null) => addTrack('t', { closeRequestedAt, closedAt })],
  ])('reports an overdue %s close until it is confirmed', async (_name, add) => {
    await add(NOW, null);

    expect(await repo.hasOverdueCloses(NOW - 1)).toBe(false);
    expect(await repo.hasOverdueCloses(NOW)).toBe(true);

    await db.update(groupCallSfuSessions).set({ closedAt: NOW });
    await db.update(groupCallTracks).set({ closedAt: NOW });
    expect(await repo.hasOverdueCloses(NOW)).toBe(false);
  });

  it.each([
    ['session', (closeRequestedAt: number) => addSession('s', 'a', 0, { closeRequestedAt })],
    ['track', (closeRequestedAt: number) => addTrack('t', { closeRequestedAt })],
  ])('stops reporting a %s close requested before the lower bound', async (_name, add) => {
    await add(NOW);

    expect(await repo.hasOverdueCloses(NOW, NOW - 1)).toBe(true);
    expect(await repo.hasOverdueCloses(NOW, NOW)).toBe(false);
    expect(await repo.hasOverdueCloses(NOW)).toBe(true);
  });

  it('ignores open sessions and tracks nobody asked to close', async () => {
    await addSession('s', 'a', 0);
    await addTrack('t');

    expect(await repo.hasOverdueCloses(NOW)).toBe(false);
  });
});
