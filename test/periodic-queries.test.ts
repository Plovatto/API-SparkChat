import { beforeEach, describe, expect, it } from 'vitest';
import { groupCallInvites, groupCallParticipants, groupCalls, groupCallSfuSessions, groupCallTracks, reminders } from '@/database/schema.js';
import { RemindersRepository } from '@/modules/assistant/reminders.repository.js';
import { GroupCallRepository } from '@/modules/group-calls/group-call.repository.js';
import { createRecordingDb, fullTableScans, type RecordedStatement } from './support/query-plan.js';

const NOW_MS = Date.UTC(2026, 5, 15, 12, 0, 0);
const NOW_ISO = new Date(NOW_MS).toISOString();
const PAST_ISO = new Date(NOW_MS - 3_600_000).toISOString();
const FUTURE_ISO = new Date(NOW_MS + 3_600_000).toISOString();
const HISTORY = 300;

let setup: Awaited<ReturnType<typeof createRecordingDb>>;
let statements: RecordedStatement[];
let groups: GroupCallRepository;
let assistantReminders: RemindersRepository;

function history<T>(build: (index: number) => T): T[] {
  return Array.from({ length: HISTORY }, (_, index) => build(index));
}

beforeEach(async () => {
  setup = await createRecordingDb();
  statements = setup.statements;
  groups = new GroupCallRepository(setup.db);
  assistantReminders = new RemindersRepository(setup.db);
  const { db } = setup;
  await db.insert(groupCalls).values([
    ...history((index) => ({ id: `ended-${index}`, origin: 'room', roomId: `room-${index}`, kind: 'voice', state: 'ended', topology: 'direct', createdBy: 'u', createdAt: PAST_ISO, endedAt: PAST_ISO })),
    { id: 'pending', origin: 'room', roomId: 'room-pending', kind: 'voice', state: 'pending', topology: 'direct', createdBy: 'u', createdAt: NOW_ISO },
    { id: 'active', origin: 'room', roomId: 'room-active', kind: 'voice', state: 'active', topology: 'sfu', createdBy: 'u', createdAt: NOW_ISO },
  ]);
  await db.insert(groupCallParticipants).values([
    ...history((index) => ({ id: `gone-${index}`, callId: `ended-${index}`, userId: `gone-${index}`, deviceToken: 'd', authSessionId: 's', joinedAt: PAST_ISO, leftAt: PAST_ISO, lastHeartbeatAt: PAST_ISO, turnRevokedAt: PAST_ISO })),
    { id: 'gone-with-credentials', callId: 'ended-1', userId: 'gone-credentials', deviceToken: 'd', authSessionId: 's', joinedAt: PAST_ISO, leftAt: PAST_ISO, lastHeartbeatAt: PAST_ISO, turnUsername: 'turn-user' },
    { id: 'live', callId: 'active', userId: 'live', deviceToken: 'd', authSessionId: 's', joinedAt: NOW_ISO, lastHeartbeatAt: NOW_ISO, turnUsername: 'turn-user' },
  ]);
  await db.insert(groupCallInvites).values([
    ...history((index) => ({ id: `answered-${index}`, callId: 'active', inviterId: 'u', inviteeId: `invitee-${index}`, createdAt: PAST_ISO, expiresAt: PAST_ISO, state: 'accepted' })),
    { id: 'stale-ring', callId: 'active', inviterId: 'u', inviteeId: 'late', createdAt: PAST_ISO, expiresAt: PAST_ISO, state: 'ringing' },
    { id: 'fresh-ring', callId: 'active', inviterId: 'u', inviteeId: 'early', createdAt: NOW_ISO, expiresAt: FUTURE_ISO, state: 'ringing' },
  ]);
  await db.insert(groupCallSfuSessions).values([
    ...history((index) => ({ id: `closed-session-${index}`, callId: 'ended-1', participantId: `gone-${index}`, userId: `gone-${index}`, createdAt: NOW_MS - 10_000, closedAt: NOW_MS - 5_000 })),
    { id: 'overdue-session', callId: 'active', participantId: 'live', userId: 'live', createdAt: NOW_MS - 60_000, closeRequestedAt: NOW_MS - 30_000 },
    { id: 'healthy-session', callId: 'active', participantId: 'live', userId: 'live', createdAt: NOW_MS - 1_000 },
  ]);
  await db.insert(groupCallTracks).values([
    ...history((index) => ({ id: `closed-track-${index}`, sessionId: 'closed-session-1', callId: 'ended-1', direction: 'pull', kind: 'camera', mid: `${index}`, trackName: 't', createdAt: NOW_MS - 10_000, closedAt: NOW_MS - 5_000 })),
    { id: 'open-pull', sessionId: 'healthy-session', callId: 'active', direction: 'pull', kind: 'camera', mid: 'open', trackName: 't', sourceTrackId: 'open-source', createdAt: NOW_MS - 500 },
    { id: 'open-source', sessionId: 'healthy-session', callId: 'active', direction: 'push', kind: 'camera', mid: 'source', trackName: 't', createdAt: NOW_MS - 600 },
  ]);
  await db.insert(reminders).values([
    ...history((index) => ({ id: `fired-${index}`, userId: 'u', textSealed: 'x', nextFireAt: NOW_MS - 1000, timeZone: 'UTC', status: 'fired', createdAt: NOW_MS })),
    ...history((index) => ({ id: `later-${index}`, userId: `u${index}`, textSealed: 'x', nextFireAt: NOW_MS + 86_400_000, timeZone: 'UTC', status: 'active', createdAt: NOW_MS })),
    { id: 'due', userId: 'u', textSealed: 'x', nextFireAt: NOW_MS - 2000, timeZone: 'UTC', status: 'active', createdAt: NOW_MS },
    { id: 'snoozed-due', userId: 'u', textSealed: 'x', nextFireAt: NOW_MS + 86_400_000, snoozeAt: NOW_MS - 1000, timeZone: 'UTC', status: 'active', createdAt: NOW_MS },
    { id: 'snoozed-later', userId: 'u', textSealed: 'x', nextFireAt: NOW_MS + 86_400_000, snoozeAt: NOW_MS + 60_000, timeZone: 'UTC', status: 'active', createdAt: NOW_MS },
  ]);
  statements.length = 0;
});

describe('group call maintenance queries', () => {
  it('lists only live group calls', async () => {
    expect((await groups.findLive()).map((call) => call.id).sort()).toEqual(['active', 'pending']);
  });

  it('lists only departed participants that still hold a TURN credential', async () => {
    expect((await groups.findDepartedWithCredentials(8)).map((participant) => participant.id)).toEqual(['gone-with-credentials']);
  });

  it('expires only the ringing invites that are overdue', async () => {
    expect((await groups.expireInvites(NOW_ISO)).map((invite) => invite.id)).toEqual(['stale-ring']);
  });

  it('lists the sessions that are overdue and the ones still open', async () => {
    expect((await groups.overdueSessions(NOW_MS)).map((session) => session.id)).toEqual(['overdue-session']);
    expect((await groups.unclosedSessions()).map((session) => session.id)).toEqual(['overdue-session', 'healthy-session']);
  });

  it('lists the open video pulls', async () => {
    expect((await groups.openVideoPulls()).map((pull) => pull.track.id)).toEqual(['open-pull']);
  });

  it('never scans the history of ended calls on a maintenance tick', async () => {
    await groups.findLive();
    await groups.findDepartedWithCredentials(8);
    await groups.expireInvites(NOW_ISO);
    await groups.overdueSessions(NOW_MS);
    await groups.unclosedSessions();
    await groups.openVideoPulls();
    await groups.hasOverdueCloses(NOW_MS);

    expect(await fullTableScans(setup.client, statements)).toEqual([]);
  });
});

describe('reminder scheduler query', () => {
  it('returns the due and the snoozed reminders in firing order, once each', async () => {
    const due = await assistantReminders.listDue(NOW_MS, 10);

    expect(due.map((reminder) => reminder.id)).toEqual(['due', 'snoozed-due']);
  });

  it('honours the limit across both sources', async () => {
    expect(await assistantReminders.listDue(NOW_MS, 1)).toHaveLength(1);
  });

  it('never scans every active reminder on a scheduler tick', async () => {
    await assistantReminders.listDue(NOW_MS, 10);

    expect(await fullTableScans(setup.client, statements)).toEqual([]);
  });
});
