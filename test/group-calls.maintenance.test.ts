import { afterEach, describe, expect, it, vi } from 'vitest';
import { realtimeCommitments } from '@/database/schema.js';
import { ANALYTICS_LAG_MS } from '@/modules/calls/index.js';
import { leaseOf } from '@/modules/group-calls/group-call.repository.js';
import type { GroupParticipantRecord } from '@/modules/group-calls/group-call.types.js';
import {
  commitmentBytes,
  coverageFor,
  leaseBytes,
  nextLeaseWindow,
  SFU_CLOSE_GRACE_MS,
  SFU_LEASE_MS,
  type LeaseRequest,
} from '@/modules/group-calls/sfu-lease.js';
import type { RealtimeQuota } from '@/modules/realtime-quota/index.js';
import { ANSWER, CALL, GB, setup, START, withPublishers, type Setup } from './support/group-call-media-fixture.js';
import {
  beat,
  clock,
  closeScenario,
  groupOf,
  join,
  liveRows,
  media,
  member,
  meterAt,
  migrating,
  ready,
  sfuCall,
  start,
  stateWith,
  type Harness,
} from './support/group-call-scenario.js';
import { waitForEvent } from './support/socket-harness.js';

afterEach(closeScenario);

async function sweep(s: Setup, live: (participant: GroupParticipantRecord) => boolean = () => true) {
  const call = await s.repository.findById(CALL);
  if (!call) {
    throw new Error('call not found');
  }
  return s.media.runMaintenance([{ call, participants: await s.repository.activeParticipants(CALL), live }]);
}

async function commitmentsOf(s: Setup, userId?: string) {
  const rows = await s.commitments();
  return rows.filter((row) => row.kind === 'sfu' && (userId === undefined || row.userId === userId)).map(({ bytes, expiresAt }) => ({ bytes, expiresAt }));
}

function staleMeter(quota: RealtimeQuota): void {
  const measured = quota.snapshot.bind(quota);
  vi.spyOn(quota, 'snapshot').mockImplementation(async () => ({ ...(await measured()), healthy: false }));
}

function joinFor(s: Setup, userId: string): LeaseRequest {
  return { userId, previous: null, next: nextLeaseWindow(coverageFor(4, 'normal'), s.clock.now), purpose: 'join' };
}

function overrun(s: Setup) {
  return { bytes: leaseBytes(coverageFor(3, 'normal'), SFU_LEASE_MS), expiresAt: s.clock.now + SFU_LEASE_MS + ANALYTICS_LAG_MS };
}

describe('group call lease renewal', () => {
  it('renews a live participant at 4 min with a commitment for the extension only', async () => {
    const s = await setup();
    const first = leaseOf(await s.participantOf('alice'))!;
    s.clock.now += 239_999;
    await sweep(s);
    expect(await commitmentsOf(s)).toEqual([]);

    s.clock.now += 1;
    await sweep(s);

    const renewed = leaseOf(await s.participantOf('alice'))!;
    expect(renewed).toEqual({ window: nextLeaseWindow(coverageFor(3, 'normal'), s.clock.now), expiresAtMs: s.clock.now + SFU_LEASE_MS });
    expect((await commitmentsOf(s, 'alice')).map((row) => row.bytes)).toEqual([commitmentBytes(first.window, renewed.window, s.clock.now)]);
  });

  it('does not renew a participant silent for more than 180 s', async () => {
    const s = await setup();
    s.clock.now += 240_000;
    await sweep(s, (participant) => participant.userId !== 'bob');
    expect(await commitmentsOf(s, 'bob')).toEqual([]);
    expect(await commitmentsOf(s, 'alice')).toHaveLength(1);
    expect(leaseOf(await s.participantOf('bob'))?.expiresAtMs).toBe(START + SFU_LEASE_MS);
  });

  it('stops renewing when the meter is older than 10 min and expires the participants when their leases end', async () => {
    const s = await setup();
    const alice = await s.publish('alice', ['audio']);
    staleMeter(s.quota);
    s.budget.invalidate();
    s.clock.now += 240_000;
    expect(await sweep(s)).toEqual({ expired: [], endCalls: [] });
    expect(await commitmentsOf(s)).toEqual([]);

    s.clock.now += 60_000;
    const result = await sweep(s);

    expect([...result.expired].sort()).toEqual(['p-alice', 'p-bob', 'p-carol']);
    expect(s.sfu.forceClosed(alice)).toEqual(['0']);
    expect((await s.sessionRow(alice))?.closedAt).toBe(s.clock.now);
  });

  it('neither renews nor expires leases on a direct call and never ends it for the quota', async () => {
    const s = await setup({ topology: 'direct' });
    s.clock.now += 240_000;
    await sweep(s);
    s.clock.now += 60_000;
    expect(await sweep(s)).toEqual({ expired: [], endCalls: [] });
    await s.meterAt(910 * GB);
    expect(await sweep(s)).toEqual({ expired: [], endCalls: [] });
    expect(await commitmentsOf(s)).toEqual([]);
  });
});

describe('group call force close retries and overruns', () => {
  it('records an overrun every lease period and blocks new joins while force close keeps failing', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }, { userId: 'bob', kind: 'camera' }] });
    s.sfu.closesFail = true;
    s.clock.now += SFU_LEASE_MS;
    expect((await sweep(s, () => false)).expired).toHaveLength(3);
    expect(await s.sessionRow(alice)).toMatchObject({ closeRequestedAt: s.clock.now, closedAt: null });
    expect(await commitmentsOf(s)).toEqual([]);

    s.clock.now += SFU_CLOSE_GRACE_MS;
    await s.media.runMaintenance([]);

    expect(await commitmentsOf(s, 'alice')).toEqual([overrun(s)]);
    expect(await commitmentsOf(s)).toHaveLength(3);
    expect(await s.leases.grant(joinFor(s, 'zed'))).toBe(false);

    s.clock.now += 2000;
    await s.media.runMaintenance([]);
    expect(await commitmentsOf(s)).toHaveLength(3);

    s.clock.now += SFU_LEASE_MS;
    await s.media.runMaintenance([]);
    expect(await commitmentsOf(s, 'alice')).toHaveLength(2);
    expect(await commitmentsOf(s)).toHaveLength(6);

    s.sfu.closesFail = false;
    await s.media.runMaintenance([]);
    expect((await s.sessionRow(alice))?.closedAt).toBe(s.clock.now);
    expect(await s.repository.hasOverdueCloses(s.clock.now)).toBe(false);
    expect(await s.leases.grant(joinFor(s, 'zed'))).toBe(true);
  });

  it('records overruns for the old session of a live participant whose restart close failed', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] });
    s.sfu.closesFail = true;
    const { sessionId } = await s.media.openSession(s.actor('alice'), { restart: true });
    s.clock.now += SFU_CLOSE_GRACE_MS;

    expect(await sweep(s)).toEqual({ expired: [], endCalls: [] });

    expect(await commitmentsOf(s, 'alice')).toEqual([overrun(s)]);
    expect(await s.sessionRow(alice)).toMatchObject({ closedAt: null, overrunUntil: s.clock.now + SFU_LEASE_MS });
    expect(await s.sessionRow(sessionId)).toMatchObject({ closeRequestedAt: null, closedAt: null, overrunUntil: null });
  });

  it('marks tracks closed when getSession says inactive or lists nothing although the close failed', async () => {
    const s = await setup();
    const { bob, carol } = await withPublishers(s);
    s.sfu.closesFail = true;
    await s.media.closeParticipant(await s.participantOf('bob'), { tail: false });
    await s.media.closeParticipant(await s.participantOf('carol'), { tail: false });
    s.sfu.droppedSessions.add(bob);
    const reported = s.sfu.getSession.bind(s.sfu);
    vi.spyOn(s.sfu, 'getSession').mockImplementation((sessionId) => (sessionId === carol ? Promise.resolve([]) : reported(sessionId)));

    await s.media.retryCloses();

    for (const session of [bob, carol]) {
      expect(await s.repository.openTracks(session)).toEqual([]);
      expect((await s.sessionRow(session))?.closedAt).toBe(s.clock.now);
    }
    expect(await s.repository.hasOverdueCloses(s.clock.now)).toBe(false);
  });

  it('keeps the close requested while getSession fails or still reports the track active', async () => {
    const s = await setup();
    const bob = await s.publish('bob', ['audio']);
    s.sfu.closesFail = true;
    await s.media.closeParticipant(await s.participantOf('bob'), { tail: false });
    s.sfu.failNext('getSession');
    await s.media.retryCloses();
    expect(await s.repository.openTracks(bob)).toHaveLength(1);
    await s.media.retryCloses();
    expect(await s.repository.openTracks(bob)).toHaveLength(1);
    expect(s.sfu.count('getSession')).toBe(2);
    expect(await s.sessionRow(bob)).toMatchObject({ closedAt: null });
  });

  it('force closes remote tracks the sfu kept after a timed out pull, but never recorded ones', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    s.sfu.failAfterApplying('addRemoteTracks');
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    expect(s.sfu.activeMids(alice)).toEqual(['100']);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'audio' }] });

    await s.media.retryCloses();

    expect(s.sfu.forceClosed(alice)).toEqual(['100']);
    expect(s.sfu.activeMids(alice)).toEqual(['101']);
    s.clock.now += SFU_CLOSE_GRACE_MS;
    await s.media.retryCloses();
    const reads = s.sfu.count('getSession');
    await s.media.retryCloses();
    expect(s.sfu.count('getSession')).toBe(reads);
  });
});

describe('group call pulls beyond the lease', () => {
  it('closes pulls beyond a shrunk renewal, pulls of a departing publisher first', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    await s.media.pull(s.actor('alice'), {
      tracks: [
        { userId: 'carol', kind: 'audio' },
        { userId: 'carol', kind: 'camera' },
        { userId: 'bob', kind: 'audio' },
        { userId: 'bob', kind: 'camera' },
      ],
    });
    const carol = await s.participantOf('carol');
    await s.repository.leave(carol.id, 'left', new Date(s.clock.now).toISOString());
    s.sfu.failNext('closeTracks');
    await s.media.closeParticipant(carol, { tail: false });
    s.clock.now += 240_000;

    await sweep(s);

    expect(leaseOf(await s.participantOf('alice'))?.window.coverage).toEqual(coverageFor(2, 'normal'));
    expect(s.sfu.forceClosed(alice)).toEqual(['100']);
    expect((await s.repository.openTracks(alice)).map((track) => track.mid)).toEqual(['101', '102', '103']);
  });

  it('closes pulls beyond a lease that shrank even after a late renegotiate, newest first', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    await s.media.pull(s.actor('alice'), {
      tracks: [
        { userId: 'bob', kind: 'audio' },
        { userId: 'bob', kind: 'camera' },
        { userId: 'carol', kind: 'audio' },
        { userId: 'carol', kind: 'camera' },
      ],
    });
    await s.lease('alice', { audio: 1, video: 1 });
    await s.media.renegotiate(s.actor('alice'), { sessionDescription: ANSWER });

    await sweep(s);

    expect(s.sfu.forceClosed(alice)).toEqual(['102', '103']);
    expect(await s.repository.openPullCounts('p-alice')).toEqual({ audio: 1, video: 1 });
  });
});

describe('group call quota level on the sfu', () => {
  it('moves camera pulls to the low layer from 60%, keeps every video track up to 85% and ends sfu calls at 90%', async () => {
    const s = await setup();
    const bob = await s.publish('bob');
    const carol = await s.publish('carol', ['audio', 'camera', 'screen']);
    const alice = (await s.media.openSession(s.actor('alice'))).sessionId;
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera' }, { userId: 'carol', kind: 'screen' }, { userId: 'bob', kind: 'audio' }] });
    const bobCamera = (await s.tracksOf(bob)).find((track) => track.kind === 'camera')!;

    await s.meterAt(610 * GB);
    expect(await sweep(s)).toEqual({ expired: [], endCalls: [] });
    expect(s.sfu.ridUpdates).toEqual([{ sessionId: alice, tracks: [{ mid: '100', sessionId: bob, trackName: bobCamera.trackName, preferredRid: 'l' }] }]);
    expect((await s.tracksOf(alice)).find((track) => track.mid === '100')?.rid).toBe('l');

    for (const used of [760, 860]) {
      await s.meterAt(used * GB);
      expect(await sweep(s)).toEqual({ expired: [], endCalls: [] });
    }
    expect(s.sfu.ridUpdates).toHaveLength(1);
    expect(s.sfu.closes).toEqual([]);

    await s.meterAt(910 * GB);
    expect(await sweep(s)).toEqual({ expired: [], endCalls: [{ callId: CALL, reason: 'quota-exhausted' }] });
    expect(s.sfu.forceClosed(alice)).toEqual(['100', '101', '102']);
    expect(s.sfu.forceClosed(bob)).toEqual(['0', '1']);
    expect(s.sfu.forceClosed(carol)).toEqual(['0', '1', '2']);
    for (const session of [alice, bob, carol]) {
      expect((await s.sessionRow(session))?.closedAt).toBe(s.clock.now);
    }
  });
});

async function sessionFor(h: Harness, callId: string, userId: string): Promise<string> {
  const [participant] = (await liveRows(h, callId)).filter((row) => row.userId === userId);
  if (!participant) {
    throw new Error('participant not found');
  }
  const sessionId = `s-${userId}`;
  await h.groupCallRepository.insertSession({ id: sessionId, callId, participantId: participant.id, userId, createdAt: clock.now });
  await h.groupCallRepository.insertTracks([
    { id: `t-${userId}`, sessionId, callId, direction: 'publish', kind: 'audio', mid: '0', trackName: `audio-${userId}`, sourceTrackId: null, rid: null, createdAt: clock.now },
  ]);
  return sessionId;
}

async function epochOf(h: Harness, callId: string): Promise<number> {
  return (await h.groupCallRepository.findById(callId))?.epoch ?? -1;
}

describe('group call maintenance in the service', () => {
  it('renews live participants and removes one whose lease ran out with reason lease-expired and one epoch bump', async () => {
    const { h, alice, bob, carol, callId } = await sfuCall();
    clock.now += 200_000;
    await beat(h, alice, callId);
    await beat(h, bob, callId);
    clock.now += 40_000;
    await h.groupCallService.runMaintenance();
    expect(media(h).grants.filter((grant) => grant.purpose === 'renew').map((grant) => [grant.userId, grant.granted])).toEqual([
      [alice.id, true],
      [bob.id, true],
    ]);
    const epoch = await epochOf(h, callId);
    const left = waitForEvent(carol.client, 'group-call:left');

    clock.now += 60_000;
    await h.groupCallService.runMaintenance();

    expect(await left).toEqual({ callId, reason: 'lease-expired' });
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id, bob.id]);
    expect(await epochOf(h, callId)).toBe(epoch + 1);
    expect(media(h).closed(carol.id, false)).toBe(true);
  });

  it('stops renewing on a stale meter and drops the call when the leases end', async () => {
    const { h, alice, bob, carol, callId } = await sfuCall();
    const session = await sessionFor(h, callId, alice.id);
    staleMeter(h.realtimeQuota);
    h.callBudget.invalidate();
    clock.now += 200_000;
    for (const user of [alice, bob, carol]) {
      await beat(h, user, callId);
    }
    clock.now += 40_000;
    await h.groupCallService.runMaintenance();
    expect(media(h).grants.filter((grant) => grant.purpose === 'renew').map((grant) => grant.granted)).toEqual([false, false, false]);

    clock.now += 60_000;
    await h.groupCallService.runMaintenance();

    expect((await h.groupCallRepository.findById(callId))?.endReason).toBe('completed');
    expect(h.groupSfu.forceClosed(session)).toEqual(['0']);
  });

  it('closes the sfu after a successful return to direct and stops renewing', async () => {
    const { h, alice, bob, callId } = await migrating();
    const sessions = [await sessionFor(h, callId, alice.id), await sessionFor(h, callId, bob.id)];
    await ready(h, alice, callId, 'direct');
    const direct = stateWith(alice.client, (state) => state.topology === 'direct');
    bob.client.emit('group-call:topology-ready', { callId, topology: 'direct' });
    await direct;
    for (const session of sessions) {
      expect(h.groupSfu.forceClosed(session)).toEqual(['0']);
      expect((await h.groupCallRepository.findSession(session))?.closedAt).toBe(clock.now);
    }
    const commitments = (await h.db.select().from(realtimeCommitments)).length;
    const grants = media(h).grants.length;

    for (const step of [240_000, 120_000]) {
      clock.now += step;
      await beat(h, alice, callId);
      await beat(h, bob, callId);
      await h.groupCallService.runMaintenance();
    }

    expect((await h.db.select().from(realtimeCommitments)).length).toBe(commitments);
    expect(media(h).grants).toHaveLength(grants);
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id, bob.id]);
    expect((await h.groupCallRepository.findById(callId))?.state).toBe('active');
  });

  it('ends sfu calls with quota-exhausted at 90% while a direct call keeps going', async () => {
    const { h, callId, dave } = await sfuCall();
    const erin = await member(h, 'Erinn');
    const directRoom = await groupOf(h, dave, [erin]);
    const directId = await start(dave, directRoom);
    await join(erin, directId);

    await meterAt(h, 910 * GB);
    await h.groupCallService.runMaintenance();

    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'quota-exhausted' });
    expect(await h.groupCallRepository.findById(directId)).toMatchObject({ state: 'active', topology: 'direct' });
  });
});
