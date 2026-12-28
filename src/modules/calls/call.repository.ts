import { and, eq, gt, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { noLiveGroupParticipation, noOpenCall } from '../../database/call-occupancy.js';
import { endedWithUnrevokedCredentials } from '../../database/partial-index-predicates.js';
import { elapsedMsSql } from '../../database/elapsed-ms.js';
import { callUsage, calls } from '../../database/schema.js';
import type { Database } from '../../database/turso-client.js';
import { BITRATE_CEILING_BYTES_PER_SECOND, relaySecondsOf } from './call-budget.js';
import { OPEN_CALL_STATES } from './call.state.js';
import type { CallEndReason, CallKind, CallRecord, CallRole, CallState } from './call.types.js';

type CallRow = typeof calls.$inferSelect;

function toRecord(row: CallRow): CallRecord {
  return {
    ...row,
    kind: row.kind as CallKind,
    state: row.state as CallState,
    endReason: row.endReason as CallEndReason | null,
  };
}

export interface NewCall {
  id: string;
  roomId: string;
  callerId: string;
  calleeId: string;
  kind: CallKind;
  createdAt: string;
}

function relaySecondsSql(prefix: 'caller' | 'callee', endedAtIso: string): SQL {
  const relayMs = sql.raw(`${prefix}_relay_ms`);
  const relaySince = sql.raw(`${prefix}_relay_since`);
  return sql`(${relayMs} + CASE WHEN ${relaySince} IS NOT NULL THEN MAX(0, ROUND((julianday(${endedAtIso}) - julianday(${relaySince})) * 86400000)) ELSE 0 END) / 1000.0`;
}

function relayColumns(role: CallRole) {
  return role === 'caller'
    ? { since: calls.callerRelaySince, username: calls.turnUsername, ms: calls.callerRelayMs }
    : { since: calls.calleeRelaySince, username: calls.calleeTurnUsername, ms: calls.calleeRelayMs };
}

function endedRelaySeconds(endedAtIso: string): SQL {
  return sql`(${relaySecondsSql('caller', endedAtIso)}) + (${relaySecondsSql('callee', endedAtIso)})`;
}

export interface EndOptions {
  markRevoked?: boolean;
  guard?: SQL;
  extra?: BatchItem<'sqlite'>[];
}

export class CallRepository {
  constructor(private readonly db: Database) {}

  async findById(id: string): Promise<CallRecord | null> {
    const [row] = await this.db.select().from(calls).where(eq(calls.id, id));
    return row ? toRecord(row) : null;
  }

  async findOpenForUser(userId: string): Promise<CallRecord | null> {
    const [row] = await this.db
      .select()
      .from(calls)
      .where(and(inArray(calls.state, OPEN_CALL_STATES), or(eq(calls.callerId, userId), eq(calls.calleeId, userId))))
      .orderBy(calls.createdAt)
      .limit(1);
    return row ? toRecord(row) : null;
  }

  async findOpen(): Promise<CallRecord[]> {
    const rows = await this.db.select().from(calls).where(inArray(calls.state, OPEN_CALL_STATES));
    return rows.map(toRecord);
  }

  async insertIfBothFree(call: NewCall): Promise<boolean> {
    const parties = [call.callerId, call.calleeId];
    const result = await this.db.run(sql`
      INSERT INTO calls (id, room_id, caller_id, callee_id, kind, state, created_at, relay_used)
      SELECT ${call.id}, ${call.roomId}, ${call.callerId}, ${call.calleeId}, ${call.kind}, 'ringing', ${call.createdAt}, 0
      WHERE ${noOpenCall(parties)} AND ${noLiveGroupParticipation(parties)}
    `);
    return result.rowsAffected > 0;
  }

  async insertEnded(call: NewCall, reason: CallEndReason): Promise<void> {
    await this.db.insert(calls).values({
      ...call,
      state: 'ended',
      endedAt: call.createdAt,
      endReason: reason,
      relayUsed: 0,
    });
  }

  async accept(id: string, calleeId: string, deviceId: string, nowIso: string, ringCutoffIso: string): Promise<CallRecord | null> {
    const [row] = await this.db
      .update(calls)
      .set({ state: 'accepted', answeredAt: nowIso, lastHeartbeatAt: nowIso, acceptedDeviceId: deviceId })
      .where(and(eq(calls.id, id), eq(calls.calleeId, calleeId), eq(calls.state, 'ringing'), sql`${calls.createdAt} > ${ringCutoffIso}`))
      .returning();
    return row ? toRecord(row) : null;
  }

  async markActive(id: string): Promise<boolean> {
    const rows = await this.db
      .update(calls)
      .set({ state: 'active' })
      .where(and(eq(calls.id, id), eq(calls.state, 'accepted')))
      .returning({ id: calls.id });
    return rows.length > 0;
  }

  async rebindAcceptedDevice(id: string, deviceId: string): Promise<void> {
    await this.db
      .update(calls)
      .set({ acceptedDeviceId: deviceId })
      .where(and(eq(calls.id, id), inArray(calls.state, ['accepted', 'active'])));
  }

  async touchHeartbeat(id: string, nowIso: string): Promise<void> {
    await this.db
      .update(calls)
      .set({ lastHeartbeatAt: nowIso })
      .where(and(eq(calls.id, id), inArray(calls.state, ['accepted', 'active'])));
  }

  async closeRelayWindow(id: string, role: CallRole, nowIso: string, expected: string, remaining: string | null): Promise<boolean> {
    const { since, username, ms } = relayColumns(role);
    const closed = sql`${ms} + COALESCE(${elapsedMsSql(since, nowIso)}, 0)`;
    const values =
      remaining === null
        ? role === 'caller'
          ? { turnUsername: null, callerRelayMs: closed, callerRelaySince: null }
          : { calleeTurnUsername: null, calleeRelayMs: closed, calleeRelaySince: null }
        : role === 'caller'
          ? { turnUsername: remaining }
          : { calleeTurnUsername: remaining };
    const rows = await this.db
      .update(calls)
      .set(values)
      .where(and(eq(calls.id, id), inArray(calls.state, ['accepted', 'active']), eq(username, expected)))
      .returning({ id: calls.id });
    return rows.length > 0;
  }

  async setRelayWindow(id: string, role: CallRole, relayed: boolean, nowIso: string): Promise<void> {
    const { since, username, ms } = relayColumns(role);
    const live = and(eq(calls.id, id), inArray(calls.state, ['accepted', 'active']));
    if (relayed) {
      await this.db
        .update(calls)
        .set(role === 'caller' ? { callerRelaySince: nowIso } : { calleeRelaySince: nowIso })
        .where(and(live, isNull(since), isNotNull(username)));
      return;
    }
    const closed = sql`${ms} + ${elapsedMsSql(since, nowIso)}`;
    await this.db
      .update(calls)
      .set(role === 'caller' ? { callerRelayMs: closed, callerRelaySince: null } : { calleeRelayMs: closed, calleeRelaySince: null })
      .where(and(live, isNotNull(since)));
  }

  async end(id: string, fromState: CallState | CallState[], reason: CallEndReason, endedAtIso: string, options: EndOptions = {}): Promise<CallRecord | null> {
    const fromStates = Array.isArray(fromState) ? fromState : [fromState];
    const endable = and(eq(calls.id, id), inArray(calls.state, fromStates), options.guard);
    const usageStatement = this.db.run(sql`
      INSERT INTO call_usage (month, estimated_bytes)
      SELECT substr(${endedAtIso}, 1, 7),
        CAST((${endedRelaySeconds(endedAtIso)}) * ${BITRATE_CEILING_BYTES_PER_SECOND} AS INTEGER)
      FROM calls
      WHERE ${endable} AND (caller_relay_ms > 0 OR callee_relay_ms > 0 OR caller_relay_since IS NOT NULL OR callee_relay_since IS NOT NULL) AND answered_at IS NOT NULL
      ON CONFLICT(month) DO UPDATE SET estimated_bytes = estimated_bytes + excluded.estimated_bytes
    `);
    const endStatement = this.db.update(calls).set({ state: 'ended', endReason: reason, endedAt: endedAtIso }).where(endable).returning();
    const markerStatement = options.markRevoked
      ? this.db
          .update(calls)
          .set({ turnRevokedAt: endedAtIso })
          .where(and(eq(calls.id, id), eq(calls.state, 'ended'), or(isNotNull(calls.turnUsername), isNotNull(calls.calleeTurnUsername))))
      : this.db.run(sql`SELECT 1`);
    const [, rows] = await this.db.batch([usageStatement, endStatement, ...(options.extra ?? []), markerStatement]);
    const [row] = rows;
    return row ? toRecord(row) : null;
  }

  async recordTurnIssued(id: string, role: CallRole, stored: string, nowIso: string): Promise<boolean> {
    const rows = await this.db
      .update(calls)
      .set(
        role === 'caller'
          ? { turnUsername: stored, relayUsed: sql`1 + (${calls.calleeTurnUsername} IS NOT NULL)`, callerRelaySince: sql`COALESCE(${calls.callerRelaySince}, ${nowIso})` }
          : { calleeTurnUsername: stored, relayUsed: sql`(${calls.turnUsername} IS NOT NULL) + 1`, calleeRelaySince: sql`COALESCE(${calls.calleeRelaySince}, ${nowIso})` },
      )
      .where(and(eq(calls.id, id), inArray(calls.state, ['accepted', 'active'])))
      .returning({ id: calls.id });
    return rows.length > 0;
  }

  async relaySecondsForUser(userId: string, fromIso: string, toIso: string): Promise<number> {
    const rows = await this.db
      .select()
      .from(calls)
      .where(
        and(
          isNotNull(calls.answeredAt),
          or(isNull(calls.endedAt), gt(calls.endedAt, fromIso)),
          or(eq(calls.callerId, userId), eq(calls.calleeId, userId)),
        ),
      );
    const fromMs = Date.parse(fromIso);
    const toMs = Date.parse(toIso);
    return rows.reduce((total, row) => {
      const record = toRecord(row);
      return total + (record.callerId === userId ? relaySecondsOf(record, 'caller', toMs, fromMs) : 0) + (record.calleeId === userId ? relaySecondsOf(record, 'callee', toMs, fromMs) : 0);
    }, 0);
  }

  async findEndedWithUnrevokedCredentials(limit: number): Promise<CallRecord[]> {
    const rows = await this.db
      .select()
      .from(calls)
      .where(endedWithUnrevokedCredentials(calls))
      .limit(limit);
    return rows.map(toRecord);
  }

  async markRevoked(id: string, nowIso: string): Promise<void> {
    await this.db.update(calls).set({ turnRevokedAt: nowIso }).where(eq(calls.id, id));
  }

  async addUsage(month: string, bytes: number): Promise<void> {
    await this.db
      .insert(callUsage)
      .values({ month, estimatedBytes: bytes })
      .onConflictDoUpdate({ target: callUsage.month, set: { estimatedBytes: sql`${callUsage.estimatedBytes} + ${bytes}` } });
  }

  async getUsage(month: string): Promise<number> {
    const [row] = await this.db.select().from(callUsage).where(eq(callUsage.month, month));
    return row?.estimatedBytes ?? 0;
  }
}
