import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '@/database/schema.js';
import { MIGRATIONS, migrationsBefore, removeMigrationCopies, rows } from './support/migrations.js';

const TAG = '0040_slim_ma_gnuci';
const NOW = '2026-11-30T12:00:00.000Z';

function insertCall(id: string, roomId: string | null, sourceCallId: string | null = null, state = 'active') {
  return {
    sql: `INSERT INTO group_calls (id, origin, room_id, source_call_id, kind, state, topology, created_by, created_at) VALUES (?, 'room', ?, ?, 'voice', ?, 'direct', 'u1', ?)`,
    args: [id, roomId, sourceCallId, state, NOW],
  };
}

function insertParticipant(id: string, callId: string, userId: string, leftAt: string | null = null) {
  return {
    sql: `INSERT INTO group_call_participants (id, call_id, user_id, device_token, auth_session_id, joined_at, left_at, last_heartbeat_at) VALUES (?, ?, ?, 'device', 'session', ?, ?, ?)`,
    args: [id, callId, userId, NOW, leftAt, NOW],
  };
}

function insertInvite(id: string, state = 'ringing') {
  return {
    sql: `INSERT INTO group_call_invites (id, call_id, inviter_id, invitee_id, created_at, expires_at, state) VALUES (?, 'g1', 'u1', 'u2', ?, ?, ?)`,
    args: [id, NOW, NOW, state],
  };
}

function insertTrack(id: string, closedAt: number | null = null) {
  return {
    sql: `INSERT INTO group_call_tracks (id, session_id, call_id, direction, kind, mid, track_name, created_at, closed_at) VALUES (?, 's1', 'g1', 'publish', 'audio', '0', 'mic', 1, ?)`,
    args: [id, closedAt],
  };
}

describe(`migration ${TAG}`, () => {
  let client: Client;

  beforeEach(async () => {
    client = createClient({ url: ':memory:' });
    await client.execute('PRAGMA foreign_keys = ON');
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: await migrationsBefore(TAG) });
    await client.batch([
      `INSERT INTO realtime_commitments (id, user_id, bytes, expires_at) VALUES ('c1', 'u1', 10, 20)`,
      {
        sql: `INSERT INTO calls (id, room_id, caller_id, callee_id, kind, state, created_at) VALUES ('call1', 'r1', 'u1', 'u2', 'voice', 'active', ?)`,
        args: [NOW],
      },
    ]);
    await migrate(db, { migrationsFolder: MIGRATIONS });
  }, 30000);

  afterEach(async () => {
    client.close();
    await removeMigrationCopies();
  });

  it('adds group call tables and a turn kind to existing commitments without touching data', async () => {
    expect(await rows(client, 'SELECT id, kind FROM realtime_commitments')).toEqual([['c1', 'turn']]);
    expect(await rows(client, 'SELECT id, state FROM calls')).toEqual([['call1', 'active']]);
    expect(await rows(client, "SELECT name FROM sqlite_master WHERE name LIKE 'group_call%' AND type = 'table' ORDER BY name")).toEqual([
      ['group_call_invites'],
      ['group_call_participants'],
      ['group_call_sfu_sessions'],
      ['group_call_tracks'],
      ['group_calls'],
    ]);
  });

  it('only adds objects', async () => {
    const sql = await readFile(path.join(MIGRATIONS, `${TAG}.sql`), 'utf8');
    expect(sql).not.toMatch(/DROP TABLE|__new_|ALTER TABLE `calls`/);
  });

  it('allows one live participation per user and one live call per room', async () => {
    await client.batch([insertCall('g1', 'r1'), insertCall('g2', 'r2'), insertParticipant('p1', 'g1', 'u1')]);

    await expect(client.execute(insertParticipant('p2', 'g2', 'u1'))).rejects.toThrow(/UNIQUE/);
    await expect(client.execute(insertCall('g3', 'r1'))).rejects.toThrow(/UNIQUE/);

    await client.batch([insertCall('g4', 'r1', null, 'ended'), insertParticipant('p3', 'g2', 'u1', NOW)]);
  });

  it('allows one live upgrade per source call and any number of calls without a room or source', async () => {
    await client.batch([insertCall('g1', null, 'call1', 'pending'), insertCall('g2', null), insertCall('g3', null)]);

    await expect(client.execute(insertCall('g4', null, 'call1'))).rejects.toThrow(/UNIQUE/);

    await client.execute(insertCall('g5', null, 'call1', 'ended'));
  });

  it('allows one ringing invite per invitee and one open track per session mid', async () => {
    await client.batch([insertInvite('i1'), insertTrack('t1')]);

    await expect(client.execute(insertInvite('i2'))).rejects.toThrow(/UNIQUE/);
    await expect(client.execute(insertTrack('t2'))).rejects.toThrow(/UNIQUE/);

    await client.batch([insertInvite('i3', 'declined'), insertTrack('t3', 2)]);
  });
});
