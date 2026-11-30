import { randomBytes } from 'node:crypto';
import type { TurnProvider } from '@/modules/calls/index.js';
import type { GroupCallStatePayload } from '@/modules/group-calls/index.js';
import { startSocketHarness, waitForEvent, type TestClient } from './socket-harness.js';

export type Harness = Awaited<ReturnType<typeof startSocketHarness>>;

export interface ErrorEvent {
  code: string;
  event?: string;
  params?: Record<string, string | number>;
}

export interface Member {
  id: string;
  sessionToken: string;
  client: TestClient;
  device: string;
}

export const GB = 1e9;
export const START = Date.UTC(2026, 5, 15, 12, 0, 0);
export const clock = { now: START };
let measured = 0;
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

export async function setup(options: { enabled?: boolean; turnProvider?: TurnProvider } = {}): Promise<Harness> {
  clock.now = START;
  measured = 0;
  const h = await startSocketHarness({
    calls: { now: () => clock.now, measuredBytes: () => measured, ...(options.turnProvider ? { turnProvider: options.turnProvider } : {}) },
    groups: { enabled: options.enabled ?? true },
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

export async function meterAt(h: Harness, bytes: number, advanceMs = 61_000): Promise<void> {
  measured = bytes;
  clock.now += advanceMs;
  h.callBudget.invalidate();
  await h.callBudget.snapshot();
}

export async function liveRows(h: Harness, callId: string) {
  return h.groupCallRepository.activeParticipants(callId);
}
