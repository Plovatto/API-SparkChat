import { eq } from 'drizzle-orm';
import { groupCallSfuSessions, groupCallTracks, realtimeCommitments } from '@/database/schema.js';
import { CallBudget } from '@/modules/calls/index.js';
import { GroupCallMedia } from '@/modules/group-calls/group-call.media.js';
import { GroupCallRepository } from '@/modules/group-calls/group-call.repository.js';
import type { GroupParticipantRecord, SfuActor } from '@/modules/group-calls/group-call.types.js';
import { coverageFor, SFU_CLOSE_GRACE_MS, SFU_LEASE_MS, SfuLeases, type LeaseCoverage } from '@/modules/group-calls/sfu-lease.js';
import { RealtimeCommitmentRepository, RealtimeQuota } from '@/modules/realtime-quota/index.js';
import { createTestDb } from './create-test-db.js';
import { FakeSfu } from './fake-sfu.js';
import { publishOf } from './sdp-fixture.js';

export const START = Date.UTC(2026, 10, 30, 12, 0, 0);
export const GB = 1e9;
export const CALL = 'AAAAAAAAAAAAAAAAAAAAAA';
export const OTHER_CALL = 'BBBBBBBBBBBBBBBBBBBBBB';
export const ANSWER = { type: 'answer' as const, sdp: 'v=0\r\nclient answer' };

export async function setup(options: { topology?: 'direct' | 'sfu' | 'to-direct' } = {}) {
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

export type Setup = Awaited<ReturnType<typeof setup>>;

export async function withPublishers(s: Setup) {
  const bob = await s.publish('bob');
  const carol = await s.publish('carol');
  const alice = (await s.media.openSession(s.actor('alice'))).sessionId;
  return { alice, bob, carol };
}
