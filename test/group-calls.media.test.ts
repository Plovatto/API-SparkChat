import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { groupCallSfuSessions, groupCallTracks, realtimeCommitments } from '@/database/schema.js';
import { CallBudget } from '@/modules/calls/index.js';
import { GroupCallMedia } from '@/modules/group-calls/group-call.media.js';
import { GroupCallRepository, leaseOf } from '@/modules/group-calls/group-call.repository.js';
import type { GroupParticipantRecord, SfuActor } from '@/modules/group-calls/group-call.types.js';
import { coverageFor, nextLeaseWindow, SFU_CLOSE_GRACE_MS, SFU_LEASE_MS, SfuLeases, type LeaseCoverage } from '@/modules/group-calls/sfu-lease.js';
import { RealtimeCommitmentRepository, RealtimeQuota } from '@/modules/realtime-quota/index.js';
import { createTestDb } from './support/create-test-db.js';
import { FakeSfu, SFU_ANSWER, SFU_OFFER } from './support/fake-sfu.js';
import { offerOf, publishOf, SSRC_AUDIO_LEVEL } from './support/sdp-fixture.js';

const START = Date.UTC(2026, 10, 30, 12, 0, 0);
const GB = 1e9;
const CALL = 'AAAAAAAAAAAAAAAAAAAAAA';
const OTHER_CALL = 'BBBBBBBBBBBBBBBBBBBBBB';
const ANSWER = { type: 'answer' as const, sdp: 'v=0\r\nclient answer' };

async function setup(options: { topology?: 'direct' | 'sfu' | 'to-direct' } = {}) {
  const db = await createTestDb();
  const repository = new GroupCallRepository(db);
  const clock = { now: START };
  const meter = { bytes: 0 };
  const quota = new RealtimeQuota(new RealtimeCommitmentRepository(db), {
    now: () => clock.now,
    meter: { measuredBytes: () => Promise.resolve(meter.bytes) },
  });
  const budget = new CallBudget(quota, () => clock.now);
  const leases = new SfuLeases(quota, budget, repository, () => clock.now);
  const log: string[] = [];
  const sfu = new FakeSfu(log);
  const media = new GroupCallMedia(repository, sfu, leases, budget, { now: () => clock.now });
  const nowIso = () => new Date(clock.now).toISOString();

  const participant = (userId: string) => ({ id: `p-${userId}`, userId, deviceToken: `device-${userId}-0123456789`, authSessionId: `auth-${userId}`, joinedAt: nowIso() });
  await repository.createRoomCall({ id: CALL, origin: 'room', roomId: 'room-1', sourceCallId: null, kind: 'video', createdBy: 'alice', createdAt: nowIso() }, participant('alice'));
  await repository.join(CALL, participant('bob'));
  await repository.join(CALL, participant('carol'));
  await repository.setTopology(CALL, options.topology ?? 'sfu');
  await repository.createRoomCall({ id: OTHER_CALL, origin: 'room', roomId: 'room-2', sourceCallId: null, kind: 'video', createdBy: 'stranger', createdAt: nowIso() }, participant('stranger'));
  await repository.join(OTHER_CALL, participant('mallory'));
  await repository.join(OTHER_CALL, participant('trent'));
  await repository.setTopology(OTHER_CALL, 'sfu');

  async function lease(userId: string, coverage: LeaseCoverage = coverageFor(3, 'normal'), expiresAtMs = clock.now + SFU_LEASE_MS) {
    await repository.setLease(`p-${userId}`, { window: { coverage, coveredUntil: Math.max(expiresAtMs, clock.now) + SFU_CLOSE_GRACE_MS }, expiresAtMs });
  }
  for (const userId of ['alice', 'bob', 'carol', 'stranger', 'mallory', 'trent']) {
    await lease(userId);
  }

  const actor = (userId: string, overrides: Partial<SfuActor> = {}): SfuActor => ({
    userId,
    authSessionId: `auth-${userId}`,
    callId: ['stranger', 'mallory', 'trent'].includes(userId) ? OTHER_CALL : CALL,
    device: `device-${userId}-0123456789`,
    ...overrides,
  });

  async function meterAt(bytes: number): Promise<void> {
    meter.bytes = bytes;
    clock.now += 61_000;
    budget.invalidate();
    await budget.snapshot();
  }

  async function publish(userId: string, kinds: Parameters<typeof publishOf>[0] = ['audio', 'camera']) {
    const { sessionId } = await media.openSession(actor(userId));
    await media.publish(actor(userId), publishOf(kinds));
    return sessionId;
  }

  async function participantOf(userId: string): Promise<GroupParticipantRecord> {
    const [row] = (await repository.activeParticipants(CALL)).filter((candidate) => candidate.userId === userId);
    if (!row) {
      throw new Error(`no participant ${userId}`);
    }
    return row;
  }

  const tracksOf = (sessionId: string) => db.select().from(groupCallTracks).where(eq(groupCallTracks.sessionId, sessionId));
  const sessionRow = async (sessionId: string) => (await db.select().from(groupCallSfuSessions).where(eq(groupCallSfuSessions.id, sessionId)))[0];
  const commitments = () => db.select().from(realtimeCommitments);

  return { db, repository, clock, budget, leases, quota, sfu, log, media, actor, lease, meterAt, publish, participantOf, tracksOf, sessionRow, commitments };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function withPublishers(s: Setup) {
  const bob = await s.publish('bob');
  const carol = await s.publish('carol');
  const alice = (await s.media.openSession(s.actor('alice'))).sessionId;
  return { alice, bob, carol };
}

describe('group call media authorisation', () => {
  it('refuses another device, another auth session or another call', async () => {
    const s = await setup();
    await expect(s.media.openSession(s.actor('alice', { device: 'device-other-0123456789' }))).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
    await expect(s.media.openSession(s.actor('alice', { authSessionId: 'auth-other' }))).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
    await expect(s.media.openSession(s.actor('alice', { callId: OTHER_CALL }))).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
    await expect(s.media.openSession(s.actor('nobody'))).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
    expect(s.sfu.count('newSession')).toBe(0);
  });

  it('refuses a departed participant on every route', async () => {
    const s = await setup();
    const session = await s.publish('alice', ['audio']);
    await s.repository.leave('p-alice', 'removed', new Date(s.clock.now).toISOString());
    const actor = s.actor('alice');
    await expect(s.media.openSession(actor)).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
    await expect(s.media.publish(actor, publishOf(['camera']))).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
    await expect(s.media.pull(actor, { tracks: [{ userId: 'bob', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
    await expect(s.media.renegotiate(actor, { sessionDescription: ANSWER })).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
    await expect(s.media.close(actor, { mids: ['0'] })).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
    await expect(s.media.setLayers(actor, { tracks: [{ mid: '100', layer: 'low' }] })).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
    expect(s.sfu.closes.filter((close) => close.sessionId === session)).toEqual([]);
  });

  it('refuses a call that is not on the sfu', async () => {
    const s = await setup({ topology: 'direct' });
    await expect(s.media.openSession(s.actor('alice'))).rejects.toMatchObject({ code: 'groupCall.invalidState' });
    const migrating = await setup({ topology: 'to-direct' });
    await expect(migrating.media.openSession(migrating.actor('alice'))).resolves.toMatchObject({ sessionId: 'sfu-session-1' });
  });

  it('needs an unexpired lease to open, publish, pull or change layers, but not to close', async () => {
    const s = await setup();
    const session = await s.publish('alice', ['audio']);
    s.clock.now += SFU_LEASE_MS;
    const actor = s.actor('alice');
    await expect(s.media.openSession(actor)).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
    await expect(s.media.publish(actor, publishOf(['camera']))).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
    await expect(s.media.pull(actor, { tracks: [{ userId: 'bob', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
    await expect(s.media.setLayers(actor, { tracks: [{ mid: '100', layer: 'low' }] })).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
    await expect(s.media.close(actor, { mids: ['0'] })).resolves.toEqual({ requiresImmediateRenegotiation: false });
    expect(s.sfu.forceClosed(session)).toEqual(['0']);
  });

  it('refuses a participant whose lease was cleared', async () => {
    const s = await setup();
    await s.repository.setLease('p-alice', null);
    await expect(s.media.openSession(s.actor('alice'))).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
  });
});

describe('group call media sessions', () => {
  it('persists the session id before returning it and reuses it', async () => {
    const s = await setup();
    const insert = s.repository.insertSession.bind(s.repository);
    vi.spyOn(s.repository, 'insertSession').mockImplementation(async (row) => {
      s.log.push('db:insertSession');
      await insert(row);
    });
    const { sessionId } = await s.media.openSession(s.actor('alice'));
    expect(s.log).toEqual(['sfu:newSession', 'db:insertSession']);
    expect((await s.media.openSession(s.actor('alice'))).sessionId).toBe(sessionId);
    expect(s.sfu.count('newSession')).toBe(1);
    expect(await s.sessionRow(sessionId)).toMatchObject({ callId: CALL, participantId: 'p-alice', userId: 'alice', createdAt: s.clock.now, closedAt: null });
  });

  it('opens one session even for concurrent requests', async () => {
    const s = await setup();
    const results = await Promise.all([s.media.openSession(s.actor('alice')), s.media.openSession(s.actor('alice'))]);
    expect(new Set(results.map((result) => result.sessionId)).size).toBe(1);
    expect(s.sfu.count('newSession')).toBe(1);
  });

  it('returns no session id when it could not be stored', async () => {
    const s = await setup();
    vi.spyOn(s.repository, 'insertSession').mockRejectedValueOnce(new Error('db down'));
    await expect(s.media.openSession(s.actor('alice'))).rejects.toThrow('db down');
    expect(await s.repository.openSessionFor('p-alice')).toBeNull();
  });

  it('maps a provider failure to sfuFailed', async () => {
    const s = await setup();
    s.sfu.failNext('newSession');
    await expect(s.media.openSession(s.actor('alice'))).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
  });
});

describe('group call media publishing', () => {
  it('publishes with server track names and stores only the tracks that succeeded', async () => {
    const s = await setup();
    const { sessionId } = await s.media.openSession(s.actor('alice'));
    const input = publishOf(['audio', 'camera']);
    const failCamera = vi.spyOn(s.sfu, 'addLocalTracks').mockImplementationOnce((_session, _offer, tracks) =>
      Promise.resolve({
        sessionDescription: SFU_ANSWER,
        requiresImmediateRenegotiation: false,
        tracks: [{ mid: tracks[0]!.mid, trackName: tracks[0]!.trackName }, { mid: '', trackName: tracks[1]!.trackName, errorCode: 'bad' }],
      }),
    );
    const result = await s.media.publish(s.actor('alice'), input);
    const sent = failCamera.mock.calls[0]![2];
    expect(sent.map((track) => track.mid)).toEqual(['0', '1']);
    expect(sent[0]!.trackName).toMatch(/^audio-[A-Za-z0-9_-]{12}$/);
    expect(sent[1]!.trackName).toMatch(/^camera-[A-Za-z0-9_-]{12}$/);
    expect(result).toEqual({
      sessionDescription: SFU_ANSWER,
      requiresImmediateRenegotiation: false,
      tracks: [
        { mid: '0', kind: 'audio', ok: true },
        { mid: '1', kind: 'camera', ok: false },
      ],
    });
    expect(await s.tracksOf(sessionId)).toEqual([
      expect.objectContaining({ direction: 'publish', kind: 'audio', mid: '0', trackName: sent[0]!.trackName, callId: CALL, closedAt: null }),
    ]);
  });

  it('validates the offer before calling the sfu', async () => {
    const s = await setup();
    await s.media.openSession(s.actor('alice'));
    const input = { sessionDescription: offerOf([{ mid: '0', kind: 'camera', codecs: ['H264/90000'] }]), tracks: [{ mid: '0', kind: 'camera' as const }] };
    await expect(s.media.publish(s.actor('alice'), input)).rejects.toMatchObject({ code: 'groupCall.invalidSdp' });
    expect(s.sfu.count('addLocalTracks')).toBe(0);
  });

  it('needs an open session', async () => {
    const s = await setup();
    await expect(s.media.publish(s.actor('alice'), publishOf(['audio']))).rejects.toMatchObject({ code: 'groupCall.invalidState' });
  });

  it('keeps at most one audio, one camera and one screen per participant', async () => {
    const s = await setup();
    await s.publish('alice', ['audio']);
    await expect(s.media.publish(s.actor('alice'), { sessionDescription: offerOf([{ mid: '5', kind: 'audio' }]), tracks: [{ mid: '5', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.invalidState' });
    await expect(s.media.publish(s.actor('alice'), publishOf(['camera', 'camera']))).rejects.toMatchObject({ code: 'groupCall.invalidState' });
    await expect(s.media.publish(s.actor('alice'), { sessionDescription: offerOf([{ mid: '0', kind: 'camera' }]), tracks: [{ mid: '0', kind: 'camera' }] })).rejects.toMatchObject({ code: 'groupCall.invalidState' });
    expect(s.sfu.count('addLocalTracks')).toBe(1);
  });

  it('allows one screen share in the call', async () => {
    const s = await setup();
    await s.publish('alice', ['screen']);
    await s.media.openSession(s.actor('bob'));
    await expect(s.media.publish(s.actor('bob'), publishOf(['screen']))).rejects.toMatchObject({ code: 'groupCall.screenBusy' });
    await s.publish('stranger', ['screen']);
  });

  it('gives the screen to only one of two concurrent publishers', async () => {
    const s = await setup();
    await s.media.openSession(s.actor('alice'));
    await s.media.openSession(s.actor('bob'));
    const results = await Promise.allSettled([s.media.publish(s.actor('alice'), publishOf(['screen'])), s.media.publish(s.actor('bob'), publishOf(['screen']))]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('frees the screen once the previous share is closed', async () => {
    const s = await setup();
    await s.publish('alice', ['screen']);
    await s.media.close(s.actor('alice'), { mids: ['0'] });
    await s.media.openSession(s.actor('bob'));
    await expect(s.media.publish(s.actor('bob'), publishOf(['screen']))).resolves.toMatchObject({ tracks: [{ mid: '0', kind: 'screen', ok: true }] });
  });

  it('refuses video publishing only once the quota is exhausted', async () => {
    const s = await setup();
    await s.media.openSession(s.actor('alice'));
    await s.lease('alice');
    await s.meterAt(860 * GB);
    await s.lease('alice');
    await expect(s.media.publish(s.actor('alice'), publishOf(['audio', 'camera']))).resolves.toMatchObject({ tracks: [{ ok: true }, { ok: true }] });
    await s.meterAt(910 * GB);
    await s.lease('alice');
    await expect(s.media.publish(s.actor('alice'), { sessionDescription: offerOf([{ mid: '2', kind: 'screen' }]), tracks: [{ mid: '2', kind: 'screen' }] })).rejects.toMatchObject({ code: 'groupCall.notAllowed' });
  });

  it('force closes published tracks whose rows could not be stored', async () => {
    const s = await setup();
    const { sessionId } = await s.media.openSession(s.actor('alice'));
    vi.spyOn(s.repository, 'insertTracks').mockRejectedValueOnce(new Error('db down'));
    await expect(s.media.publish(s.actor('alice'), publishOf(['audio']))).rejects.toThrow('db down');
    expect(s.sfu.forceClosed(sessionId)).toEqual(['0']);
  });
});

describe('group call media pulls', () => {
  it('pulls only tracks published in the same call and never forwards client ids', async () => {
    const s = await setup();
    const { bob } = await withPublishers(s);
    await s.publish('stranger');
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'stranger', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.notFound' });
    expect(s.sfu.remoteRequests).toEqual([]);
    const result = await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] });
    const [bobAudio] = (await s.tracksOf(bob)).filter((track) => track.kind === 'audio');
    expect(s.sfu.lastRemoteTracks()).toEqual([{ sessionId: bob, trackName: bobAudio!.trackName }]);
    expect(result).toEqual({ sessionDescription: SFU_OFFER, requiresImmediateRenegotiation: true, tracks: [{ userId: 'bob', kind: 'audio', mid: '100' }] });
  });

  it('stores a pull row with its source, rid and mid before answering', async () => {
    const s = await setup();
    const { alice, bob } = await withPublishers(s);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera' }, { userId: 'bob', kind: 'audio' }] });
    const sources = await s.tracksOf(bob);
    const rows = await s.tracksOf(alice);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ direction: 'pull', kind: 'camera', mid: '100', rid: 'h', sourceTrackId: sources.find((track) => track.kind === 'camera')!.id }),
        expect.objectContaining({ direction: 'pull', kind: 'audio', mid: '101', rid: null, sourceTrackId: sources.find((track) => track.kind === 'audio')!.id }),
      ]),
    );
    expect(s.sfu.lastRemoteTracks()[0]).toMatchObject({ preferredRid: 'h' });
    expect(s.sfu.lastRemoteTracks()[1]).not.toHaveProperty('preferredRid');
  });

  it('refuses tracks not published, own tracks and duplicate pulls', async () => {
    const s = await setup();
    await withPublishers(s);
    await s.publish('alice', ['audio']);
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'screen' }] })).rejects.toMatchObject({ code: 'groupCall.notFound' });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'alice', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.notAllowed' });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }, { userId: 'bob', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.invalidState' });
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.invalidState' });
    expect(s.sfu.remoteRequests).toHaveLength(1);
  });

  it('refuses tracks of a participant who left although their close is still pending', async () => {
    const s = await setup();
    await withPublishers(s);
    s.sfu.failNext('closeTracks');
    const bob = await s.participantOf('bob');
    await s.repository.leave(bob.id, 'left', new Date(s.clock.now).toISOString());
    await s.media.closeParticipant(bob, { tail: false });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.notFound' });
  });

  it('refuses a pull beyond lease coverage and without a lease', async () => {
    const s = await setup();
    await withPublishers(s);
    await s.publish('alice', ['audio']);
    await s.lease('alice', { audio: 1, video: 1 });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }, { userId: 'carol', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }, { userId: 'bob', kind: 'camera' }] });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'camera' }] })).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
    await s.lease('alice', { audio: 0, video: 0 });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
    expect(s.sfu.remoteRequests).toHaveLength(1);
  });

  it('counts a screen share against video coverage and frees coverage of sources that closed', async () => {
    const s = await setup();
    await withPublishers(s);
    await s.media.publish(s.actor('carol'), { sessionDescription: offerOf([{ mid: '2', kind: 'screen' }]), tracks: [{ mid: '2', kind: 'screen' }] });
    await s.lease('alice', { audio: 2, video: 2 });
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera' }, { userId: 'carol', kind: 'screen' }] });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'camera' }] })).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
    await s.media.close(s.actor('carol'), { mids: ['2'] });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'camera' }] })).resolves.toMatchObject({ tracks: [{ mid: '102' }] });
  });

  it('keeps counting pulls whose source close is not confirmed', async () => {
    const s = await setup();
    await withPublishers(s);
    await s.lease('alice', { audio: 1, video: 3 });
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] });
    s.sfu.failingCloseMids.add('0');
    await s.media.close(s.actor('bob'), { mids: ['0'] });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
  });

  it('allows at most 16 tracks per request', async () => {
    const s = await setup();
    await withPublishers(s);
    const tracks = Array.from({ length: 17 }, () => ({ userId: 'bob', kind: 'audio' as const }));
    await expect(s.media.pull(s.actor('alice'), { tracks })).rejects.toMatchObject({ code: 'validation.invalidPayload' });
    await expect(s.media.pull(s.actor('alice'), { tracks: [] })).rejects.toMatchObject({ code: 'validation.invalidPayload' });
  });

  it('forces the low layer from 60% and refuses video only once exhausted', async () => {
    const s = await setup();
    await withPublishers(s);
    await s.meterAt(610 * GB);
    await s.lease('alice');
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera', layer: 'high' }] });
    expect(s.sfu.lastRemoteTracks()[0]?.preferredRid).toBe('l');
    await s.meterAt(860 * GB);
    await s.lease('alice');
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'camera' }] });
    expect(s.sfu.lastRemoteTracks()[0]?.preferredRid).toBe('l');
    await s.meterAt(910 * GB);
    await s.lease('alice');
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'audio' }, { userId: 'bob', kind: 'screen' }] })).rejects.toMatchObject({ code: 'groupCall.notAllowed' });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'audio' }] })).resolves.toMatchObject({ tracks: [{ userId: 'carol' }] });
  });

  it('honours the requested layer at normal usage', async () => {
    const s = await setup();
    await withPublishers(s);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera', layer: 'low' }] });
    expect(s.sfu.lastRemoteTracks()[0]?.preferredRid).toBe('l');
  });

  it('force closes pulls whose rows could not be stored', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    vi.spyOn(s.repository, 'insertTracks').mockRejectedValueOnce(new Error('db down'));
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] })).rejects.toThrow('db down');
    expect(s.sfu.forceClosed(alice)).toEqual(['100']);
    expect(await s.tracksOf(alice)).toEqual([]);
  });

  it('keeps successful pulls next to a failed one without a mid', async () => {
    const s = await setup();
    const { alice, carol } = await withPublishers(s);
    const [carolAudio] = (await s.tracksOf(carol)).filter((track) => track.kind === 'audio');
    s.sfu.failingTrackNames.add(carolAudio!.trackName);
    const result = await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'audio' }, { userId: 'bob', kind: 'audio' }] });
    expect(result.tracks).toEqual([
      { userId: 'carol', kind: 'audio', mid: null },
      { userId: 'bob', kind: 'audio', mid: '101' },
    ]);
    expect((await s.tracksOf(alice)).map((track) => track.mid)).toEqual(['101']);
  });

  it('force closes a successful result it cannot match to a request', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    vi.spyOn(s.sfu, 'addRemoteTracks').mockResolvedValueOnce({ requiresImmediateRenegotiation: true, tracks: [{ mid: '100', trackName: 'unknown' }] });
    const result = await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] });
    expect(result.tracks).toEqual([{ userId: 'bob', kind: 'audio', mid: null }]);
    expect(s.sfu.forceClosed(alice)).toEqual(['100']);
    expect(await s.tracksOf(alice)).toEqual([]);
  });
});

describe('group call media renegotiation, close and layers', () => {
  it('forwards a valid answer for the own session only', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    await expect(s.media.renegotiate(s.actor('alice'), { sessionDescription: { type: 'offer', sdp: 'v=0' } })).rejects.toMatchObject({ code: 'groupCall.invalidSdp' });
    await s.media.renegotiate(s.actor('alice'), { sessionDescription: ANSWER });
    expect(s.sfu.renegotiations).toEqual([{ sessionId: alice, answer: ANSWER }]);
  });

  it('closes only the own open tracks and marks each result', async () => {
    const s = await setup();
    const { bob } = await withPublishers(s);
    await expect(s.media.close(s.actor('alice'), { mids: ['0'] })).rejects.toMatchObject({ code: 'groupCall.notFound' });
    s.sfu.failingCloseMids.add('1');
    const offer = offerOf([{ mid: '0', kind: 'audio', direction: 'inactive' }]);
    await expect(s.media.close(s.actor('bob'), { mids: ['0', '1'], sessionDescription: offer })).resolves.toEqual({ sessionDescription: SFU_ANSWER, requiresImmediateRenegotiation: false });
    expect(s.sfu.closes.at(-1)).toEqual({ sessionId: bob, mids: ['0', '1'], offer });
    const rows = await s.tracksOf(bob);
    expect(rows.find((track) => track.mid === '0')).toMatchObject({ closedAt: s.clock.now, closeRequestedAt: s.clock.now });
    expect(rows.find((track) => track.mid === '1')).toMatchObject({ closedAt: null, closeRequestedAt: s.clock.now });
  });

  it('validates the close offer and the mids', async () => {
    const s = await setup();
    await withPublishers(s);
    await expect(s.media.close(s.actor('bob'), { mids: ['0'], sessionDescription: ANSWER })).rejects.toMatchObject({ code: 'groupCall.invalidSdp' });
    await expect(s.media.close(s.actor('bob'), { mids: [] })).rejects.toMatchObject({ code: 'validation.invalidPayload' });
    await expect(s.media.close(s.actor('bob'), { mids: ['0', '0'] })).rejects.toMatchObject({ code: 'validation.invalidPayload' });
    expect(s.sfu.closes).toEqual([]);
  });

  it('leaves the close requested when the sfu fails', async () => {
    const s = await setup();
    const { bob } = await withPublishers(s);
    s.sfu.failNext('closeTracks');
    await expect(s.media.close(s.actor('bob'), { mids: ['0'] })).rejects.toMatchObject({ code: 'groupCall.sfuFailed' });
    expect((await s.tracksOf(bob)).find((track) => track.mid === '0')).toMatchObject({ closedAt: null, closeRequestedAt: s.clock.now });
    expect(await s.repository.hasOverdueCloses(s.clock.now)).toBe(true);
  });

  it('changes layers of own camera pulls with the publisher session and track name', async () => {
    const s = await setup();
    const { alice, bob } = await withPublishers(s);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera' }, { userId: 'bob', kind: 'audio' }] });
    const camera = (await s.tracksOf(bob)).find((track) => track.kind === 'camera')!;
    await s.media.setLayers(s.actor('alice'), { tracks: [{ mid: '100', layer: 'low' }] });
    expect(s.sfu.ridUpdates).toEqual([{ sessionId: alice, tracks: [{ mid: '100', sessionId: bob, trackName: camera.trackName, preferredRid: 'l' }] }]);
    expect((await s.tracksOf(alice)).find((track) => track.mid === '100')?.rid).toBe('l');
    await expect(s.media.setLayers(s.actor('alice'), { tracks: [{ mid: '101', layer: 'low' }] })).rejects.toMatchObject({ code: 'groupCall.notFound' });
    await expect(s.media.setLayers(s.actor('bob'), { tracks: [{ mid: '100', layer: 'low' }] })).rejects.toMatchObject({ code: 'groupCall.notFound' });
  });

  it('clamps the layer to low from 60%', async () => {
    const s = await setup();
    await withPublishers(s);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera', layer: 'low' }] });
    await s.meterAt(610 * GB);
    await s.lease('alice');
    await s.media.setLayers(s.actor('alice'), { tracks: [{ mid: '100', layer: 'high' }] });
    expect(s.sfu.ridUpdates.at(-1)?.tracks[0]?.preferredRid).toBe('l');
  });
});

describe('group call media close and leases', () => {
  it('force closes pulls before publishes, then the session, and records a tail', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    await s.media.publish(s.actor('alice'), publishOf(['audio']));
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }, { userId: 'carol', kind: 'camera' }] });
    const before = (await s.commitments()).length;
    await s.media.closeParticipant(await s.participantOf('alice'), { tail: true });
    expect(s.sfu.forceClosed(alice)).toEqual(['100', '101', '0']);
    expect((await s.tracksOf(alice)).every((track) => track.closedAt === s.clock.now)).toBe(true);
    expect((await s.sessionRow(alice))?.closedAt).toBe(s.clock.now);
    expect((await s.commitments()).length).toBe(before + 1);
    expect((await s.media.openSession(s.actor('alice'))).sessionId).not.toBe(alice);
  });

  it('records no tail when nothing was open', async () => {
    const s = await setup();
    const before = (await s.commitments()).length;
    await s.media.closeParticipant(await s.participantOf('alice'), { tail: true });
    expect((await s.commitments()).length).toBe(before);
  });

  it('keeps the session open for retry when a close fails', async () => {
    const s = await setup();
    const { bob } = await withPublishers(s);
    s.sfu.failingCloseMids.add('1');
    await s.media.closeParticipant(await s.participantOf('bob'), { tail: false });
    expect((await s.tracksOf(bob)).map((track) => [track.mid, track.closedAt])).toEqual([
      ['0', s.clock.now],
      ['1', null],
    ]);
    expect(await s.sessionRow(bob)).toMatchObject({ closedAt: null, closeRequestedAt: s.clock.now });
    s.sfu.failNext('closeTracks');
    await s.media.closeParticipant(await s.participantOf('carol'), { tail: false });
    expect(await s.repository.hasOverdueCloses(s.clock.now)).toBe(true);
  });

  it('closes every session of a call after an operation already running', async () => {
    const s = await setup();
    const { alice, bob, carol } = await withPublishers(s);
    const release = s.sfu.hold('addRemoteTracks');
    const pulling = s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] });
    await vi.waitFor(() => expect(s.sfu.count('addRemoteTracks')).toBe(1));
    await s.repository.end(CALL, 'completed', new Date(s.clock.now).toISOString(), s.clock.now);
    const closing = s.media.closeCall(CALL);
    await vi.waitFor(() => expect(s.sfu.closes.length).toBeGreaterThan(0));
    release();
    await pulling;
    await closing;
    expect(s.sfu.forceClosed(alice)).toEqual(['100']);
    expect(s.sfu.forceClosed(bob)).toEqual(['0', '1']);
    expect(s.sfu.forceClosed(carol)).toEqual(['0', '1']);
    for (const session of [alice, bob, carol]) {
      expect((await s.sessionRow(session))?.closedAt).toBe(s.clock.now);
    }
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.notParticipant' });
  });

  it('grants fresh leases, top-ups only on growth and refuses a zero coverage', async () => {
    const s = await setup();
    const fresh = await s.media.grantLeases(CALL, [{ participantId: 'p-new', userId: 'dave', lease: null }], 4, 'join');
    expect(fresh.granted).toBe(true);
    expect(fresh.leases.get('p-new')).toEqual({ window: nextLeaseWindow(coverageFor(4, 'normal'), s.clock.now), expiresAtMs: s.clock.now + SFU_LEASE_MS });
    const alice = leaseOf(await s.participantOf('alice'))!;
    const grow = await s.media.grantLeases(CALL, [{ participantId: 'p-alice', userId: 'alice', lease: alice }], 4, 'join');
    expect(grow.leases.get('p-alice')).toEqual({ window: { coverage: coverageFor(4, 'normal'), coveredUntil: alice.window.coveredUntil }, expiresAtMs: alice.expiresAtMs });
    const same = await s.media.grantLeases(CALL, [{ participantId: 'p-alice', userId: 'alice', lease: alice }], 3, 'join');
    expect(same).toEqual({ granted: true, leases: new Map() });
    await s.meterAt(910 * GB);
    const zero = await s.media.grantLeases(CALL, [{ participantId: 'p-solo', userId: 'solo', lease: null }], 1, 'join');
    expect(zero).toEqual({ granted: false, leases: new Map() });
  });

  it('tops up live leases with coveredUntil unchanged and keeps coverage on refusal', async () => {
    const s = await setup();
    const alice = leaseOf(await s.participantOf('alice'))!;
    await s.lease('bob', { audio: 1, video: 2 });
    await s.lease('carol', { audio: 1, video: 2 }, s.clock.now - 1);
    await s.media.topUp(CALL);
    expect(leaseOf(await s.participantOf('bob'))).toEqual({ window: { coverage: coverageFor(3, 'normal'), coveredUntil: alice.window.coveredUntil }, expiresAtMs: alice.expiresAtMs });
    expect(leaseOf(await s.participantOf('carol'))?.window.coverage).toEqual({ audio: 1, video: 2 });
    expect(leaseOf(await s.participantOf('alice'))).toEqual(alice);
    await s.lease('bob', { audio: 1, video: 2 });
    vi.spyOn(s.leases, 'grant').mockResolvedValue(false);
    await s.media.topUp(CALL);
    expect(leaseOf(await s.participantOf('bob'))?.window.coverage).toEqual({ audio: 1, video: 2 });
  });
});

describe('group call media review fixes', () => {
  it('applies the offer rules to a close offer and refuses ssrc-audio-level in an answer', async () => {
    const s = await setup();
    await withPublishers(s);
    const sendingH264 = offerOf([{ mid: '0', kind: 'audio', direction: 'inactive' }, { mid: '5', kind: 'camera', codecs: ['H264/90000'], rids: null }]);
    await expect(s.media.close(s.actor('bob'), { mids: ['0'], sessionDescription: sendingH264 })).rejects.toMatchObject({ code: 'groupCall.invalidSdp' });
    const audioLevel = offerOf([{ mid: '0', kind: 'audio', direction: 'inactive', extmaps: [SSRC_AUDIO_LEVEL] }]);
    await expect(s.media.close(s.actor('bob'), { mids: ['0'], sessionDescription: audioLevel })).rejects.toMatchObject({ code: 'groupCall.invalidSdp' });
    expect(s.sfu.closes).toEqual([]);
    const answer = { type: 'answer' as const, sdp: `v=0\r\na=extmap:1 ${SSRC_AUDIO_LEVEL}\r\n` };
    await expect(s.media.renegotiate(s.actor('bob'), { sessionDescription: answer })).rejects.toMatchObject({ code: 'groupCall.invalidSdp' });
    expect(s.sfu.renegotiations).toEqual([]);
  });

  it('restarts the session on request, closing the old one first', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }, { userId: 'bob', kind: 'camera' }] });
    const { sessionId } = await s.media.openSession(s.actor('alice'), { restart: true });
    expect(sessionId).not.toBe(alice);
    expect(s.sfu.forceClosed(alice)).toEqual(['100', '101']);
    expect((await s.sessionRow(alice))?.closedAt).toBe(s.clock.now);
    expect((await s.media.openSession(s.actor('alice'))).sessionId).toBe(sessionId);
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }, { userId: 'carol', kind: 'audio' }] })).resolves.toMatchObject({
      tracks: [{ mid: '100' }, { mid: '101' }],
    });
    expect(s.sfu.lastRemoteTracks()).toHaveLength(2);
  });

  it('restarts without an old session and needs a lease to restart', async () => {
    const s = await setup();
    expect(await s.media.openSession(s.actor('alice'), { restart: true })).toEqual({ sessionId: 'sfu-session-1' });
    await s.repository.setLease('p-alice', null);
    await expect(s.media.openSession(s.actor('alice'), { restart: true })).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
    expect(s.sfu.closes).toEqual([]);
  });

  it('keeps counting pulls of an old session whose force close failed', async () => {
    const s = await setup();
    const { alice } = await withPublishers(s);
    await s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }, { userId: 'carol', kind: 'audio' }] });
    s.sfu.failNext('closeTracks');
    const { sessionId } = await s.media.openSession(s.actor('alice'), { restart: true });
    expect(sessionId).not.toBe(alice);
    expect(await s.sessionRow(alice)).toMatchObject({ closedAt: null, closeRequestedAt: s.clock.now });
    expect(await s.repository.hasOverdueCloses(s.clock.now)).toBe(true);
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] })).rejects.toMatchObject({ code: 'groupCall.leaseUnavailable' });
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'camera' }] })).resolves.toMatchObject({ tracks: [{ userId: 'bob' }] });
    const stale = (await s.tracksOf(alice)).map((track) => track.id);
    await s.repository.markClosed(stale, s.clock.now);
    await expect(s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }, { userId: 'carol', kind: 'audio' }] })).resolves.toMatchObject({
      tracks: [{ userId: 'bob' }, { userId: 'carol' }],
    });
  });

  it('lets only one of two concurrent pulls take the last coverage', async () => {
    const s = await setup();
    await withPublishers(s);
    await s.lease('alice', { audio: 1, video: 3 });
    const results = await Promise.allSettled([
      s.media.pull(s.actor('alice'), { tracks: [{ userId: 'bob', kind: 'audio' }] }),
      s.media.pull(s.actor('alice'), { tracks: [{ userId: 'carol', kind: 'audio' }] }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'groupCall.leaseUnavailable' } });
    expect(s.sfu.remoteRequests).toHaveLength(1);
  });

  it('closes a track published while the participant was being removed', async () => {
    const s = await setup();
    const { sessionId } = await s.media.openSession(s.actor('alice'));
    const release = s.sfu.hold('addLocalTracks');
    const publishing = s.media.publish(s.actor('alice'), publishOf(['audio']));
    await vi.waitFor(() => expect(s.sfu.count('addLocalTracks')).toBe(1));
    const left = await s.repository.leave('p-alice', 'left', new Date(s.clock.now).toISOString());
    const closing = s.media.closeParticipant(left!, { tail: false });
    release();
    await expect(publishing).resolves.toMatchObject({ tracks: [{ mid: '0', ok: true }] });
    await closing;
    expect(s.sfu.forceClosed(sessionId)).toEqual(['0']);
    expect((await s.tracksOf(sessionId)).map((track) => track.closedAt)).toEqual([s.clock.now]);
    expect((await s.sessionRow(sessionId))?.closedAt).toBe(s.clock.now);
  });
});
