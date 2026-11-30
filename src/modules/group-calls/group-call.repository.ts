import { and, asc, eq, gt, gte, isNotNull, isNull, lt, lte, ne, or, sql, type Column, type SQL } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { noLiveGroupParticipation, noOpenCall } from '../../database/call-occupancy.js';
import { elapsedMsSql } from '../../database/elapsed-ms.js';
import { groupCallInvites, groupCallParticipants, groupCalls, groupCallSfuSessions, groupCallTracks } from '../../database/schema.js';
import type { Database } from '../../database/turso-client.js';
import { isUniqueViolation } from '../../database/unique-violation.js';
import { relayWindowSeconds } from '../calls/index.js';
import {
  MAX_GROUP_CALL_PARTICIPANTS,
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
  type ParticipantLease,
  type ParticipantLeaveReason,
} from './group-call.types.js';
import type { SfuUsageSource } from './sfu-lease.js';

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

  async findLive(): Promise<GroupCallRecord[]> {
    const rows = await this.db.select().from(groupCalls).where(ne(groupCalls.state, 'ended'));
    return rows.map(toCallRecord);
  }

  async rebindDevice(participantId: string, deviceToken: string, authSessionId: string): Promise<boolean> {
    const rows = await this.db
      .update(groupCallParticipants)
      .set({ deviceToken, authSessionId })
      .where(liveParticipant(participantId))
      .returning({ id: groupCallParticipants.id });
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
    const [[row]] = await this.db.batch([departure, epoch]);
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
    await this.db
      .update(groupCalls)
      .set({ topology })
      .where(and(eq(groupCalls.id, callId), ne(groupCalls.state, 'ended')));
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
      .where(and(eq(groupCallParticipants.userId, userId), gte(groupCallParticipants.joinedAt, fromIso)));
    const nowMs = Date.parse(toIso);
    return rows.reduce((total, row) => total + relayWindowSeconds(row.relayMs, row.relaySince, row.leftAt, nowMs), 0);
  }

  async sfuSecondsForUser(userId: string, fromIso: string, toIso: string): Promise<number> {
    const fromMs = Date.parse(fromIso);
    const toMs = Date.parse(toIso);
    const { createdAt, closedAt } = groupCallSfuSessions;
    const [row] = await this.db
      .select({ totalMs: sql<number>`COALESCE(SUM(MIN(COALESCE(${closedAt}, ${toMs}), ${toMs}) - MAX(${createdAt}, ${fromMs})), 0)` })
      .from(groupCallSfuSessions)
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
      .where(and(eq(groupCallInvites.state, 'ringing'), lte(groupCallInvites.expiresAt, nowIso)))
      .returning();
    return rows.map(toInviteRecord);
  }

  async hasOverdueCloses(beforeMs: number): Promise<boolean> {
    const counts = await Promise.all(
      [groupCallSfuSessions, groupCallTracks].map((table) =>
        this.db.$count(table, and(isNull(table.closedAt), isNotNull(table.closeRequestedAt), lte(table.closeRequestedAt, beforeMs))),
      ),
    );
    return counts.some((count) => count > 0);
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
    const closes = [groupCallTracks, groupCallSfuSessions].map((table) =>
      this.db
        .update(table)
        .set({ closeRequestedAt: nowMs })
        .where(and(only(table.callId), isNull(table.closedAt), isNull(table.closeRequestedAt))),
    );
    const [rows] = await this.db.batch([calls, participants, invites, ...closes]);
    return rows.map(toCallRecord);
  }
}
