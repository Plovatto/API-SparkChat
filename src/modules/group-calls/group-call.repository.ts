import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type Column, type SQL } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { alias } from 'drizzle-orm/sqlite-core';
import { noLiveGroupParticipation, noOpenCall } from '../../database/call-occupancy.js';
import { elapsedMsSql } from '../../database/elapsed-ms.js';
import { ringingInvite } from '../../database/partial-index-predicates.js';
import { groupCallInvites, groupCallParticipants, groupCalls, groupCallSfuSessions, groupCallTracks } from '../../database/schema.js';
import type { Database } from '../../database/turso-client.js';
import { isUniqueViolation } from '../../database/unique-violation.js';
import { relayWindowSeconds } from '../calls/index.js';
import {
  isAudioKind,
  LIVE_GROUP_CALL_STATES,
  MAX_GROUP_CALL_PARTICIPANTS,
  type CountedPull,
  type GroupCallEndReason,
  type GroupCallOrigin,
  type GroupCallRecord,
  type GroupCallState,
  type GroupInviteRecord,
  type GroupInviteState,
  type GroupParticipantRecord,
  type GroupTopology,
  type NewGroupCall,
  type NewInvite,
  type NewParticipant,
  type NewSfuSession,
  type NewSfuTrack,
  type ParticipantLease,
  type ParticipantLeaveReason,
  type PublishedSource,
  type SfuPull,
  type SfuSessionRecord,
  type SfuTrackDirection,
  type SfuTrackKind,
  type SfuTrackRecord,
} from './group-call.types.js';
import { SFU_CLOSE_GRACE_MS, type LeaseCoverage, type SfuUsageSource } from './sfu-lease.js';

const UNIX_EPOCH_ISO = '1970-01-01T00:00:00.000Z';
const LIVE_PARTICIPANT_INDEX = 'group_call_participants.user_id';
const LIVE_ROOM_INDEX = 'group_calls.room_id';

function toCallRecord(row: typeof groupCalls.$inferSelect): GroupCallRecord {
  return {
    ...row,
    origin: row.origin as GroupCallOrigin,
    kind: row.kind as GroupCallRecord['kind'],
    state: row.state as GroupCallState,
    topology: row.topology as GroupTopology,
    endReason: row.endReason as GroupCallEndReason | null,
  };
}

function toParticipantRecord(row: typeof groupCallParticipants.$inferSelect): GroupParticipantRecord {
  return { ...row, leaveReason: row.leaveReason as ParticipantLeaveReason | null };
}

function toTrackRecord(row: typeof groupCallTracks.$inferSelect): SfuTrackRecord {
  return { ...row, direction: row.direction as SfuTrackDirection, kind: row.kind as SfuTrackKind };
}

const sourceTracks = alias(groupCallTracks, 'source_tracks');

function openSession() {
  return and(isNull(groupCallSfuSessions.closedAt), isNull(groupCallSfuSessions.closeRequestedAt));
}

function openPublishedIn(callId: string) {
  return and(
    eq(groupCallTracks.callId, callId),
    eq(groupCallTracks.direction, 'publish'),
    isNull(groupCallTracks.closedAt),
    isNull(groupCallTracks.closeRequestedAt),
    eq(groupCallSfuSessions.callId, callId),
    openSession(),
    eq(groupCallParticipants.callId, callId),
    eq(groupCallParticipants.userId, groupCallSfuSessions.userId),
    isNull(groupCallParticipants.leftAt),
  );
}

function countedPullsOf(participantId: string) {
  return and(
    eq(groupCallSfuSessions.participantId, participantId),
    eq(groupCallTracks.direction, 'pull'),
    isNull(groupCallTracks.closedAt),
    isNull(sourceTracks.closedAt),
  );
}

function toInviteRecord(row: typeof groupCallInvites.$inferSelect): GroupInviteRecord {
  return { ...row, state: row.state as GroupInviteState };
}

function leaseColumns(lease: ParticipantLease | null) {
  return {
    leaseExpiresAt: lease?.expiresAtMs ?? null,
    leaseAudio: lease?.window.coverage.audio ?? 0,
    leaseVideo: lease?.window.coverage.video ?? 0,
    leaseCoveredUntil: lease?.window.coveredUntil ?? null,
  };
}

export function leaseOf(participant: GroupParticipantRecord): ParticipantLease | null {
  if (participant.leaseExpiresAt === null || participant.leaseCoveredUntil === null) {
    return null;
  }
  return {
    window: { coverage: { audio: participant.leaseAudio, video: participant.leaseVideo }, coveredUntil: participant.leaseCoveredUntil },
    expiresAtMs: participant.leaseExpiresAt,
  };
}

export function leaseInForce(participant: GroupParticipantRecord, nowMs: number): ParticipantLease | null {
  const lease = leaseOf(participant);
  return lease && lease.expiresAtMs > nowMs && lease.window.coveredUntil > nowMs ? lease : null;
}

function liveParticipant(participantId: string) {
  return and(eq(groupCallParticipants.id, participantId), isNull(groupCallParticipants.leftAt));
}

function liveSourceCall(sourceCallId: string): SQL {
  return sql`EXISTS (SELECT 1 FROM calls WHERE id = ${sourceCallId} AND state IN ('accepted', 'active'))`;
}

function upgradeCallIn(groupCallId: string, sourceCallId: string, state: GroupCallState): SQL {
  return sql`EXISTS (SELECT 1 FROM group_calls WHERE id = ${groupCallId} AND source_call_id = ${sourceCallId} AND state = ${state})`;
}

function ringingInvitesOf(callId: string, nowIso: string) {
  return and(eq(groupCallInvites.callId, callId), eq(groupCallInvites.state, 'ringing'), gt(groupCallInvites.expiresAt, nowIso));
}

export class GroupCallRepository implements SfuUsageSource {
  constructor(private readonly db: Database) {}

  async createRoomCall(call: NewGroupCall, first: NewParticipant): Promise<'created' | 'room-busy' | 'user-busy'> {
    const insertCall = this.db.run(sql`
      INSERT INTO group_calls (id, origin, room_id, source_call_id, kind, state, topology, epoch, created_by, created_at)
      SELECT ${call.id}, ${call.origin}, ${call.roomId}, ${call.sourceCallId}, ${call.kind}, 'active', 'direct', 0, ${call.createdBy}, ${call.createdAt}
      WHERE ${this.userFreeGuard(first.userId)}
    `);
    const insertFirst = this.insertParticipant(
      call.id,
      first,
      sql`changes() > 0 AND EXISTS (SELECT 1 FROM group_calls WHERE id = ${call.id} AND created_by = ${first.userId})`,
    );
    try {
      const [inserted] = await this.db.batch([insertCall, insertFirst]);
      return inserted.rowsAffected > 0 ? 'created' : 'user-busy';
    } catch (error) {
      if (isUniqueViolation(error, LIVE_ROOM_INDEX)) {
        return 'room-busy';
      }
      if (isUniqueViolation(error, LIVE_PARTICIPANT_INDEX)) {
        return 'user-busy';
      }
      throw error;
    }
  }

  async createPendingUpgrade(call: NewGroupCall): Promise<GroupCallRecord | null> {
    if (call.sourceCallId === null) {
      throw new Error('A pending upgrade needs a source call');
    }
    const sourceLive = liveSourceCall(call.sourceCallId);
    await this.db.run(sql`
      INSERT INTO group_calls (id, origin, room_id, source_call_id, kind, state, topology, epoch, created_by, created_at)
      SELECT ${call.id}, ${call.origin}, ${call.roomId}, ${call.sourceCallId}, ${call.kind}, 'pending', 'direct', 0, ${call.createdBy}, ${call.createdAt}
      WHERE ${sourceLive}
      ON CONFLICT DO NOTHING
    `);
    return this.findCall(and(eq(groupCalls.sourceCallId, call.sourceCallId), eq(groupCalls.state, 'pending'), sourceLive));
  }

  async join(callId: string, participant: NewParticipant): Promise<'joined' | 'full' | 'user-busy' | 'ended'> {
    const insert = this.insertParticipant(
      callId,
      participant,
      sql`EXISTS (SELECT 1 FROM group_calls WHERE id = ${callId} AND state = 'active')
        AND (SELECT COUNT(*) FROM group_call_participants WHERE call_id = ${callId} AND left_at IS NULL) < ${MAX_GROUP_CALL_PARTICIPANTS}
        AND ${this.userFreeGuard(participant.userId)}`,
    );
    const diagnosis = this.db
      .select({ free: sql<number>`${this.userFreeGuard(participant.userId)}` })
      .from(groupCalls)
      .where(and(eq(groupCalls.id, callId), eq(groupCalls.state, 'active')));
    try {
      const [inserted, [active]] = await this.db.batch([insert, diagnosis]);
      if (inserted.rowsAffected > 0) {
        return 'joined';
      }
      if (!active) {
        return 'ended';
      }
      return active.free ? 'full' : 'user-busy';
    } catch (error) {
      if (isUniqueViolation(error, LIVE_PARTICIPANT_INDEX)) {
        return 'user-busy';
      }
      throw error;
    }
  }

  upgradeGuard(input: { groupCallId: string; sourceCallId: string; userIds: string[]; inviteeId: string }): SQL {
    return sql`(${upgradeCallIn(input.groupCallId, input.sourceCallId, 'pending')} AND ${this.userFreeGuard(input.inviteeId)} AND ${noLiveGroupParticipation(input.userIds)})`;
  }

  upgradeStatements(input: { groupCallId: string; sourceCallId: string; endedAtIso: string; participants: NewParticipant[] }): BatchItem<'sqlite'>[] {
    const sourceEnded = sql`EXISTS (SELECT 1 FROM calls WHERE id = ${input.sourceCallId} AND state = 'ended' AND ended_at = ${input.endedAtIso})`;
    const activate = this.db
      .update(groupCalls)
      .set({ state: 'active' })
      .where(
        and(
          sql`changes() > 0`,
          eq(groupCalls.id, input.groupCallId),
          eq(groupCalls.sourceCallId, input.sourceCallId),
          eq(groupCalls.state, 'pending'),
          sourceEnded,
        ),
      );
    const activated = upgradeCallIn(input.groupCallId, input.sourceCallId, 'active');
    const inserts = input.participants.map((participant) =>
      this.insertParticipant(input.groupCallId, participant, sql`changes() > 0 AND ${activated} AND ${this.userFreeGuard(participant.userId)}`),
    );
    return [activate, ...inserts];
  }

  userFreeGuard(userId: string): SQL {
    return sql`(${noOpenCall([userId])} AND ${noLiveGroupParticipation([userId])})`;
  }

  async findById(id: string): Promise<GroupCallRecord | null> {
    return this.findCall(eq(groupCalls.id, id));
  }

  async findLiveByRoom(roomId: string): Promise<GroupCallRecord | null> {
    return this.findCall(and(eq(groupCalls.roomId, roomId), ne(groupCalls.state, 'ended')));
  }

  async findLiveBySource(sourceCallId: string): Promise<GroupCallRecord | null> {
    return this.findCall(and(eq(groupCalls.sourceCallId, sourceCallId), ne(groupCalls.state, 'ended')));
  }

  async findActiveForUser(userId: string): Promise<{ call: GroupCallRecord; participant: GroupParticipantRecord } | null> {
    const [row] = await this.db
      .select({ call: groupCalls, participant: groupCallParticipants })
      .from(groupCallParticipants)
      .innerJoin(groupCalls, eq(groupCalls.id, groupCallParticipants.callId))
      .where(and(eq(groupCallParticipants.userId, userId), isNull(groupCallParticipants.leftAt)));
    return row ? { call: toCallRecord(row.call), participant: toParticipantRecord(row.participant) } : null;
  }

  async activeParticipants(callId: string): Promise<GroupParticipantRecord[]> {
    const rows = await this.db
      .select()
      .from(groupCallParticipants)
      .where(and(eq(groupCallParticipants.callId, callId), isNull(groupCallParticipants.leftAt)))
      .orderBy(asc(groupCallParticipants.joinedAt), asc(groupCallParticipants.id));
    return rows.map(toParticipantRecord);
  }

  async findLiveRoomCalls(roomIds: string[]): Promise<GroupCallRecord[]> {
    if (roomIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .select()
      .from(groupCalls)
      .where(and(inArray(groupCalls.roomId, roomIds), eq(groupCalls.origin, 'room'), eq(groupCalls.state, 'active')));
    return rows.map(toCallRecord);
  }

  async activeParticipantsByCall(callIds: string[]): Promise<Map<string, GroupParticipantRecord[]>> {
    const byCall = new Map<string, GroupParticipantRecord[]>();
    if (callIds.length === 0) {
      return byCall;
    }
    const rows = await this.db
      .select()
      .from(groupCallParticipants)
      .where(and(inArray(groupCallParticipants.callId, callIds), isNull(groupCallParticipants.leftAt)))
      .orderBy(asc(groupCallParticipants.joinedAt), asc(groupCallParticipants.id));
    for (const row of rows) {
      byCall.set(row.callId, [...(byCall.get(row.callId) ?? []), toParticipantRecord(row)]);
    }
    return byCall;
  }

  async findLive(): Promise<GroupCallRecord[]> {
    const rows = await this.db.select().from(groupCalls).where(inArray(groupCalls.state, LIVE_GROUP_CALL_STATES));
    return rows.map(toCallRecord);
  }

  async rebindDevice(participantId: string, deviceToken: string, authSessionId: string, nowMs: number): Promise<boolean> {
    const rebind = this.db
      .update(groupCallParticipants)
      .set({ deviceToken, authSessionId })
      .where(liveParticipant(participantId))
      .returning({ id: groupCallParticipants.id });
    const [rows] = await this.db.batch([rebind, ...this.closeRequestsOfParticipant(participantId, nowMs)]);
    return rows.length > 0;
  }

  async touchHeartbeat(participantId: string, nowIso: string): Promise<void> {
    await this.db.update(groupCallParticipants).set({ lastHeartbeatAt: nowIso }).where(liveParticipant(participantId));
  }

  async leave(participantId: string, reason: ParticipantLeaveReason, nowIso: string): Promise<GroupParticipantRecord | null> {
    const departure = this.db
      .update(groupCallParticipants)
      .set({ leftAt: nowIso, leaveReason: reason })
      .where(liveParticipant(participantId))
      .returning();
    const epoch = this.db
      .update(groupCalls)
      .set({ epoch: sql`${groupCalls.epoch} + 1` })
      .where(and(sql`changes() > 0`, sql`${groupCalls.id} = (SELECT call_id FROM group_call_participants WHERE id = ${participantId})`));
    const [[row]] = await this.db.batch([departure, epoch, ...this.closeRequestsOfParticipant(participantId, Date.parse(nowIso))]);
    return row ? toParticipantRecord(row) : null;
  }

  async bumpEpoch(callId: string): Promise<number> {
    const [row] = await this.db
      .update(groupCalls)
      .set({ epoch: sql`${groupCalls.epoch} + 1` })
      .where(eq(groupCalls.id, callId))
      .returning({ epoch: groupCalls.epoch });
    if (!row) {
      throw new Error('Cannot bump the epoch of an unknown group call');
    }
    return row.epoch;
  }

  async setTopology(callId: string, topology: GroupTopology): Promise<void> {
    await this.topologyUpdate(callId, topology);
  }

  async returnToDirect(callId: string, nowMs: number): Promise<void> {
    const leases = this.db
      .update(groupCallParticipants)
      .set(leaseColumns(null))
      .where(and(eq(groupCallParticipants.callId, callId), isNull(groupCallParticipants.leftAt)));
    await this.db.batch([this.topologyUpdate(callId, 'direct'), leases, ...this.closeRequestsOfCall(callId, nowMs)]);
  }

  async setLease(participantId: string, lease: ParticipantLease | null): Promise<boolean> {
    const rows = await this.db
      .update(groupCallParticipants)
      .set(leaseColumns(lease))
      .where(liveParticipant(participantId))
      .returning({ id: groupCallParticipants.id });
    return rows.length > 0;
  }

  async recordTurnIssued(participantId: string, stored: string, nowIso: string): Promise<boolean> {
    const rows = await this.db
      .update(groupCallParticipants)
      .set({ turnUsername: stored, turnRevokedAt: null, relaySince: sql`COALESCE(${groupCallParticipants.relaySince}, ${nowIso})` })
      .where(liveParticipant(participantId))
      .returning({ id: groupCallParticipants.id });
    return rows.length > 0;
  }

  async closeRelayWindow(participantId: string, nowIso: string, expected: string, remaining: string | null): Promise<void> {
    const { relayMs, relaySince, leftAt } = groupCallParticipants;
    const openMs = elapsedMsSql(relaySince, sql`COALESCE(${leftAt}, ${nowIso})`);
    await this.db
      .update(groupCallParticipants)
      .set(
        remaining === null
          ? { turnUsername: null, turnRevokedAt: nowIso, relayMs: sql`${relayMs} + COALESCE(${openMs}, 0)`, relaySince: null }
          : { turnUsername: remaining },
      )
      .where(and(eq(groupCallParticipants.id, participantId), eq(groupCallParticipants.turnUsername, expected)));
  }

  async setRelayWindow(participantId: string, relayed: boolean, nowIso: string): Promise<void> {
    const { relayMs, relaySince, turnUsername } = groupCallParticipants;
    if (relayed) {
      await this.db
        .update(groupCallParticipants)
        .set({ relaySince: nowIso })
        .where(and(liveParticipant(participantId), isNull(relaySince), isNotNull(turnUsername)));
      return;
    }
    await this.db
      .update(groupCallParticipants)
      .set({ relayMs: sql`${relayMs} + ${elapsedMsSql(relaySince, nowIso)}`, relaySince: null })
      .where(and(liveParticipant(participantId), isNotNull(relaySince)));
  }

  async findDepartedWithCredentials(limit: number): Promise<GroupParticipantRecord[]> {
    const rows = await this.db
      .select()
      .from(groupCallParticipants)
      .where(and(isNotNull(groupCallParticipants.leftAt), isNotNull(groupCallParticipants.turnUsername)))
      .orderBy(asc(groupCallParticipants.leftAt))
      .limit(limit);
    return rows.map(toParticipantRecord);
  }

  async end(callId: string, reason: GroupCallEndReason, nowIso: string, nowMs: number): Promise<GroupCallRecord | null> {
    const [ended] = await this.endCalls(callId, reason, nowIso, nowMs);
    return ended ?? null;
  }

  async closeAllLive(reason: GroupCallEndReason, nowIso: string, nowMs: number): Promise<string[]> {
    const ended = await this.endCalls(null, reason, nowIso, nowMs);
    return ended.map((call) => call.id);
  }

  async isUserInCall(userId: string): Promise<boolean> {
    const live = await this.db.$count(groupCallParticipants, and(eq(groupCallParticipants.userId, userId), isNull(groupCallParticipants.leftAt)));
    return live > 0;
  }

  async relaySecondsForUser(userId: string, fromIso: string, toIso: string): Promise<number> {
    const rows = await this.db
      .select()
      .from(groupCallParticipants)
      .where(and(eq(groupCallParticipants.userId, userId), or(isNull(groupCallParticipants.leftAt), gt(groupCallParticipants.leftAt, fromIso))));
    const fromMs = Date.parse(fromIso);
    const toMs = Date.parse(toIso);
    return rows.reduce((total, row) => total + relayWindowSeconds(row.relayMs, row.relaySince, row.leftAt, toMs, fromMs), 0);
  }

  async sfuSecondsForUser(userId: string, fromIso: string, toIso: string): Promise<number> {
    const fromMs = Date.parse(fromIso);
    const toMs = Date.parse(toIso);
    const { createdAt, closedAt, closeRequestedAt } = groupCallSfuSessions;
    const leftAtMs = elapsedMsSql(sql`${UNIX_EPOCH_ISO}`, groupCallParticipants.leftAt);
    const endedAt = sql`MIN(COALESCE(${closedAt}, ${toMs}), COALESCE(${closeRequestedAt} + ${SFU_CLOSE_GRACE_MS}, ${toMs}), COALESCE(${leftAtMs} + ${SFU_CLOSE_GRACE_MS}, ${toMs}), ${toMs})`;
    const [row] = await this.db
      .select({ totalMs: sql<number>`COALESCE(SUM(MAX(0, ${endedAt} - MAX(${createdAt}, ${fromMs}))), 0)` })
      .from(groupCallSfuSessions)
      .leftJoin(groupCallParticipants, eq(groupCallParticipants.id, groupCallSfuSessions.participantId))
      .where(
        and(
          eq(groupCallSfuSessions.userId, userId),
          lt(createdAt, toMs),
          or(isNull(closedAt), gt(closedAt, fromMs)),
        ),
      );
    return Number(row?.totalMs ?? 0) / 1000;
  }

  async addInvites(invites: NewInvite[]): Promise<number> {
    if (invites.length === 0) {
      return 0;
    }
    const rows = await this.db
      .insert(groupCallInvites)
      .values(invites.map((invite) => ({ ...invite, state: 'ringing' })))
      .onConflictDoNothing()
      .returning({ id: groupCallInvites.id });
    return rows.length;
  }

  async findRingingInvite(callId: string, inviteeId: string, nowIso: string): Promise<GroupInviteRecord | null> {
    const [row] = await this.db
      .select()
      .from(groupCallInvites)
      .where(and(ringingInvitesOf(callId, nowIso), eq(groupCallInvites.inviteeId, inviteeId)));
    return row ? toInviteRecord(row) : null;
  }

  async ringingInvites(callId: string, nowIso: string): Promise<GroupInviteRecord[]> {
    const rows = await this.db.select().from(groupCallInvites).where(ringingInvitesOf(callId, nowIso));
    return rows.map(toInviteRecord);
  }

  async settleInvite(id: string, state: 'accepted' | 'declined' | 'cancelled'): Promise<boolean> {
    const rows = await this.db
      .update(groupCallInvites)
      .set({ state })
      .where(and(eq(groupCallInvites.id, id), eq(groupCallInvites.state, 'ringing')))
      .returning({ id: groupCallInvites.id });
    return rows.length > 0;
  }

  async pendingSeats(callId: string, nowIso: string): Promise<number> {
    return this.db.$count(groupCallInvites, ringingInvitesOf(callId, nowIso));
  }

  async expireInvites(nowIso: string): Promise<GroupInviteRecord[]> {
    const rows = await this.db
      .update(groupCallInvites)
      .set({ state: 'expired' })
      .where(and(ringingInvite(groupCallInvites), lte(groupCallInvites.expiresAt, nowIso)))
      .returning();
    return rows.map(toInviteRecord);
  }

  async hasOverdueCloses(beforeMs: number, sinceMs?: number): Promise<boolean> {
    const counts = await Promise.all(
      [groupCallSfuSessions, groupCallTracks].map((table) =>
        this.db.$count(
          table,
          and(
            isNull(table.closedAt),
            isNotNull(table.closeRequestedAt),
            lte(table.closeRequestedAt, beforeMs),
            sinceMs === undefined ? undefined : gt(table.closeRequestedAt, sinceMs),
          ),
        ),
      ),
    );
    return counts.some((count) => count > 0);
  }

  async insertSession(row: NewSfuSession): Promise<void> {
    await this.db.insert(groupCallSfuSessions).values(row);
  }

  async openSessionFor(participantId: string): Promise<SfuSessionRecord | null> {
    const [row] = await this.db
      .select()
      .from(groupCallSfuSessions)
      .where(and(eq(groupCallSfuSessions.participantId, participantId), openSession()))
      .orderBy(desc(groupCallSfuSessions.createdAt))
      .limit(1);
    return row ?? null;
  }

  async unclosedSessionsOf(participantId: string): Promise<SfuSessionRecord[]> {
    return this.db
      .select()
      .from(groupCallSfuSessions)
      .where(and(eq(groupCallSfuSessions.participantId, participantId), isNull(groupCallSfuSessions.closedAt)))
      .orderBy(asc(groupCallSfuSessions.createdAt));
  }

  async unclosedSessions(): Promise<SfuSessionRecord[]> {
    return this.db.select().from(groupCallSfuSessions).where(isNull(groupCallSfuSessions.closedAt)).orderBy(asc(groupCallSfuSessions.createdAt));
  }

  async overdueSessions(beforeMs: number): Promise<SfuSessionRecord[]> {
    const { id, closedAt, closeRequestedAt } = groupCallSfuSessions;
    const overdueTrack = sql`EXISTS (SELECT 1 FROM group_call_tracks WHERE session_id = ${id} AND closed_at IS NULL AND close_requested_at IS NOT NULL AND close_requested_at <= ${beforeMs})`;
    return this.db
      .select()
      .from(groupCallSfuSessions)
      .where(and(isNull(closedAt), or(and(isNotNull(closeRequestedAt), lte(closeRequestedAt, beforeMs)), overdueTrack)))
      .orderBy(asc(groupCallSfuSessions.createdAt));
  }

  async findSession(sessionId: string): Promise<SfuSessionRecord | null> {
    const [row] = await this.db.select().from(groupCallSfuSessions).where(eq(groupCallSfuSessions.id, sessionId));
    return row ?? null;
  }

  async findParticipant(participantId: string): Promise<GroupParticipantRecord | null> {
    const [row] = await this.db.select().from(groupCallParticipants).where(eq(groupCallParticipants.id, participantId));
    return row ? toParticipantRecord(row) : null;
  }

  async insertOrphansForClose(sessionId: string, rows: NewSfuTrack[], nowMs: number): Promise<void> {
    const orphans = this.db.insert(groupCallTracks).values(rows.map((row) => ({ ...row, closeRequestedAt: nowMs })));
    const reopen = this.db
      .update(groupCallSfuSessions)
      .set({ closedAt: null, closeRequestedAt: nowMs })
      .where(and(eq(groupCallSfuSessions.id, sessionId), isNotNull(groupCallSfuSessions.closedAt)));
    await this.db.batch([orphans, reopen]);
  }

  async setOverrunUntil(sessionId: string, untilMs: number): Promise<void> {
    await this.db.update(groupCallSfuSessions).set({ overrunUntil: untilMs }).where(eq(groupCallSfuSessions.id, sessionId));
  }

  async participantIdsOf(callId: string): Promise<string[]> {
    const rows = await this.db.select({ id: groupCallParticipants.id }).from(groupCallParticipants).where(eq(groupCallParticipants.callId, callId));
    return rows.map((row) => row.id);
  }

  async insertTracks(rows: NewSfuTrack[]): Promise<void> {
    if (rows.length > 0) {
      await this.db.insert(groupCallTracks).values(rows);
    }
  }

  async openTracks(sessionId: string): Promise<SfuTrackRecord[]> {
    const rows = await this.db
      .select()
      .from(groupCallTracks)
      .where(and(eq(groupCallTracks.sessionId, sessionId), isNull(groupCallTracks.closedAt)))
      .orderBy(asc(groupCallTracks.createdAt), sql`rowid`);
    return rows.map(toTrackRecord);
  }

  async openPullCounts(participantId: string): Promise<LeaseCoverage> {
    const rows = await this.db
      .select({ kind: groupCallTracks.kind, count: sql<number>`COUNT(*)` })
      .from(groupCallTracks)
      .innerJoin(groupCallSfuSessions, eq(groupCallSfuSessions.id, groupCallTracks.sessionId))
      .leftJoin(sourceTracks, eq(sourceTracks.id, groupCallTracks.sourceTrackId))
      .where(countedPullsOf(participantId))
      .groupBy(groupCallTracks.kind);
    return rows.reduce<LeaseCoverage>(
      (coverage, row) =>
        isAudioKind(row.kind) ? { ...coverage, audio: coverage.audio + Number(row.count) } : { ...coverage, video: coverage.video + Number(row.count) },
      { audio: 0, video: 0 },
    );
  }

  async countedPulls(participantId: string): Promise<CountedPull[]> {
    const rows = await this.db
      .select({ track: groupCallTracks, sourceCloseRequestedAt: sourceTracks.closeRequestedAt })
      .from(groupCallTracks)
      .innerJoin(groupCallSfuSessions, eq(groupCallSfuSessions.id, groupCallTracks.sessionId))
      .leftJoin(sourceTracks, eq(sourceTracks.id, groupCallTracks.sourceTrackId))
      .where(countedPullsOf(participantId))
      .orderBy(asc(groupCallTracks.createdAt), sql`${groupCallTracks}.rowid`);
    return rows.map((row) => ({ track: toTrackRecord(row.track), sourceClosing: row.sourceCloseRequestedAt !== null }));
  }

  async findOpenPublished(callId: string, userId: string, kind: SfuTrackKind): Promise<{ track: SfuTrackRecord; sessionId: string } | null> {
    const [row] = await this.db
      .select({ track: groupCallTracks, sessionId: groupCallSfuSessions.id })
      .from(groupCallTracks)
      .innerJoin(groupCallSfuSessions, eq(groupCallSfuSessions.id, groupCallTracks.sessionId))
      .innerJoin(groupCallParticipants, eq(groupCallParticipants.id, groupCallSfuSessions.participantId))
      .where(and(openPublishedIn(callId), eq(groupCallTracks.kind, kind), eq(groupCallSfuSessions.userId, userId)))
      .orderBy(desc(groupCallTracks.createdAt))
      .limit(1);
    return row ? { track: toTrackRecord(row.track), sessionId: row.sessionId } : null;
  }

  async openSources(callId: string): Promise<PublishedSource[]> {
    const rows = await this.db
      .select({ userId: groupCallSfuSessions.userId, kind: groupCallTracks.kind, trackName: groupCallTracks.trackName })
      .from(groupCallTracks)
      .innerJoin(groupCallSfuSessions, eq(groupCallSfuSessions.id, groupCallTracks.sessionId))
      .innerJoin(groupCallParticipants, eq(groupCallParticipants.id, groupCallSfuSessions.participantId))
      .where(openPublishedIn(callId))
      .orderBy(asc(groupCallTracks.createdAt), sql`${groupCallTracks}.rowid`);
    return rows.map((row) => ({ ...row, kind: row.kind as SfuTrackKind }));
  }

  async openScreenOwner(callId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ userId: groupCallSfuSessions.userId })
      .from(groupCallTracks)
      .innerJoin(groupCallSfuSessions, eq(groupCallSfuSessions.id, groupCallTracks.sessionId))
      .where(and(eq(groupCallTracks.callId, callId), eq(groupCallTracks.direction, 'publish'), eq(groupCallTracks.kind, 'screen'), isNull(groupCallTracks.closedAt)))
      .limit(1);
    return row?.userId ?? null;
  }

  async openPullsWithSource(sessionId: string): Promise<SfuPull[]> {
    return this.openPulls(eq(groupCallTracks.sessionId, sessionId));
  }

  async openVideoPulls(callId?: string): Promise<SfuPull[]> {
    return this.openPulls(and(inArray(groupCallTracks.kind, ['camera', 'screen']), callId === undefined ? undefined : eq(groupCallTracks.callId, callId)));
  }

  async markCloseRequested(trackIds: string[], nowMs: number): Promise<void> {
    if (trackIds.length > 0) {
      await this.db
        .update(groupCallTracks)
        .set({ closeRequestedAt: nowMs })
        .where(and(inArray(groupCallTracks.id, trackIds), isNull(groupCallTracks.closedAt), isNull(groupCallTracks.closeRequestedAt)));
    }
  }

  async markClosed(trackIds: string[], nowMs: number): Promise<void> {
    if (trackIds.length > 0) {
      await this.db
        .update(groupCallTracks)
        .set({ closedAt: nowMs, closeRequestedAt: sql`COALESCE(${groupCallTracks.closeRequestedAt}, ${nowMs})` })
        .where(and(inArray(groupCallTracks.id, trackIds), isNull(groupCallTracks.closedAt)));
    }
  }

  async setRid(trackIds: string[], rid: string): Promise<void> {
    if (trackIds.length > 0) {
      await this.db
        .update(groupCallTracks)
        .set({ rid })
        .where(and(inArray(groupCallTracks.id, trackIds), isNull(groupCallTracks.closedAt)));
    }
  }

  async markSessionCloseRequested(sessionId: string, nowMs: number): Promise<void> {
    await this.db
      .update(groupCallSfuSessions)
      .set({ closeRequestedAt: nowMs })
      .where(and(eq(groupCallSfuSessions.id, sessionId), isNull(groupCallSfuSessions.closedAt), isNull(groupCallSfuSessions.closeRequestedAt)));
  }

  async markSessionClosed(sessionId: string, nowMs: number): Promise<void> {
    await this.db
      .update(groupCallSfuSessions)
      .set({ closedAt: nowMs, closeRequestedAt: sql`COALESCE(${groupCallSfuSessions.closeRequestedAt}, ${nowMs})` })
      .where(and(eq(groupCallSfuSessions.id, sessionId), isNull(groupCallSfuSessions.closedAt)));
  }

  private async openPulls(condition: SQL | undefined): Promise<SfuPull[]> {
    const rows = await this.db
      .select({ track: groupCallTracks, publisherSessionId: sourceTracks.sessionId, publisherTrackName: sourceTracks.trackName })
      .from(groupCallTracks)
      .innerJoin(sourceTracks, eq(sourceTracks.id, groupCallTracks.sourceTrackId))
      .where(and(eq(groupCallTracks.direction, 'pull'), isNull(groupCallTracks.closedAt), condition))
      .orderBy(asc(groupCallTracks.createdAt), asc(groupCallTracks.mid));
    return rows.map((row) => ({ track: toTrackRecord(row.track), publisherSessionId: row.publisherSessionId, publisherTrackName: row.publisherTrackName }));
  }

  private async findCall(condition: SQL | undefined): Promise<GroupCallRecord | null> {
    const [row] = await this.db.select().from(groupCalls).where(condition);
    return row ? toCallRecord(row) : null;
  }

  private insertParticipant(callId: string, participant: NewParticipant, guard: SQL) {
    const lease = leaseColumns(participant.lease ?? null);
    return this.db.run(sql`
      INSERT INTO group_call_participants (id, call_id, user_id, device_token, auth_session_id, joined_at, last_heartbeat_at, lease_expires_at, lease_audio, lease_video, lease_covered_until)
      SELECT ${participant.id}, ${callId}, ${participant.userId}, ${participant.deviceToken}, ${participant.authSessionId}, ${participant.joinedAt}, ${participant.joinedAt},
        ${lease.leaseExpiresAt}, ${lease.leaseAudio}, ${lease.leaseVideo}, ${lease.leaseCoveredUntil}
      WHERE ${guard}
    `);
  }

  private async endCalls(callId: string | null, reason: GroupCallEndReason, nowIso: string, nowMs: number): Promise<GroupCallRecord[]> {
    const only = (column: Column) => (callId === null ? undefined : eq(column, callId));
    const calls = this.db
      .update(groupCalls)
      .set({ state: 'ended', endReason: reason, endedAt: nowIso, epoch: sql`${groupCalls.epoch} + 1` })
      .where(and(only(groupCalls.id), ne(groupCalls.state, 'ended')))
      .returning();
    const participants = this.db
      .update(groupCallParticipants)
      .set({ leftAt: nowIso, leaveReason: 'call-ended' })
      .where(and(only(groupCallParticipants.callId), isNull(groupCallParticipants.leftAt)));
    const invites = this.db
      .update(groupCallInvites)
      .set({ state: 'cancelled' })
      .where(and(only(groupCallInvites.callId), eq(groupCallInvites.state, 'ringing')));
    const [rows] = await this.db.batch([calls, participants, invites, ...this.closeRequestsOfCall(callId, nowMs)]);
    return rows.map(toCallRecord);
  }

  private topologyUpdate(callId: string, topology: GroupTopology) {
    return this.db
      .update(groupCalls)
      .set({ topology })
      .where(and(eq(groupCalls.id, callId), ne(groupCalls.state, 'ended')));
  }

  private closeRequestsOfCall(callId: string | null, nowMs: number): BatchItem<'sqlite'>[] {
    return [groupCallTracks, groupCallSfuSessions].map((table) =>
      this.db
        .update(table)
        .set({ closeRequestedAt: nowMs })
        .where(and(callId === null ? undefined : eq(table.callId, callId), isNull(table.closedAt), isNull(table.closeRequestedAt))),
    );
  }

  private closeRequestsOfParticipant(participantId: string, nowMs: number): BatchItem<'sqlite'>[] {
    const unclosed = this.db
      .select({ id: groupCallSfuSessions.id })
      .from(groupCallSfuSessions)
      .where(and(eq(groupCallSfuSessions.participantId, participantId), isNull(groupCallSfuSessions.closedAt)));
    const tracks = this.db
      .update(groupCallTracks)
      .set({ closeRequestedAt: nowMs })
      .where(and(inArray(groupCallTracks.sessionId, unclosed), isNull(groupCallTracks.closedAt), isNull(groupCallTracks.closeRequestedAt)));
    const sessions = this.db
      .update(groupCallSfuSessions)
      .set({ closeRequestedAt: nowMs })
      .where(and(eq(groupCallSfuSessions.participantId, participantId), isNull(groupCallSfuSessions.closedAt), isNull(groupCallSfuSessions.closeRequestedAt)));
    return [tracks, sessions];
  }
}
