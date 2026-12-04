import { afterEach, describe, expect, it, vi } from 'vitest';
import { realtimeCommitments } from '@/database/schema.js';
import { ANALYTICS_LAG_MS, RING_TIMEOUT_MS } from '@/modules/calls/index.js';
import { leaseOf } from '@/modules/group-calls/group-call.repository.js';
import { GROUP_HEARTBEAT_LIVENESS_MS, type CallSerializer, type GroupParticipantRecord } from '@/modules/group-calls/group-call.types.js';
import {
  commitmentBytes,
  coverageFor,
  leaseBytes,
  nextLeaseWindow,
  SFU_CLOSE_GRACE_MS,
  SFU_LEASE_MS,
  type LeaseRequest,
} from '@/modules/group-calls/sfu-lease.js';
import { RENEWAL_METER_MAX_AGE_MS, type RealtimeQuota } from '@/modules/realtime-quota/index.js';
import { SFU_RETRY_BACKOFF_MAX_MS } from '@/modules/group-calls/group-call.media.js';
import { ANSWER, CALL, GB, OTHER_CALL, setup, START, withPublishers, type Setup } from './support/group-call-media-fixture.js';
import {
  beat,
  clock,
  closeScenario,
  directCall,
  groupOf,
  join,
  leave,
  liveRows,
  media,
  member,
  meterAt,
  migrating,
  newDevice,
  ready,
  sfuCall,
  start,
  stateWith,
  type Harness,
} from './support/group-call-scenario.js';
import { publishOf } from './support/sdp-fixture.js';
import { settle, waitForEvent } from './support/socket-harness.js';

afterEach(closeScenario);

async function sweep(s: Setup, live: (participant: GroupParticipantRecord) => boolean = () => true, callIds: string[] = [CALL]) {
  const liveCalls = [];
  for (const callId of callIds) {
    const call = await s.repository.findById(callId);
    if (!call) {
      throw new Error('call not found');
    }
    liveCalls.push({ call, live });
  }
  return s.media.runMaintenance(liveCalls);
}

async function leaseOfId(s: Setup, participantId: string) {
  const participant = await s.repository.findParticipant(participantId);
  return participant ? leaseOf(participant) : null;
}

async function commitmentsOf(s: Setup, userId?: string) {
  const rows = await s.commitments();
  return rows.filter((row) => row.kind === 'sfu' && (userId === undefined || row.userId === userId)).map(({ bytes, expiresAt }) => ({ bytes, expiresAt }));
}

function staleMeter(quota: RealtimeQuota, ageMs = RENEWAL_METER_MAX_AGE_MS + 1): void {
  const measured = quota.snapshot.bind(quota);
  vi.spyOn(quota, 'snapshot').mockImplementation(async () => ({ ...(await measured()), healthy: false, renewable: ageMs <= RENEWAL_METER_MAX_AGE_MS }));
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

  it('keeps renewing live leases while the meter is between 10 and 30 min old', async () => {
    const s = await setup();
    await s.publish('alice', ['audio']);
    staleMeter(s.quota, 20 * 60_000);
    s.budget.invalidate();
    s.clock.now += 240_000;
    expect(await sweep(s)).toEqual({ expired: [], endCalls: [] });
    expect(await commitmentsOf(s)).not.toEqual([]);

    s.clock.now += 60_000;
    expect(await sweep(s)).toEqual({ expired: [], endCalls: [] });
  });

  it('stops renewing when the meter is older than 30 min and expires the participants when their leases end', async () => {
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
    s.clock.now += SFU_RETRY_BACKOFF_MAX_MS;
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
    s.clock.now += SFU_RETRY_BACKOFF_MAX_MS;
    await s.media.retryCloses();
    expect(await s.repository.openTracks(bob)).toHaveLength(1);
    expect(s.sfu.count('getSession')).toBe(2);
    s.sfu.missingSessions.set(bob, 500);
    s.clock.now += SFU_RETRY_BACKOFF_MAX_MS;
    await s.media.retryCloses();
    expect(await s.repository.openTracks(bob)).toHaveLength(1);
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
    await s.media.publish(s.actor('carol'), publishOf(['screen', 'screenAudio'], 2));
    await s.media.pull(s.actor('alice'), {
      tracks: [
        { userId: 'carol', kind: 'audio' },
        { userId: 'carol', kind: 'camera' },
        { userId: 'bob', kind: 'audio' },
        { userId: 'bob', kind: 'camera' },
        { userId: 'carol', kind: 'screenAudio' },
      ],
    });
    const carol = await s.participantOf('carol');
    await s.repository.leave(carol.id, 'left', new Date(s.clock.now).toISOString());
    s.sfu.failNext('closeTracks');
    await s.media.closeParticipant(carol, { tail: false });
    s.clock.now += 240_000;

    await sweep(s);

    expect(leaseOf(await s.participantOf('alice'))?.window.coverage).toEqual(coverageFor(2, 'normal'));
    expect(s.sfu.forceClosed(alice)).toEqual(['104']);
    expect((await s.repository.openTracks(alice)).map((track) => track.mid)).toEqual(['100', '101', '102', '103']);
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

describe('group call maintenance under a slow or failing sfu', () => {
  it('renews a second call while a force close of the first is stuck and skips an overlapping run', async () => {
    const s = await setup();
    await s.publish('carol', ['audio']);
    s.clock.now += 240_000;
    await s.lease('carol', coverageFor(3, 'normal'), s.clock.now - 1);
    const release = s.sfu.hold('closeTracks');

    const running = sweep(s, () => true, [CALL, OTHER_CALL]);
    await vi.waitFor(() => expect(s.sfu.count('closeTracks')).toBe(1));

    expect((await leaseOfId(s, 'p-mallory'))?.expiresAtMs).toBe(s.clock.now + SFU_LEASE_MS);
    expect((await leaseOfId(s, 'p-alice'))?.expiresAtMs).toBe(s.clock.now + SFU_LEASE_MS);
    expect(await s.media.runMaintenance([])).toEqual({ expired: [], endCalls: [] });
    expect(s.sfu.count('closeTracks')).toBe(1);
    release();
    expect((await running).expired).toEqual(['p-carol']);
  });

  it('records one overrun when a run overlaps one stuck on the sfu', async () => {
    const s = await setup();
    const bob = await s.publish('bob', ['audio']);
    s.sfu.closesFail = true;
    await s.media.closeParticipant(await s.participantOf('bob'), { tail: false });
    s.clock.now += SFU_CLOSE_GRACE_MS;
    const release = s.sfu.hold('getSession');

    const first = s.media.runMaintenance([]);
    await vi.waitFor(() => expect(s.sfu.count('getSession')).toBe(1));
    await s.media.runMaintenance([]);
    release();
    await first;

    expect(await commitmentsOf(s, 'bob')).toEqual([overrun(s)]);
    expect(await s.sessionRow(bob)).toMatchObject({ closedAt: null, overrunUntil: s.clock.now + SFU_LEASE_MS });
  });

  it('backs off a session whose close keeps failing and a failing layer change', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera' }] });
    s.sfu.closesFail = true;
    await s.media.closeParticipant(await s.participantOf('carol'), { tail: false });
    await s.media.retryCloses();
    const closes = s.sfu.count('closeTracks');
    await s.media.retryCloses();
    expect(s.sfu.count('closeTracks')).toBe(closes);

    await s.meterAt(610 * GB);
    s.sfu.failNext('updateRids');
    await s.media.enforceLevel();
    await s.media.enforceLevel();
    expect(s.sfu.count('updateRids')).toBe(1);
    s.clock.now += SFU_RETRY_BACKOFF_MAX_MS;
    await s.media.enforceLevel();
    expect(s.sfu.ridUpdates).toEqual([expect.objectContaining({ sessionId: alice })]);
    await s.media.retryCloses();
    expect(s.sfu.count('closeTracks')).toBeGreaterThan(closes);
  });

  it('does not close healthy pulls again while an excess close is still unconfirmed', async () => {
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
    s.sfu.closesFail = true;
    await sweep(s);
    expect((await s.repository.openTracks(alice)).filter((track) => track.closeRequestedAt !== null).map((track) => track.mid)).toEqual(['102', '103']);

    s.sfu.closesFail = false;
    s.clock.now += SFU_RETRY_BACKOFF_MAX_MS;
    await s.lease('alice', { audio: 1, video: 1 });
    await sweep(s);

    expect((await s.repository.openTracks(alice)).map((track) => track.mid)).toEqual(['100', '101']);
    expect(s.sfu.forceClosed(alice).filter((mid) => mid === '100' || mid === '101')).toEqual([]);
  });

  it('stores orphan tracks as close requests so a failed close is retried, charged and blocks joins', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    s.sfu.failAfterApplying('addRemoteTracks');
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera' }] })).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    s.sfu.closesFail = true;

    await s.media.retryCloses();

    expect((await s.repository.openTracks(alice)).map((track) => [track.mid, track.direction, track.kind, track.closeRequestedAt])).toEqual([['100', 'pull', 'camera', s.clock.now]]);
    expect(await s.repository.hasOverdueCloses(s.clock.now)).toBe(true);
    s.clock.now += SFU_CLOSE_GRACE_MS;
    await s.media.runMaintenance([]);
    expect(await commitmentsOf(s, 'alice')).toEqual([{ bytes: leaseBytes({ audio: 0, video: 1 }, SFU_LEASE_MS), expiresAt: s.clock.now + SFU_LEASE_MS + ANALYTICS_LAG_MS }]);
    expect(await s.leases.grant(joinFor(s, 'zed'))).toBe(false);

    s.sfu.closesFail = false;
    s.clock.now += SFU_RETRY_BACKOFF_MAX_MS;
    await s.media.runMaintenance([]);
    expect(await s.repository.openTracks(alice)).toEqual([]);
    expect(s.sfu.activeMids(alice)).toEqual([]);
    expect(await s.repository.hasOverdueCloses(s.clock.now)).toBe(false);
  });

  it('stores orphan tracks already requested for close so a failure right after storing them is retried', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    s.sfu.failAfterApplying('addRemoteTracks');
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera' }] })).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    const openTracks = s.repository.openTracks.bind(s.repository);
    vi.spyOn(s.repository, 'openTracks').mockImplementationOnce(openTracks).mockRejectedValueOnce(new Error('db hiccup'));

    await s.media.retryCloses();

    expect((await s.repository.openTracks(alice)).map((track) => [track.mid, track.closeRequestedAt])).toEqual([['100', s.clock.now]]);
    expect(await s.repository.hasOverdueCloses(s.clock.now)).toBe(true);
    await s.media.retryCloses();
    expect(await s.repository.openTracks(alice)).toEqual([]);
    expect(s.sfu.activeMids(alice)).toEqual([]);
  });

  it('counts a session the sfu no longer knows (404 or 410) as closed', async () => {
    const s = await setup();
    const { bob, carol } = await withPublishers(s);
    s.sfu.closesFail = true;
    await s.media.closeParticipant(await s.participantOf('bob'), { tail: false });
    await s.media.closeParticipant(await s.participantOf('carol'), { tail: false });
    s.sfu.missingSessions.set(bob, 404);
    s.sfu.missingSessions.set(carol, 410);

    await s.media.retryCloses();

    for (const session of [bob, carol]) {
      expect(await s.repository.openTracks(session)).toEqual([]);
      expect((await s.sessionRow(session))?.closedAt).toBe(s.clock.now);
    }
    expect(await s.repository.hasOverdueCloses(s.clock.now)).toBe(false);
  });

  it('counts tracks as closed at once when the forced close finds the session already gone, so new group calls stay available', async () => {
    const s = await setup();
    const { bob, carol } = await withPublishers(s);
    s.sfu.goneOnClose.set(bob, 410);
    s.sfu.goneOnClose.set(carol, 404);

    await s.media.closeParticipant(await s.participantOf('bob'), { tail: false });
    await s.media.closeParticipant(await s.participantOf('carol'), { tail: false });

    for (const session of [bob, carol]) {
      expect(await s.repository.openTracks(session)).toEqual([]);
    }
    s.clock.now += SFU_CLOSE_GRACE_MS * 2;
    expect(await s.repository.hasOverdueCloses(s.clock.now)).toBe(false);
  });

  it('records the added coverage when another track of the session becomes overdue within the period', async () => {
    const s = await setup();
    await withPublishers(s);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }, { userId: 'bob', kind: 'camera' }] });
    s.sfu.closesFail = true;
    await s.media.close(s.actor('alice'), { mids: ['100'] });
    s.clock.now += SFU_CLOSE_GRACE_MS;
    await s.media.runMaintenance([]);
    expect((await commitmentsOf(s, 'alice')).map((row) => row.bytes)).toEqual([leaseBytes({ audio: 1, video: 0 }, SFU_LEASE_MS)]);

    s.clock.now += 10_000;
    await s.media.close(s.actor('alice'), { mids: ['101'] });
    s.clock.now += SFU_CLOSE_GRACE_MS;
    await s.media.runMaintenance([]);

    expect((await commitmentsOf(s, 'alice')).map((row) => row.bytes)).toEqual([leaseBytes({ audio: 1, video: 0 }, SFU_LEASE_MS), leaseBytes({ audio: 0, video: 1 }, SFU_LEASE_MS)]);
  });

  it('does not close a participant whose lease a join granted again after the lease step', async () => {
    const s = await setup();
    const carol = await s.publish('carol', ['audio']);
    await s.lease('carol', coverageFor(3, 'normal'), s.clock.now - 1);
    const call = (await s.repository.findById(CALL))!;
    const serialize: CallSerializer = async (_callId, task) => {
      const outcome = await task();
      await s.lease('carol');
      return outcome;
    };

    const result = await s.media.runMaintenance([{ call, live: () => true }], { serialize });

    expect(result.expired).toEqual([]);
    expect(s.sfu.forceClosed(carol)).toEqual([]);
    expect(await s.sessionRow(carol)).toMatchObject({ closeRequestedAt: null, closedAt: null });
  });

  it('keeps retrying and charging overruns when the quota level cannot be read', async () => {
    const s = await setup();
    await s.publish('bob', ['audio']);
    s.sfu.closesFail = true;
    await s.media.closeParticipant(await s.participantOf('bob'), { tail: false });
    s.clock.now += SFU_CLOSE_GRACE_MS;
    const closes = s.sfu.count('closeTracks');
    vi.spyOn(s.budget, 'snapshot').mockRejectedValueOnce(new Error('db down'));

    await s.media.runMaintenance([]);

    expect(s.sfu.count('closeTracks')).toBeGreaterThan(closes);
    expect(await commitmentsOf(s, 'bob')).toEqual([overrun(s)]);
  });

  it('still runs the hard stop at the end of the sweep when the first level read fails', async () => {
    const s = await setup();
    const { bob, carol } = await withPublishers(s);
    await s.meterAt(910 * GB);
    vi.spyOn(s.budget, 'snapshot').mockRejectedValueOnce(new Error('db down'));

    await s.media.runMaintenance([]);

    expect(s.sfu.forceClosed(bob)).toEqual(['0', '1']);
    expect(s.sfu.forceClosed(carol)).toEqual(['0', '1']);
  });

  it('runs the hard stop before retries that are stuck on the sfu', async () => {
    const s = await setup();
    const { bob } = await withPublishers(s);
    s.sfu.failAfterApplying('addRemoteTracks');
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    await s.meterAt(910 * GB);
    const release = s.sfu.hold('getSession');

    const running = sweep(s);
    await vi.waitFor(() => expect(s.sfu.forceClosed(bob)).toEqual(['0', '1']));

    release();
    expect((await running).endCalls).toEqual([{ callId: CALL, reason: 'quota-exhausted' }]);
  });

  it('expires participants whose lease ran out and renews nobody while the quota level cannot be read', async () => {
    const s = await setup();
    const carol = await s.publish('carol', ['audio']);
    s.clock.now += 240_000;
    await s.lease('carol', coverageFor(3, 'normal'), s.clock.now - 1);
    vi.spyOn(s.budget, 'snapshot').mockRejectedValue(new Error('meter down'));

    const result = await sweep(s);

    expect(result.expired).toEqual(['p-carol']);
    expect(s.sfu.forceClosed(carol)).toEqual(['0']);
    expect(await commitmentsOf(s)).toEqual([]);
  });

  it('still renews the others and expires participants when one renewal throws', async () => {
    const s = await setup();
    const carol = await s.publish('carol', ['audio']);
    s.clock.now += 240_000;
    await s.lease('carol', coverageFor(3, 'normal'), s.clock.now - 1);
    vi.spyOn(s.leases, 'grant').mockRejectedValueOnce(new Error('meter down'));

    const result = await sweep(s);

    expect(result.expired).toEqual(['p-carol']);
    expect(s.sfu.forceClosed(carol)).toEqual(['0']);
    expect(await commitmentsOf(s, 'alice')).toEqual([]);
    expect(await commitmentsOf(s, 'bob')).toHaveLength(1);
  });

  it('reports an expired participant to the service when its recheck cannot be read', async () => {
    const s = await setup();
    await s.lease('carol', coverageFor(3, 'normal'), s.clock.now - 1);
    vi.spyOn(s.repository, 'findParticipant').mockRejectedValueOnce(new Error('db hiccup'));

    expect((await sweep(s)).expired).toEqual(['p-carol']);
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
    expect(media(h).closedParticipants.filter((closed) => closed.userId === carol.id)).toEqual([]);
  });

  it('marks the sessions of an expired participant for close even when the maintenance close failed early', async () => {
    const { h, alice, bob, carol, callId } = await sfuCall();
    const session = await sessionFor(h, callId, carol.id);
    clock.now += 200_000;
    await beat(h, alice, callId);
    await beat(h, bob, callId);
    clock.now += 40_000;
    await h.groupCallService.runMaintenance();
    clock.now += 60_000;
    vi.spyOn(h.groupCallRepository, 'unclosedSessionsOf').mockRejectedValueOnce(new Error('db hiccup'));

    await h.groupCallService.runMaintenance();

    expect((await liveRows(h, callId)).map((row) => row.userId)).not.toContain(carol.id);
    expect(await h.groupCallRepository.findSession(session)).toMatchObject({ closeRequestedAt: clock.now, closedAt: null });
    expect((await h.groupCallRepository.openTracks(session)).map((track) => track.closeRequestedAt)).toEqual([clock.now]);
    expect(await h.groupCallRepository.hasOverdueCloses(clock.now)).toBe(true);
    clock.now += SFU_RETRY_BACKOFF_MAX_MS;
    await h.groupCallService.runMaintenance();
    expect(h.groupSfu.forceClosed(session)).toEqual(['0']);
    expect((await h.groupCallRepository.findSession(session))?.closedAt).toBe(clock.now);
  });

  it('keeps a reported participant whose lease is in force again or whose call is back on direct', async () => {
    const { h, alice, bob, carol, callId } = await sfuCall();
    const rows = await liveRows(h, callId);
    const reported = vi.spyOn(media(h), 'runMaintenance').mockResolvedValue({ expired: rows.map((row) => row.id), endCalls: [] });
    await h.groupCallService.runMaintenance();
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id, bob.id, carol.id]);

    const aliceRow = rows.find((row) => row.userId === alice.id)!;
    await h.groupCallRepository.setLease(aliceRow.id, null);
    await h.groupCallRepository.setTopology(callId, 'direct');
    reported.mockResolvedValue({ expired: [aliceRow.id], endCalls: [] });
    await h.groupCallService.runMaintenance();
    expect((await liveRows(h, callId)).map((row) => row.userId)).toContain(alice.id);
  });

  it('expires invites even when media maintenance fails', async () => {
    const { h, carol, callId } = await directCall();
    vi.spyOn(media(h), 'runMaintenance').mockRejectedValue(new Error('db down'));
    const ended = waitForEvent(carol.client, 'group-call:ring-ended');
    clock.now += RING_TIMEOUT_MS + 1;

    await h.groupCallService.runMaintenance();

    expect(await ended).toEqual({ callId });
  });

  it('marks the sessions of a participant lost by connection for close even when the media close failed early', async () => {
    const { h, alice, bob, carol, callId } = await sfuCall();
    const session = await sessionFor(h, callId, carol.id);
    carol.client.disconnect();
    await settle();
    clock.now += GROUP_HEARTBEAT_LIVENESS_MS;
    await beat(h, alice, callId);
    await beat(h, bob, callId);
    vi.spyOn(h.groupCallRepository, 'unclosedSessionsOf').mockRejectedValueOnce(new Error('db hiccup'));

    await h.groupCallService.runMaintenance();

    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id, bob.id]);
    expect(await h.groupCallRepository.findSession(session)).toMatchObject({ closeRequestedAt: clock.now, closedAt: clock.now });
    expect(h.groupSfu.forceClosed(session)).toEqual(['0']);
    expect(await h.groupCallRepository.openTracks(session)).toEqual([]);
  });

  it('marks the sessions of the previous device for close even when the transfer close failed early', async () => {
    const { h, carol, callId } = await sfuCall();
    const session = await sessionFor(h, callId, carol.id);
    vi.spyOn(h.groupCallRepository, 'unclosedSessionsOf').mockRejectedValueOnce(new Error('db hiccup'));

    await join(carol, callId, carol.client, newDevice());

    expect(await h.groupCallRepository.findSession(session)).toMatchObject({ closeRequestedAt: clock.now, closedAt: null });
    expect((await h.groupCallRepository.openTracks(session)).map((track) => track.closeRequestedAt)).toEqual([clock.now]);
    await h.groupCallService.runMaintenance();
    expect(h.groupSfu.forceClosed(session)).toEqual(['0']);
    expect((await h.groupCallRepository.findSession(session))?.closedAt).toBe(clock.now);
  });

  it('requests the close of the sfu media with the leases cleared when the return to direct cannot close it', async () => {
    const { h, alice, bob, callId } = await migrating();
    const sessions = [await sessionFor(h, callId, alice.id), await sessionFor(h, callId, bob.id)];
    vi.spyOn(h.groupCallRepository, 'participantIdsOf').mockRejectedValueOnce(new Error('db hiccup'));
    await ready(h, alice, callId, 'direct');
    const direct = stateWith(alice.client, (state) => state.topology === 'direct');

    bob.client.emit('group-call:topology-ready', { callId, topology: 'direct' });
    await direct;

    expect((await liveRows(h, callId)).map((row) => row.leaseExpiresAt)).toEqual([null, null]);
    for (const session of sessions) {
      expect(await h.groupCallRepository.findSession(session)).toMatchObject({ closeRequestedAt: clock.now, closedAt: null });
    }
    await h.groupCallService.runMaintenance();
    for (const session of sessions) {
      expect(h.groupSfu.forceClosed(session)).toEqual(['0']);
      expect((await h.groupCallRepository.findSession(session))?.closedAt).toBe(clock.now);
    }
  });

  it('ends the call at once and closes its sfu session when the second to last person leaves during the switch to direct', async () => {
    const { h, alice, bob, callId } = await migrating();
    const session = await sessionFor(h, callId, alice.id);
    await leave(bob, callId);

    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'alone' });
    expect(await liveRows(h, callId)).toEqual([]);
    expect(h.groupSfu.forceClosed(session)).toEqual(['0']);
  });

  it('still runs the hard stop when the live calls cannot be listed for media maintenance', async () => {
    const { h, carol, callId } = await sfuCall();
    const session = await sessionFor(h, callId, carol.id);
    await meterAt(h, 910 * GB);
    const findLive = h.groupCallRepository.findLive.bind(h.groupCallRepository);
    vi.spyOn(h.groupCallRepository, 'findLive').mockImplementationOnce(findLive).mockRejectedValueOnce(new Error('db hiccup'));

    await h.groupCallService.runMaintenance();

    expect(h.groupSfu.forceClosed(session)).toEqual(['0']);
  });

  it('maintains the media of every other call when the participants of one call cannot be read', async () => {
    const { h, callId, dave } = await sfuCall();
    const erin = await member(h, 'Erinn');
    const frank = await member(h, 'Frank');
    const otherId = await start(dave, await groupOf(h, dave, [erin, frank]));
    await join(erin, otherId);
    await join(frank, otherId);
    const activeParticipants = h.groupCallRepository.activeParticipants.bind(h.groupCallRepository);
    vi.spyOn(h.groupCallRepository, 'activeParticipants').mockImplementation((id) => (id === callId ? Promise.reject(new Error('db hiccup')) : activeParticipants(id)));
    clock.now += 200_000;
    for (const user of [dave, erin, frank]) {
      await beat(h, user, otherId);
    }
    clock.now += 40_000;

    await h.groupCallService.runMaintenance();

    expect(media(h).grants.filter((grant) => grant.purpose === 'renew').map((grant) => [grant.userId, grant.granted])).toEqual([
      [dave.id, true],
      [erin.id, true],
      [frank.id, true],
    ]);
  });

  it('skips a maintenance tick while the previous one is still running', async () => {
    const { h } = await sfuCall();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.spyOn(media(h), 'runMaintenance').mockImplementation(async () => {
      await gate;
      return { expired: [], endCalls: [] };
    });
    const first = h.groupCallService.runMaintenance();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await h.groupCallService.runMaintenance();
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  it('stops renewing on a meter older than 30 min and removes participants until the call ends because one is left', async () => {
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

    expect(h.groupSfu.forceClosed(session)).toEqual(['0']);
    expect(await liveRows(h, callId)).toEqual([]);
    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'alone' });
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
