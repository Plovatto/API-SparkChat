import { randomBytes } from 'node:crypto';
import { expect, vi } from 'vitest';
import type { ScheduleTimer } from '@/lib/keyed-timers.js';
import type { TurnProvider } from '@/modules/calls/index.js';
import { DIRECT_RETURN_DELAY_MS } from '@/modules/group-calls/group-call.types.js';
import type { GroupCallStatePayload } from '@/modules/group-calls/index.js';
import { settle, startSocketHarness, waitForEvent, type TestClient } from './socket-harness.js';

export type Harness = Awaited<ReturnType<typeof startSocketHarness>>;

export interface ErrorEvent {
  code: string;
  event?: string;
  clientTempId?: string;
  params?: Record<string, string | number>;
}

export interface Member {
  id: string;
  sessionToken: string;
  client: TestClient;
  device: string;
}

export const GB = 1e9;
export const ENVELOPE = 'opaque-envelope';
export const START = Date.UTC(2026, 5, 15, 12, 0, 0);
export const clock = { now: START };
let measured = 0;
let meterFailing = false;
let harness: Harness | null = null;

export async function closeScenario(): Promise<void> {
  await harness?.close();
  harness = null;
}

export function newCallId(): string {
  return randomBytes(16).toString('base64url');
}

export function newDevice(): string {
  return randomBytes(16).toString('base64url');
}

export async function setup(options: { enabled?: boolean; withoutMedia?: boolean; turnProvider?: TurnProvider; schedule?: ScheduleTimer } = {}): Promise<Harness> {
  clock.now = START;
  measured = 0;
  meterFailing = false;
  const h = await startSocketHarness({
    calls: { now: () => clock.now, measuredBytes: readMeter, ...(options.turnProvider ? { turnProvider: options.turnProvider } : {}), ...(options.schedule ? { schedule: options.schedule } : {}) },
    groups: { enabled: options.enabled ?? true, ...(options.withoutMedia ? { withoutMedia: true } : {}) },
  });
  harness = h;
  return h;
}

export function media(h: Harness) {
  if (!h.groupMedia) {
    throw new Error('group media is off');
  }
  return h.groupMedia;
}

export async function member(h: Harness, nickname: string): Promise<Member> {
  const account = await h.createAccount(nickname);
  return { id: account.user.id, sessionToken: account.sessionToken, client: await h.connectAs(account), device: newDevice() };
}

export async function tab(h: Harness, user: Member): Promise<TestClient> {
  return h.connectAs({ user: { id: user.id }, sessionToken: user.sessionToken });
}

export async function groupOf(h: Harness, admin: Member, others: Member[]): Promise<string> {
  const room = await h.roomService.createGroupRoom(admin.id);
  for (const other of others) {
    await h.joinGroup(room.id, other.id);
  }
  return room.id;
}

export function errorOf(client: TestClient, event: string, payload: unknown): Promise<ErrorEvent> {
  const error = waitForEvent<ErrorEvent>(client, 'error', (received) => received.event === event);
  client.emit(event, payload);
  return error;
}

export function stateWith(client: TestClient, predicate: (state: GroupCallStatePayload) => boolean): Promise<GroupCallStatePayload> {
  return waitForEvent<GroupCallStatePayload | null>(client, 'group-call:state', (state) => state !== null && predicate(state)) as Promise<GroupCallStatePayload>;
}

export async function start(starter: Member, roomId: string): Promise<string> {
  const callId = newCallId();
  const state = stateWith(starter.client, (received) => received.callId === callId);
  starter.client.emit('group-call:start', { callId, roomId, kind: 'video', device: starter.device });
  await state;
  return callId;
}

export function join(user: Member, callId: string, client: TestClient = user.client, device: string = user.device): Promise<GroupCallStatePayload> {
  const state = stateWith(client, (received) => received.callId === callId && received.participants.some((participant) => participant.userId === user.id));
  clock.now += 1;
  client.emit('group-call:join', { callId, device });
  return state;
}

export async function stateOf(user: Member): Promise<GroupCallStatePayload | null> {
  const state = waitForEvent<GroupCallStatePayload | null>(user.client, 'group-call:state');
  user.client.emit('group-call:sync', { device: user.device });
  return state;
}

export function ids(state: GroupCallStatePayload | null): string[] {
  return state?.participants.map((participant) => participant.userId) ?? [];
}

function readMeter(): number {
  if (meterFailing) {
    throw new Error('meter down');
  }
  return measured;
}

export function meterDown(): void {
  meterFailing = true;
}

export async function meterAt(h: Harness, bytes: number, advanceMs = 61_000): Promise<void> {
  meterFailing = false;
  measured = bytes;
  clock.now += advanceMs;
  h.callBudget.invalidate();
  await h.callBudget.snapshot();
}

export async function liveRows(h: Harness, callId: string) {
  return h.groupCallRepository.activeParticipants(callId);
}

export async function directCall(options: { turn?: TurnProvider; schedule?: ScheduleTimer } = {}) {
  const h = await setup({ ...(options.turn ? { turnProvider: options.turn } : {}), ...(options.schedule ? { schedule: options.schedule } : {}) });
  const alice = await member(h, 'Alice');
  const bob = await member(h, 'Bobby');
  const carol = await member(h, 'Carol');
  const dave = await member(h, 'Daveo');
  const roomId = await groupOf(h, alice, [bob, carol]);
  const callId = await start(alice, roomId);
  await join(bob, callId);
  return { h, alice, bob, carol, dave, roomId, callId };
}

export async function sfuCall(options: { turn?: TurnProvider; schedule?: ScheduleTimer } = {}) {
  const scenario = await directCall(options);
  const state = await join(scenario.carol, scenario.callId);
  expect(state.topology).toBe('sfu');
  return scenario;
}

export async function leave(user: Member, callId: string): Promise<void> {
  const left = waitForEvent(user.client, 'group-call:left');
  user.client.emit('group-call:leave', { callId });
  await left;
  await settle();
}

export async function migrating(options: { turn?: TurnProvider } = {}) {
  const scenario = await sfuCall(options);
  await leave(scenario.carol, scenario.callId);
  const state = stateWith(scenario.alice.client, (received) => received.topology === 'to-direct');
  clock.now += DIRECT_RETURN_DELAY_MS;
  await scenario.h.groupCallService.runMaintenance();
  const epoch = (await state).epoch;
  return { ...scenario, epoch };
}

export async function ready(h: Harness, user: Member, callId: string, topology: 'direct' | 'sfu'): Promise<void> {
  const beat = vi.spyOn(h.groupCallRepository, 'touchHeartbeat');
  user.client.emit('group-call:topology-ready', { callId, topology });
  user.client.emit('group-call:heartbeat', { callId, device: user.device });
  await vi.waitFor(() => expect(beat).toHaveBeenCalled());
  beat.mockRestore();
}

export async function beat(h: Harness, user: Member, callId: string, relayed?: boolean): Promise<void> {
  const touched = vi.spyOn(h.groupCallRepository, 'touchHeartbeat');
  user.client.emit('group-call:heartbeat', { callId, device: user.device, ...(relayed === undefined ? {} : { relayed }) });
  await vi.waitFor(() => expect(touched).toHaveBeenCalled());
  touched.mockRestore();
  await settle();
}

export async function privateRoom(h: Harness, first: Member, second: Member): Promise<string> {
  const room = await h.roomService.createPrivateRoom(first.id, second.id);
  await h.roomService.makeVisibleForAll(room, new Date(clock.now).toISOString());
  return room.id;
}

async function oneToOneBeat(user: Member, callId: string, groups: boolean): Promise<void> {
  user.client.emit('call:heartbeat', { callId, device: user.device, ...(groups ? { groups: true } : {}) });
  const synced = waitForEvent(user.client, 'call:state');
  user.client.emit('call:sync', { callId, device: user.device });
  await synced;
}

export async function oneToOne(caller: Member, callee: Member, roomId: string, groups = { caller: true, callee: true }): Promise<string> {
  const callId = newCallId();
  const incoming = waitForEvent(callee.client, 'call:incoming');
  caller.client.emit('call:start', { callId, roomId, kind: 'video', envelope: ENVELOPE, device: caller.device });
  await incoming;
  const accepted = waitForEvent(caller.client, 'call:accepted');
  callee.client.emit('call:accept', { callId, envelope: ENVELOPE, device: callee.device });
  await accepted;
  await oneToOneBeat(caller, callId, groups.caller);
  await oneToOneBeat(callee, callId, groups.callee);
  return callId;
}
