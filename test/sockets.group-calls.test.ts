import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupCallParticipants } from '@/database/schema.js';
import type { TurnProvider } from '@/modules/calls/index.js';
import type { GroupCallStatePayload } from '@/modules/group-calls/index.js';
import { collectEvents, settle, startSocketHarness, waitForEvent, type TestClient } from './support/socket-harness.js';

type Harness = Awaited<ReturnType<typeof startSocketHarness>>;

interface ErrorEvent {
  code: string;
  event?: string;
  params?: Record<string, string | number>;
}

interface Member {
  id: string;
  sessionToken: string;
  client: TestClient;
  device: string;
}

const GB = 1e9;
const START = Date.UTC(2026, 5, 15, 12, 0, 0);
const clock = { now: START };
let measured = 0;
let harness: Harness | null = null;

afterEach(async () => {
  await harness?.close();
  harness = null;
});

function newCallId(): string {
  return randomBytes(16).toString('base64url');
}

function newDevice(): string {
  return randomBytes(16).toString('base64url');
}

async function setup(options: { enabled?: boolean; turnProvider?: TurnProvider } = {}): Promise<Harness> {
  clock.now = START;
  measured = 0;
  const h = await startSocketHarness({
    calls: { now: () => clock.now, measuredBytes: () => measured, ...(options.turnProvider ? { turnProvider: options.turnProvider } : {}) },
    groups: { enabled: options.enabled ?? true },
  });
  harness = h;
  return h;
}

function media(h: Harness) {
  if (!h.groupMedia) {
    throw new Error('group media is off');
  }
  return h.groupMedia;
}

async function member(h: Harness, nickname: string): Promise<Member> {
  const account = await h.createAccount(nickname);
  return { id: account.user.id, sessionToken: account.sessionToken, client: await h.connectAs(account), device: newDevice() };
}

async function tab(h: Harness, user: Member): Promise<TestClient> {
  return h.connectAs({ user: { id: user.id }, sessionToken: user.sessionToken });
}

async function groupOf(h: Harness, admin: Member, others: Member[]): Promise<string> {
  const room = await h.roomService.createGroupRoom(admin.id);
  for (const other of others) {
    await h.joinGroup(room.id, other.id);
  }
  return room.id;
}

function errorOf(client: TestClient, event: string, payload: unknown): Promise<ErrorEvent> {
  const error = waitForEvent<ErrorEvent>(client, 'error', (received) => received.event === event);
  client.emit(event, payload);
  return error;
}

function stateWith(client: TestClient, predicate: (state: GroupCallStatePayload) => boolean): Promise<GroupCallStatePayload> {
  return waitForEvent<GroupCallStatePayload | null>(client, 'group-call:state', (state) => state !== null && predicate(state)) as Promise<GroupCallStatePayload>;
}

async function start(starter: Member, roomId: string): Promise<string> {
  const callId = newCallId();
  const state = stateWith(starter.client, (received) => received.callId === callId);
  starter.client.emit('group-call:start', { callId, roomId, kind: 'video', device: starter.device });
  await state;
  return callId;
}

function join(user: Member, callId: string, client: TestClient = user.client, device: string = user.device): Promise<GroupCallStatePayload> {
  const state = stateWith(client, (received) => received.callId === callId && received.participants.some((participant) => participant.userId === user.id));
  clock.now += 1;
  client.emit('group-call:join', { callId, device });
  return state;
}

async function stateOf(user: Member): Promise<GroupCallStatePayload | null> {
  const state = waitForEvent<GroupCallStatePayload | null>(user.client, 'group-call:state');
  user.client.emit('group-call:sync', { device: user.device });
  return state;
}

function ids(state: GroupCallStatePayload | null): string[] {
  return state?.participants.map((participant) => participant.userId) ?? [];
}

async function meterAt(h: Harness, bytes: number): Promise<void> {
  measured = bytes;
  clock.now += 61_000;
  h.callBudget.invalidate();
  await h.callBudget.snapshot();
}

async function liveRows(h: Harness, callId: string) {
  return h.groupCallRepository.activeParticipants(callId);
}

describe('group call lifecycle', () => {
  it('rings up to 7 free room members and lets any member join', async () => {
    const h = await setup();
    const [alice, bob, carol, dave] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol'), await member(h, 'Daveo')];
    const busyRoom = await groupOf(h, dave, []);
    await start(dave, busyRoom);
    const roomId = await groupOf(h, alice, [bob, carol, dave]);
    const bobTab = await tab(h, bob);
    const bobIncoming = collectEvents(bob.client, 'group-call:incoming');
    const carolIncoming = collectEvents(carol.client, 'group-call:incoming');
    const daveIncoming = collectEvents(dave.client, 'group-call:incoming');
    const aliceIncoming = collectEvents(alice.client, 'group-call:incoming');
    const carolRingEnded = collectEvents(carol.client, 'group-call:ring-ended');

    const callId = await start(alice, roomId);
    await settle();

    const incoming = [...bobIncoming, ...carolIncoming];
    expect(incoming).toHaveLength(2);
    expect(daveIncoming).toHaveLength(0);
    expect(aliceIncoming).toHaveLength(0);
    expect(bobIncoming[0]).toEqual({ callId, origin: 'room', roomId, kind: 'video', invitedBy: alice.id, ringExpiresAt: new Date(clock.now + 45_000).toISOString() });

    const ringEndedOnOtherTab = waitForEvent(bobTab, 'group-call:ring-ended');
    await join(bob, callId);
    expect(await ringEndedOnOtherTab).toEqual({ callId });
    const state = await stateOf(bob);
    expect(ids(state)).toEqual([alice.id, bob.id]);
    expect(state).toMatchObject({ callId, origin: 'room', roomId, kind: 'video', topology: 'direct', degrade: 'none' });
    expect(state?.participants.every((participant) => participant.live)).toBe(true);
    expect(carolRingEnded).toHaveLength(0);
  });

  it('refuses to start in a room with 9 members', async () => {
    const h = await setup();
    const alice = await member(h, 'Alice');
    const others: Member[] = [];
    for (let index = 0; index < 8; index += 1) {
      others.push(await member(h, `Member${index}`));
    }
    const roomId = await groupOf(h, alice, others);

    const error = await errorOf(alice.client, 'group-call:start', { callId: newCallId(), roomId, kind: 'voice', device: alice.device });
    expect(error.code).toBe('groupCall.roomTooLarge');
    expect(await h.groupCallRepository.findLiveByRoom(roomId)).toBeNull();
  });

  it('refuses a second call in the same room with its id', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const callId = await start(alice, roomId);

    const error = await errorOf(bob.client, 'group-call:start', { callId: newCallId(), roomId, kind: 'voice', device: bob.device });
    expect(error).toMatchObject({ code: 'groupCall.roomBusy', params: { callId } });
  });

  it('refuses a start from someone outside the room', async () => {
    const h = await setup();
    const [alice, bob, mallory] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Mallory')];
    const roomId = await groupOf(h, alice, [bob]);

    const error = await errorOf(mallory.client, 'group-call:start', { callId: newCallId(), roomId, kind: 'voice', device: mallory.device });
    expect(error.code).toBe('groupCall.notAllowed');
    const callId = await start(alice, roomId);
    expect((await errorOf(mallory.client, 'group-call:join', { callId, device: mallory.device })).code).toBe('groupCall.notAllowed');
  });

  it('drops a start whose starter left the room between the check and the insert, ringing nobody', async () => {
    const h = await setup();
    const [alice, bob, carol] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol')];
    const roomId = await groupOf(h, alice, [bob, carol]);
    const original = h.roomService.getRoomById.bind(h.roomService);
    const spy = vi.spyOn(h.roomService, 'getRoomById').mockImplementationOnce(async (id) => {
      const stale = await original(id);
      await h.roomService.leaveGroup(roomId, bob.id);
      return stale;
    });
    const aliceIncoming = collectEvents(alice.client, 'group-call:incoming');
    const carolIncoming = collectEvents(carol.client, 'group-call:incoming');
    const callId = newCallId();

    const error = await errorOf(bob.client, 'group-call:start', { callId, roomId, kind: 'voice', device: bob.device });
    await settle();
    spy.mockRestore();

    expect(error.code).toBe('groupCall.notAllowed');
    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'completed' });
    expect(await h.groupCallRepository.isUserInCall(bob.id)).toBe(false);
    expect([...aliceIncoming, ...carolIncoming]).toHaveLength(0);
  });

  it('removes a participant who is no longer a room member when the removal hook did not run', async () => {
    const h = await setup();
    const [alice, bob, carol] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol')];
    const roomId = await groupOf(h, alice, [bob, carol]);
    const callId = await start(alice, roomId);
    await join(bob, callId);
    await h.roomService.removeMember(roomId, alice.id, bob.id);

    const left = waitForEvent(bob.client, 'group-call:left');
    await h.groupCallService.runMaintenance();
    expect(await left).toEqual({ callId, reason: 'removed' });
    expect(media(h).closed(bob.id, false)).toBe(true);
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id]);
  });

  it('silences only the member who declined', async () => {
    const h = await setup();
    const [alice, bob, carol] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol')];
    const roomId = await groupOf(h, alice, [bob, carol]);
    const carolRingEnded = collectEvents(carol.client, 'group-call:ring-ended');
    const aliceStates = collectEvents(alice.client, 'group-call:state');
    const callId = await start(alice, roomId);
    const statesBefore = aliceStates.length;

    const bobRingEnded = waitForEvent(bob.client, 'group-call:ring-ended');
    bob.client.emit('group-call:decline', { callId });
    expect(await bobRingEnded).toEqual({ callId });
    await settle();

    expect(carolRingEnded).toHaveLength(0);
    expect(aliceStates).toHaveLength(statesBefore);
    expect(await h.groupCallRepository.findRingingInvite(callId, bob.id, new Date(clock.now).toISOString())).toBeNull();
    expect(await h.groupCallRepository.findRingingInvite(callId, carol.id, new Date(clock.now).toISOString())).not.toBeNull();
  });

  it('kicks a participant removed from the room at once and closes their media', async () => {
    const h = await setup();
    const [admin, bob, carol] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol')];
    const roomId = await groupOf(h, admin, [bob, carol]);
    const callId = await start(admin, roomId);
    await join(bob, callId);

    const left = waitForEvent(bob.client, 'group-call:left');
    const adminState = stateWith(admin.client, (state) => state.participants.length === 1);
    admin.client.emit('group:remove-member', { roomId, userId: bob.id });

    expect(await left).toEqual({ callId, reason: 'removed' });
    expect(ids(await adminState)).toEqual([admin.id]);
    expect(media(h).closed(bob.id, false)).toBe(true);
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([admin.id]);
  });

  it('transfers to another device of the same user and bumps the epoch', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const callId = await start(alice, roomId);
    const previous = (await join(bob, callId)).epoch;
    const bobTab = await tab(h, bob);
    const otherDevice = newDevice();

    const transferred = waitForEvent(bob.client, 'group-call:transferred');
    const aliceState = stateWith(alice.client, (state) => state.epoch > previous);
    bobTab.emit('group-call:join', { callId, device: otherDevice });

    expect(await transferred).toEqual({ callId });
    expect((await aliceState).epoch).toBe(previous + 1);
    expect(media(h).closed(bob.id, true)).toBe(true);
    const rows = await liveRows(h, callId);
    expect(rows.map((row) => row.userId)).toEqual([alice.id, bob.id]);
    expect(rows.find((row) => row.userId === bob.id)?.deviceToken).toBe(otherDevice);
  });

  it('ends after 5 min alone and after 4 h', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const lonely = await start(alice, roomId);

    clock.now += 299_000;
    await h.groupCallService.runMaintenance();
    expect((await h.groupCallRepository.findById(lonely))?.state).toBe('active');
    const ended = waitForEvent<{ callId: string; reason: string }>(alice.client, 'group-call:ended');
    clock.now += 1_000;
    await h.groupCallService.runMaintenance();
    expect(await ended).toMatchObject({ callId: lonely, reason: 'alone' });
    expect(media(h).closedCalls).toContain(lonely);

    const createdAt = clock.now;
    const long = await start(alice, roomId);
    await join(bob, long);
    clock.now = createdAt + 4 * 60 * 60 * 1000 - 1;
    alice.client.emit('group-call:heartbeat', { callId: long, device: alice.device });
    bob.client.emit('group-call:heartbeat', { callId: long, device: bob.device });
    await settle();
    await h.groupCallService.runMaintenance();
    expect((await h.groupCallRepository.findById(long))?.state).toBe('active');
    const capped = waitForEvent<{ callId: string; reason: string }>(bob.client, 'group-call:ended');
    clock.now += 1;
    await h.groupCallService.runMaintenance();
    expect(await capped).toMatchObject({ callId: long, reason: 'max-duration' });
  });

  it('removes a silent disconnected participant after 180 s', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const callId = await start(alice, roomId);
    await join(bob, callId);
    const bobTab = await tab(h, bob);
    const left = waitForEvent<{ callId: string; reason: string }>(bobTab, 'group-call:left');
    bob.client.disconnect();
    await settle();

    clock.now += 179_000;
    alice.client.emit('group-call:heartbeat', { callId, device: alice.device });
    await settle();
    await h.groupCallService.runMaintenance();
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id, bob.id]);

    clock.now += 1_000;
    await h.groupCallService.runMaintenance();
    const leftReason = (await left).reason;
    expect(leftReason).toBe('connection-lost');
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id]);
  });

  it('ends the call as completed when the last participant leaves and revokes their turn credentials', async () => {
    const revoked: string[] = [];
    const turnProvider: TurnProvider = {
      generate: () => Promise.reject(new Error('unused')),
      revoke: (username) => {
        revoked.push(username);
        return Promise.resolve();
      },
    };
    const h = await setup({ turnProvider });
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const callId = await start(alice, roomId);
    await join(bob, callId);
    await h.db.update(groupCallParticipants).set({ turnUsername: 'bob-turn' }).where(eq(groupCallParticipants.userId, bob.id));

    const bobLeft = waitForEvent(bob.client, 'group-call:left');
    bob.client.emit('group-call:leave', { callId });
    expect(await bobLeft).toEqual({ callId, reason: 'left' });
    expect(revoked).toEqual(['bob-turn']);
    expect(media(h).closed(bob.id, false)).toBe(true);

    const aliceLeft = waitForEvent(alice.client, 'group-call:left');
    alice.client.emit('group-call:leave', { callId });
    await aliceLeft;
    await settle();
    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'completed' });
    expect(await stateOf(alice)).toBeNull();
  });

  it('refuses the third join and stays direct when sfu leases are refused', async () => {
    const h = await setup();
    const [alice, bob, carol] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol')];
    const roomId = await groupOf(h, alice, [bob, carol]);
    const callId = await start(alice, roomId);
    await join(bob, callId);

    await meterAt(h, 860 * GB);
    const p = { callId, device: carol.device };
    expect((await errorOf(carol.client, 'group-call:join', p)).code).toBe('groupCall.unavailable');

    expect((await stateOf(alice))?.topology).toBe('direct');
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id, bob.id]);
    expect(media(h).grants.map((grant) => [grant.purpose, grant.granted])).toEqual([['open', false], ['open', false], ['open', false]]);
    expect((await liveRows(h, callId)).every((row) => row.leaseExpiresAt === null)).toBe(true);
  });

  it('moves to the sfu on the third join and lets a fourth join at 860 GB', async () => {
    const h = await setup();
    const [alice, bob, carol, dave] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol'), await member(h, 'Daveo')];
    const roomId = await groupOf(h, alice, [bob, carol, dave]);
    const callId = await start(alice, roomId);
    await join(bob, callId);
    expect(media(h).grants).toHaveLength(0);

    const third = await join(carol, callId);
    expect(third.topology).toBe('sfu');
    expect(media(h).grants.map((grant) => [grant.userId, grant.purpose, grant.granted])).toEqual([
      [alice.id, 'open', true],
      [bob.id, 'open', true],
      [carol.id, 'open', true],
    ]);
    const leased = await liveRows(h, callId);
    expect(leased.map((row) => [row.leaseAudio, row.leaseVideo])).toEqual([[2, 3], [2, 3], [2, 3]]);
    const coveredUntil = leased.map((row) => row.leaseCoveredUntil);

    await meterAt(h, 860 * GB);
    const fourth = await join(dave, callId);
    expect(ids(fourth)).toEqual([alice.id, bob.id, carol.id, dave.id]);
    expect(media(h).grants.slice(3).map((grant) => [grant.userId, grant.purpose, grant.granted])).toEqual([
      [alice.id, 'top-up', true],
      [bob.id, 'top-up', true],
      [carol.id, 'top-up', true],
      [dave.id, 'join', true],
    ]);
    expect(media(h).grants[3]?.previous).toEqual({ coverage: { audio: 2, video: 3 }, coveredUntil: coveredUntil[0] });
    const rows = await liveRows(h, callId);
    expect(rows.map((row) => [row.leaseAudio, row.leaseVideo])).toEqual([[3, 3], [3, 3], [3, 3], [3, 0]]);
    expect(rows.slice(0, 3).map((row) => row.leaseCoveredUntil)).toEqual(coveredUntil);
  });

  it('changes nothing with the flag off', async () => {
    const h = await setup({ enabled: false });
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const other = await h.connect();
    const configEvent = waitForEvent(other, 'call:config');
    await h.resume(other, alice.id, alice.sessionToken);
    const config = await configEvent;

    expect(config).not.toHaveProperty('groups');
    const p = { callId: newCallId(), roomId, kind: 'voice', device: alice.device };
    expect((await errorOf(alice.client, 'group-call:start', p)).code).toBe('groupCall.disabled');
    for (const [event, payload] of [
      ['group-call:join', { callId: p.callId, device: alice.device }],
      ['group-call:decline', { callId: p.callId }],
      ['group-call:leave', { callId: p.callId }],
      ['group-call:heartbeat', { callId: p.callId, device: alice.device }],
    ] as const) {
      expect((await errorOf(alice.client, event, payload)).code).toBe('groupCall.disabled');
    }
    expect(await stateOf(alice)).toBeNull();
    expect(await h.groupCallRepository.findLiveByRoom(roomId)).toBeNull();
  });

  it('announces groups in the call config when the flag is on', async () => {
    const h = await setup();
    const alice = await h.createAccount('Alice');
    const client = await h.connect();
    const config = waitForEvent(client, 'call:config');
    await h.resume(client, alice.user.id, alice.sessionToken);
    expect(await config).toEqual({ enabled: true, relayAvailable: false, degrade: 'none', groups: true });
  });
});
