import { ne } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { calls } from '@/database/schema.js';
import { CallRepository } from '@/modules/calls/index.js';
import { createRecordingDb, fullTableScans, type RecordedStatement } from './support/query-plan.js';

const NOW_ISO = '2026-06-15T12:00:00.000Z';
const ENDED_CALLS = 300;
const UNREVOKED_IDS = ['unrevoked-callee', 'unrevoked-caller'];

type Row = typeof calls.$inferInsert;

function call(id: string, overrides: Partial<Row>): Row {
  return { id, roomId: 'room', callerId: `${id}-a`, calleeId: `${id}-b`, kind: 'voice', state: 'ended', createdAt: NOW_ISO, ...overrides };
}

let setup: Awaited<ReturnType<typeof createRecordingDb>>;
let repository: CallRepository;
let statements: RecordedStatement[];

beforeEach(async () => {
  setup = await createRecordingDb();
  statements = setup.statements;
  repository = new CallRepository(setup.db);
  const endedHistory = Array.from({ length: ENDED_CALLS }, (_, index) => call(`ended-${index}`, { endedAt: NOW_ISO, endReason: 'completed' }));
  await setup.db.insert(calls).values([
    ...endedHistory,
    call('unrevoked-caller', { endedAt: NOW_ISO, turnUsername: 'turn-user' }),
    call('unrevoked-callee', { endedAt: NOW_ISO, calleeTurnUsername: 'turn-user' }),
    call('revoked', { endedAt: NOW_ISO, turnUsername: 'turn-user', turnRevokedAt: NOW_ISO }),
    call('ringing', { state: 'ringing' }),
    call('accepted', { state: 'accepted' }),
    call('active', { state: 'active' }),
  ]);
  statements.length = 0;
});

describe('call sweep queries', () => {
  it('lists only the calls that are still open', async () => {
    const open = await repository.findOpen();

    expect(open.map((record) => record.id).sort()).toEqual(['accepted', 'active', 'ringing']);
  });

  it('lists only ended calls whose TURN credentials were never revoked', async () => {
    const pending = await repository.findEndedWithUnrevokedCredentials(10);

    expect(pending.map((record) => record.id).sort()).toEqual(UNREVOKED_IDS);
  });

  it('finds the open call of a user', async () => {
    expect((await repository.findOpenForUser('active-a'))?.id).toBe('active');
    expect(await repository.findOpenForUser('ended-1-a')).toBeNull();
  });

  it('flags the not-equal filter that used to read the whole table', async () => {
    await setup.db.select().from(calls).where(ne(calls.state, 'ended'));

    expect(await fullTableScans(setup.client, statements)).toHaveLength(1);
  });

  it('never scans the whole calls table, however much ended history there is', async () => {
    await repository.findOpen();
    await repository.findEndedWithUnrevokedCredentials(10);
    await repository.findOpenForUser('active-a');

    expect(await fullTableScans(setup.client, statements)).toEqual([]);
  });
});
