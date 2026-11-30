import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listSocketEvents } from '@/docs/socket-registry.js';
import { groupCallParticipants } from '@/database/schema.js';
import { MONTHLY_MEDIA_SECONDS_PER_USER, DAILY_MEDIA_SECONDS_PER_USER } from '@/modules/calls/call-budget.js';
import { SIGNAL_QUEUE_TTL_MS, SIGNAL_STALE_MS } from '@/modules/calls/call.signal-queue.js';
import { MAX_CALL_DURATION_MS, MAX_ENVELOPE_LENGTH } from '@/modules/calls/call.types.js';
import { STUN_ONLY_SERVERS } from '@/modules/calls/turn-credentials.js';
import { GroupKeyStore } from '@/modules/group-calls/group-call.key-store.js';
import { MAX_KEY_ENVELOPE_LENGTH, MIGRATION_TIMEOUT_MS, DIRECT_RETURN_DELAY_MS } from '@/modules/group-calls/group-call.types.js';
import { HARD_STOP_BYTES } from '@/modules/realtime-quota/index.js';
import { DEFAULT_SOCKET_EVENT_BUDGETS } from '@/sockets/socket-rate-limit.js';
import { fakeTurn, type FakeTurn } from './support/fake-turn.js';
import {
  clock,
  closeScenario,
  errorOf,
  groupOf,
  join,
  liveRows,
  media,
  member,
  meterAt,
  newDevice,
  setup,
  start,
  stateOf,
  stateWith,
  tab,
  type Harness,
  type Member,
} from './support/group-call-scenario.js';
import { collectEvents, settle, waitForEvent, type TestClient } from './support/socket-harness.js';

interface IceResult {
  callId: string;
  iceServers: { urls: string[]; username?: string; credential?: string }[];
  expiresAt: string;
  degrade: string;
}

const ICE_COOLDOWN_MS = 10_000;

afterEach(closeScenario);

async function directCall(options: { turn?: FakeTurn } = {}) {
  const h = await setup(options.turn ? { turnProvider: options.turn } : {});
  const alice = await member(h, 'Alice');
  const bob = await member(h, 'Bobby');
  const carol = await member(h, 'Carol');
  const dave = await member(h, 'Daveo');
  const roomId = await groupOf(h, alice, [bob, carol]);
  const callId = await start(alice, roomId);
  await join(bob, callId);
  return { h, alice, bob, carol, dave, roomId, callId };
}

async function sfuCall(options: { turn?: FakeTurn } = {}) {
  const scenario = await directCall(options);
  const state = await join(scenario.carol, scenario.callId);
  expect(state.topology).toBe('sfu');
  return scenario;
}

async function leave(user: Member, callId: string): Promise<void> {
  const left = waitForEvent(user.client, 'group-call:left');
  user.client.emit('group-call:leave', { callId });
  await left;
  await settle();
}

async function migrating(options: { turn?: FakeTurn } = {}) {
  const scenario = await sfuCall(options);
  await leave(scenario.carol, scenario.callId);
  const state = stateWith(scenario.alice.client, (received) => received.topology === 'to-direct');
  clock.now += DIRECT_RETURN_DELAY_MS;
  await scenario.h.groupCallService.runMaintenance();
  const epoch = (await state).epoch;
  return { ...scenario, epoch };
}

async function epochOf(h: Harness, callId: string): Promise<number> {
  const call = await h.groupCallRepository.findById(callId);
  if (!call) {
    throw new Error('call not found');
  }
  return call.epoch;
}

async function rowOf(h: Harness, callId: string, user: Member) {
  const [row] = await h.db
    .select()
    .from(groupCallParticipants)
    .where(and(eq(groupCallParticipants.callId, callId), eq(groupCallParticipants.userId, user.id)));
  if (!row) {
    throw new Error('participant not found');
  }
  return row;
}

function iceServers(client: TestClient, callId: string): Promise<IceResult> {
  const result = waitForEvent<IceResult>(client, 'group-call:ice-servers-result');
  client.emit('group-call:ice-servers', { callId });
  return result;
}

async function ready(h: Harness, user: Member, callId: string, topology: 'direct' | 'sfu'): Promise<void> {
  const beat = vi.spyOn(h.groupCallRepository, 'touchHeartbeat');
  user.client.emit('group-call:topology-ready', { callId, topology });
  user.client.emit('group-call:heartbeat', { callId, device: user.device });
  await vi.waitFor(() => expect(beat).toHaveBeenCalled());
  beat.mockRestore();
}

async function beat(h: Harness, user: Member, callId: string, relayed?: boolean): Promise<void> {
  const touched = vi.spyOn(h.groupCallRepository, 'touchHeartbeat');
  user.client.emit('group-call:heartbeat', { callId, device: user.device, ...(relayed === undefined ? {} : { relayed }) });
  await vi.waitFor(() => expect(touched).toHaveBeenCalled());
  touched.mockRestore();
  await settle();
}

async function goOffline(user: Member): Promise<void> {
  user.client.disconnect();
  await settle();
}

async function sendKey(sender: Member, callId: string, epoch: number, recipients: Member[], envelope: string): Promise<void> {
  const stored = vi.spyOn(GroupKeyStore.prototype, 'remember');
  sender.client.emit('group-call:keys', { callId, epoch, envelopes: recipients.map((recipient) => ({ to: recipient.id, envelope })) });
  await vi.waitFor(() => expect(stored).toHaveBeenCalledTimes(recipients.length));
  stored.mockRestore();
  await settle();
}

async function returnBy(h: Harness, user: Member, device: string = user.device) {
  const client = await tab(h, user);
  const keys = collectEvents(client, 'group-call:keys');
  const signals = collectEvents(client, 'group-call:signal');
  const state = waitForEvent(client, 'group-call:state');
  client.emit('group-call:sync', { device });
  await state;
  return { client, keys, signals };
}

describe('group call direct signalling', () => {
  it('relays direct signalling only between the two live participants in direct topology', async () => {
    const { h, alice, bob, carol, callId } = await directCall();
    const bobTab = await tab(h, bob);
    const onBobTab = collectEvents(bobTab, 'group-call:signal');
    const onCarol = collectEvents(carol.client, 'group-call:signal');

    const received = waitForEvent(bob.client, 'group-call:signal');
    alice.client.emit('group-call:signal', { callId, to: bob.id, envelope: 'e' });
    expect(await received).toEqual({ callId, from: alice.id, envelope: 'e' });

    for (const to of [carol.id, alice.id]) {
      expect((await errorOf(alice.client, 'group-call:signal', { callId, to, envelope: 'e' })).code).toBe('groupCall.notParticipant');
    }
    expect((await errorOf(carol.client, 'group-call:signal', { callId, to: bob.id, envelope: 'x' })).code).toBe('groupCall.notParticipant');
    expect((await errorOf(bobTab, 'group-call:signal', { callId, to: alice.id, envelope: 'x' })).code).toBe('groupCall.notParticipant');
    await settle();
    expect(onBobTab).toHaveLength(0);
    expect(onCarol).toHaveLength(0);
  });

  it('refuses direct signalling in sfu topology', async () => {
    const { alice, bob, callId } = await sfuCall();
    const onBob = collectEvents(bob.client, 'group-call:signal');
    expect((await errorOf(alice.client, 'group-call:signal', { callId, to: bob.id, envelope: 'e' })).code).toBe('groupCall.invalidState');
    await settle();
    expect(onBob).toHaveLength(0);
  });

  it('allows direct signalling while migrating back to direct', async () => {
    const { alice, bob, callId } = await migrating();
    const received = waitForEvent(bob.client, 'group-call:signal');
    alice.client.emit('group-call:signal', { callId, to: bob.id, envelope: 'back' });
    expect(await received).toEqual({ callId, from: alice.id, envelope: 'back' });
  });

  it('queues signals for an offline peer and delivers them when the same device resumes', async () => {
    const { h, alice, bob, callId } = await directCall();
    bob.client.disconnect();
    await settle();
    alice.client.emit('group-call:signal', { callId, to: bob.id, envelope: 'queued' });
    await settle();

    const returned = await tab(h, bob);
    const signals = collectEvents(returned, 'group-call:signal');
    returned.emit('group-call:sync', { device: bob.device });
    await vi.waitFor(() => expect(signals).toEqual([{ callId, from: alice.id, envelope: 'queued' }]));
  });

  it('keeps a copy for a silent peer until its next heartbeat', async () => {
    const { h, alice, bob, callId } = await directCall();
    clock.now += SIGNAL_STALE_MS;
    const first = waitForEvent(bob.client, 'group-call:signal');
    alice.client.emit('group-call:signal', { callId, to: bob.id, envelope: 'stale' });
    await first;
    bob.client.disconnect();
    await settle();

    const returned = await tab(h, bob);
    const replayed = waitForEvent(returned, 'group-call:signal');
    returned.emit('group-call:heartbeat', { callId, device: bob.device });
    expect(await replayed).toEqual({ callId, from: alice.id, envelope: 'stale' });
  });

  it('forgets queued signals after the ttl and after a membership change', async () => {
    const { h, alice, bob, carol, callId } = await directCall();
    bob.client.disconnect();
    await settle();
    alice.client.emit('group-call:signal', { callId, to: bob.id, envelope: 'old' });
    await settle();
    clock.now += SIGNAL_QUEUE_TTL_MS;
    const late = await tab(h, bob);
    const lateSignals = collectEvents(late, 'group-call:signal');
    late.emit('group-call:sync', { device: bob.device });
    await settle();
    expect(lateSignals).toHaveLength(0);

    late.disconnect();
    await settle();
    alice.client.emit('group-call:signal', { callId, to: bob.id, envelope: 'before-sfu' });
    await settle();
    await join(carol, callId);
    const again = await tab(h, bob);
    const againSignals = collectEvents(again, 'group-call:signal');
    again.emit('group-call:sync', { device: bob.device });
    await settle();
    expect(againSignals).toHaveLength(0);
  });

  it('refuses oversized envelopes and limits signals per call', async () => {
    const { alice, bob, callId } = await directCall();
    const huge = { callId, to: bob.id, envelope: 'a'.repeat(MAX_ENVELOPE_LENGTH + 1) };
    expect((await errorOf(alice.client, 'group-call:signal', huge)).code).toBe('call.signalTooLarge');

    const received = collectEvents(bob.client, 'group-call:signal');
    const limited = waitForEvent<{ code: string }>(alice.client, 'error');
    for (let index = 0; index < 61; index += 1) {
      alice.client.emit('group-call:signal', { callId, to: bob.id, envelope: String(index) });
    }
    expect((await limited).code).toBe('call.rateLimited');
    await vi.waitFor(() => expect(received).toHaveLength(60));
  });
});

describe('group call key relay', () => {
  it('delivers each key envelope only to the bound socket of its recipient', async () => {
    const { h, alice, bob, carol, callId } = await sfuCall();
    const bobOtherTab = await tab(h, bob);
    const onBobOtherTab = collectEvents(bobOtherTab, 'group-call:keys');
    const onBob = collectEvents(bob.client, 'group-call:keys');
    const onCarol = collectEvents(carol.client, 'group-call:keys');
    const onAlice = collectEvents(alice.client, 'group-call:keys');
    const epoch = await epochOf(h, callId);

    alice.client.emit('group-call:keys', { callId, epoch, envelopes: [{ to: bob.id, envelope: 'for-bob' }, { to: carol.id, envelope: 'for-carol' }] });
    await vi.waitFor(() => expect(onCarol).toHaveLength(1));
    await settle();

    expect(onBob).toEqual([{ callId, epoch, from: alice.id, envelope: 'for-bob' }]);
    expect(onCarol).toEqual([{ callId, epoch, from: alice.id, envelope: 'for-carol' }]);
    expect(onBobOtherTab).toHaveLength(0);
    expect(onAlice).toHaveLength(0);
  });

  it('delivers nothing to a recipient whose bound socket is gone', async () => {
    const { h, alice, bob, carol, callId } = await sfuCall();
    bob.client.disconnect();
    await settle();
    const other = await tab(h, bob);
    const onOther = collectEvents(other, 'group-call:keys');
    const onCarol = collectEvents(carol.client, 'group-call:keys');
    const epoch = await epochOf(h, callId);

    alice.client.emit('group-call:keys', { callId, epoch, envelopes: [{ to: bob.id, envelope: 'b' }, { to: carol.id, envelope: 'c' }] });
    await vi.waitFor(() => expect(onCarol).toHaveLength(1));
    await settle();
    expect(onOther).toHaveLength(0);
  });

  it('refuses keys for a stale epoch, for a departed participant and from a non participant', async () => {
    const { h, alice, bob, carol, dave, callId } = await sfuCall();
    const epoch = await epochOf(h, callId);
    const p = { callId, epoch, envelopes: [{ to: bob.id, envelope: 'k' }] };
    const onBob = collectEvents(bob.client, 'group-call:keys');
    const onCarol = collectEvents(carol.client, 'group-call:keys');

    expect((await errorOf(alice.client, 'group-call:keys', { ...p, epoch: epoch - 1 })).code).toBe('groupCall.staleEpoch');
    expect((await errorOf(alice.client, 'group-call:keys', { ...p, epoch: epoch + 1 })).code).toBe('groupCall.staleEpoch');
    expect((await errorOf(dave.client, 'group-call:keys', p)).code).toBe('groupCall.notParticipant');
    await settle();
    expect(onBob).toHaveLength(0);

    const fourth = await member(h, 'Erinn');
    await h.joinGroup((await h.groupCallRepository.findById(callId))?.roomId ?? '', fourth.id);
    await join(fourth, callId);
    await leave(carol, callId);
    const current = await epochOf(h, callId);
    const toDeparted = { callId, epoch: current, envelopes: [{ to: bob.id, envelope: 'k' }, { to: carol.id, envelope: 'k' }] };
    expect((await errorOf(alice.client, 'group-call:keys', toDeparted)).code).toBe('groupCall.notParticipant');
    expect((await errorOf(carol.client, 'group-call:keys', { ...p, epoch: current })).code).toBe('groupCall.notParticipant');
    await settle();
    expect(onBob).toHaveLength(0);
    expect(onCarol).toHaveLength(0);
  });

  it('refuses keys to the sender, from an unbound tab and with a malformed recipient list', async () => {
    const { h, alice, bob, callId } = await sfuCall();
    const epoch = await epochOf(h, callId);
    const envelope = { to: bob.id, envelope: 'k' };
    const onBob = collectEvents(bob.client, 'group-call:keys');
    const aliceTab = await tab(h, alice);

    expect((await errorOf(alice.client, 'group-call:keys', { callId, epoch, envelopes: [envelope, { to: alice.id, envelope: 'k' }] })).code).toBe('groupCall.notParticipant');
    expect((await errorOf(aliceTab, 'group-call:keys', { callId, epoch, envelopes: [envelope] })).code).toBe('groupCall.notParticipant');
    const eight = Array.from({ length: 8 }, (_, index) => ({ to: `user-${index}`, envelope: 'k' }));
    for (const envelopes of [[], [envelope, envelope], eight, [{ to: bob.id, envelope: '' }]]) {
      expect((await errorOf(alice.client, 'group-call:keys', { callId, epoch, envelopes })).code).toMatch(/^validation\./);
    }
    const huge = { callId, epoch, envelopes: [{ to: bob.id, envelope: 'a'.repeat(MAX_KEY_ENVELOPE_LENGTH + 1) }] };
    expect((await errorOf(alice.client, 'group-call:keys', huge)).code).toBe('call.signalTooLarge');
    await settle();
    expect(onBob).toHaveLength(0);

    const received = waitForEvent(bob.client, 'group-call:keys');
    alice.client.emit('group-call:keys', { callId, epoch, envelopes: [{ to: bob.id, envelope: 'a'.repeat(MAX_KEY_ENVELOPE_LENGTH) }] });
    await received;
  });

  it('refuses keys in direct topology and relays them while migrating', async () => {
    const direct = await directCall();
    const directEpoch = await epochOf(direct.h, direct.callId);
    const p = { callId: direct.callId, epoch: directEpoch, envelopes: [{ to: direct.bob.id, envelope: 'k' }] };
    expect((await errorOf(direct.alice.client, 'group-call:keys', p)).code).toBe('groupCall.invalidState');
    await closeScenario();

    const { alice, bob, callId, epoch } = await migrating();
    const received = waitForEvent(bob.client, 'group-call:keys');
    alice.client.emit('group-call:keys', { callId, epoch, envelopes: [{ to: bob.id, envelope: 'k' }] });
    expect(await received).toEqual({ callId, epoch, from: alice.id, envelope: 'k' });
  });

  it('cuts a removed room member off from relays before the removal hook runs', async () => {
    const { h, alice, bob, carol, roomId, callId } = await sfuCall();
    const epoch = await epochOf(h, callId);
    await h.roomService.removeMember(roomId, alice.id, bob.id);
    const onBob = collectEvents(bob.client, 'group-call:keys');
    const onCarol = collectEvents(carol.client, 'group-call:keys');

    const toRemoved = { callId, epoch, envelopes: [{ to: bob.id, envelope: 'k' }] };
    expect((await errorOf(alice.client, 'group-call:keys', toRemoved)).code).toBe('groupCall.notParticipant');
    const fromRemoved = { callId, epoch, envelopes: [{ to: carol.id, envelope: 'k' }] };
    expect((await errorOf(bob.client, 'group-call:keys', fromRemoved)).code).toBe('groupCall.notParticipant');
    expect((await errorOf(bob.client, 'group-call:topology-ready', { callId, topology: 'sfu' })).code).toBe('groupCall.notParticipant');
    await settle();
    expect(onBob).toHaveLength(0);
    expect(onCarol).toHaveLength(0);
  });
});

describe('group call key replay', () => {
  it('replays the latest envelope of each sender when the same device resumes by sync', async () => {
    const { h, alice, bob, carol, callId } = await sfuCall();
    const epoch = await epochOf(h, callId);
    await goOffline(bob);
    await sendKey(alice, callId, epoch, [bob], 'old');
    await sendKey(alice, callId, epoch, [bob], 'new');
    await sendKey(carol, callId, epoch, [bob], 'from-carol');
    const onAlice = collectEvents(alice.client, 'group-call:keys');

    const expected = [
      { callId, epoch, from: alice.id, envelope: 'new' },
      { callId, epoch, from: carol.id, envelope: 'from-carol' },
    ];
    const returned = await returnBy(h, bob);
    expect(returned.keys).toEqual(expected);

    returned.client.disconnect();
    await settle();
    expect((await returnBy(h, bob)).keys).toEqual(expected);
    expect(onAlice).toHaveLength(0);
  });

  it('replays an envelope sent just before the socket dropped when a heartbeat resumes', async () => {
    const { h, alice, bob, callId } = await sfuCall();
    const epoch = await epochOf(h, callId);
    await sendKey(alice, callId, epoch, [bob], 'delivered');
    await goOffline(bob);

    const returned = await tab(h, bob);
    const replayed = waitForEvent(returned, 'group-call:keys');
    returned.emit('group-call:heartbeat', { callId, device: bob.device });
    expect(await replayed).toEqual({ callId, epoch, from: alice.id, envelope: 'delivered' });
  });

  it('replays to a recovered bound socket that asks for a sync', async () => {
    const { h, alice, bob, callId } = await sfuCall();
    const epoch = await epochOf(h, callId);
    await sendKey(alice, callId, epoch, [bob], 'again');
    const replayed = waitForEvent(bob.client, 'group-call:keys');
    bob.client.emit('group-call:sync', { device: bob.device });
    expect(await replayed).toEqual({ callId, epoch, from: alice.id, envelope: 'again' });
  });

  it('replays nothing to a device that does not own the participation', async () => {
    const { h, alice, bob, dave, callId } = await sfuCall();
    const epoch = await epochOf(h, callId);
    await goOffline(bob);
    await sendKey(alice, callId, epoch, [bob], 'secret');

    expect((await returnBy(h, bob, newDevice())).keys).toEqual([]);
    expect((await returnBy(h, dave)).keys).toEqual([]);
  });

  it('stores nothing from a refused message', async () => {
    const { h, alice, bob, dave, callId } = await sfuCall();
    const epoch = await epochOf(h, callId);
    await goOffline(bob);
    const envelopes = [
      { to: bob.id, envelope: 'k' },
      { to: dave.id, envelope: 'k' },
    ];
    expect((await errorOf(alice.client, 'group-call:keys', { callId, epoch, envelopes })).code).toBe('groupCall.notParticipant');

    expect((await returnBy(h, bob)).keys).toEqual([]);
  });

  it('forgets the envelopes when a join bumps the epoch', async () => {
    const { h, alice, bob, dave, roomId, callId } = await sfuCall();
    await goOffline(bob);
    await sendKey(alice, callId, await epochOf(h, callId), [bob], 'k');
    await h.joinGroup(roomId, dave.id);
    await join(dave, callId);

    expect((await returnBy(h, bob)).keys).toEqual([]);
  });

  it('never replays an envelope of an earlier epoch', async () => {
    const { h, alice, bob, callId } = await sfuCall();
    await goOffline(bob);
    await sendKey(alice, callId, await epochOf(h, callId), [bob], 'k');
    await h.groupCallRepository.bumpEpoch(callId);

    expect((await returnBy(h, bob)).keys).toEqual([]);
  });

  it('forgets the envelopes when a participant leaves', async () => {
    const { h, alice, bob, carol, callId } = await sfuCall();
    await goOffline(bob);
    await sendKey(alice, callId, await epochOf(h, callId), [bob], 'k');
    await leave(carol, callId);

    expect((await returnBy(h, bob)).keys).toEqual([]);
  });

  it('forgets the envelopes when a participant is removed from the room', async () => {
    const { h, alice, bob, carol, roomId, callId } = await sfuCall();
    await goOffline(bob);
    await sendKey(carol, callId, await epochOf(h, callId), [bob], 'k');
    await h.roomService.removeMember(roomId, alice.id, carol.id);
    await h.groupCallService.onRoomMemberRemoved(roomId, carol.id);

    expect((await returnBy(h, bob)).keys).toEqual([]);
  });

  it('replays nothing to or from a removed member before the removal hook runs', async () => {
    const { h, alice, bob, carol, roomId, callId } = await sfuCall();
    const epoch = await epochOf(h, callId);
    await goOffline(bob);
    await goOffline(carol);
    await sendKey(alice, callId, epoch, [bob, carol], 'from-alice');
    const bobBack = await returnBy(h, bob);
    expect(bobBack.keys).toHaveLength(1);
    bobBack.client.disconnect();
    await settle();

    await h.roomService.removeMember(roomId, alice.id, bob.id);
    expect((await returnBy(h, bob)).keys).toEqual([]);

    const carolBack = await returnBy(h, carol);
    expect(carolBack.keys).toHaveLength(1);
    carolBack.client.disconnect();
    await settle();
    await h.roomService.leaveGroup(roomId, alice.id);
    expect((await returnBy(h, carol)).keys).toEqual([]);
  });

  it('forgets the envelopes when a device takes the participation over', async () => {
    const { h, alice, bob, carol, callId } = await sfuCall();
    await goOffline(bob);
    await sendKey(alice, callId, await epochOf(h, callId), [bob], 'k');
    const other = await tab(h, bob);
    const onOther = collectEvents(other, 'group-call:keys');
    const device = newDevice();
    await join(bob, callId, other, device);
    other.disconnect();
    await settle();
    expect((await returnBy(h, bob, device)).keys).toEqual([]);
    expect(onOther).toHaveLength(0);

    await goOffline(carol);
    await sendKey(alice, callId, await epochOf(h, callId), [carol], 'k2');
    await join(alice, callId, await tab(h, alice), newDevice());
    expect((await returnBy(h, carol)).keys).toEqual([]);
  });

  it('forgets the envelopes once the call returns to direct', async () => {
    const { h, alice, bob, callId, epoch } = await migrating();
    await sendKey(alice, callId, epoch, [bob], 'k');
    await ready(h, alice, callId, 'direct');
    const direct = stateWith(alice.client, (state) => state.topology === 'direct');
    bob.client.emit('group-call:topology-ready', { callId, topology: 'direct' });
    await direct;
    await goOffline(bob);

    expect((await returnBy(h, bob)).keys).toEqual([]);
  });

  it('forgets the envelopes when the call ends', async () => {
    const { h, alice, bob, callId } = await sfuCall();
    const epoch = await epochOf(h, callId);
    const remember = vi.spyOn(GroupKeyStore.prototype, 'remember');
    alice.client.emit('group-call:keys', { callId, epoch, envelopes: [{ to: bob.id, envelope: 'k' }] });
    await vi.waitFor(() => expect(remember).toHaveBeenCalled());
    const store = remember.mock.contexts[0] as GroupKeyStore;
    remember.mockRestore();
    const bobId = (await rowOf(h, callId, bob)).id;
    expect(store.latestFor(callId, bobId, epoch)).toHaveLength(1);

    clock.now += MAX_CALL_DURATION_MS;
    await h.groupCallService.runMaintenance();

    expect((await h.groupCallRepository.findById(callId))?.state).toBe('ended');
    expect(store.latestFor(callId, bobId, epoch)).toEqual([]);
  });
});

describe('group call queued signal cleanup', () => {
  it('drops the queued copy on a heartbeat from the bound socket', async () => {
    const { h, alice, bob, callId } = await directCall();
    clock.now += SIGNAL_STALE_MS;
    const first = waitForEvent(bob.client, 'group-call:signal');
    alice.client.emit('group-call:signal', { callId, to: bob.id, envelope: 'stale' });
    await first;
    await beat(h, bob, callId);
    await goOffline(bob);

    expect((await returnBy(h, bob)).signals).toEqual([]);
  });

  it('drops queued signals when a device takes the participation over', async () => {
    const { h, alice, bob, callId } = await directCall();
    await goOffline(bob);
    alice.client.emit('group-call:signal', { callId, to: bob.id, envelope: 'for-old-device' });
    await settle();
    const other = await tab(h, bob);
    const device = newDevice();
    await join(bob, callId, other, device);
    other.disconnect();
    await settle();

    expect((await returnBy(h, bob, device)).signals).toEqual([]);
  });
});

describe('group call topology readiness', () => {
  it('returns to direct only after both report direct ready and then closes the sfu', async () => {
    const { h, alice, bob, callId } = await migrating();
    await ready(h, alice, callId, 'direct');
    expect((await h.groupCallRepository.findById(callId))?.topology).toBe('to-direct');
    expect(media(h).closedCalls).toEqual([]);

    const direct = stateWith(alice.client, (state) => state.topology === 'direct');
    bob.client.emit('group-call:topology-ready', { callId, topology: 'direct' });
    await direct;

    expect(media(h).closedCalls).toEqual([callId]);
    expect((await liveRows(h, callId)).map((row) => row.leaseExpiresAt)).toEqual([null, null]);
  });

  it('ignores readiness from someone outside the call', async () => {
    const { h, alice, carol, dave, callId } = await migrating();
    await ready(h, alice, callId, 'direct');
    for (const outsider of [carol, dave]) {
      expect((await errorOf(outsider.client, 'group-call:topology-ready', { callId, topology: 'direct' })).code).toBe('groupCall.notParticipant');
    }
    expect((await h.groupCallRepository.findById(callId))?.topology).toBe('to-direct');
    expect(media(h).closedCalls).toEqual([]);
  });
});

describe('group call turn credentials', () => {
  it('gives turn only in direct topology and counts it against the 1:1 relay limit', async () => {
    const turn = fakeTurn();
    const { h, alice, callId } = await directCall({ turn });

    const result = await iceServers(alice.client, callId);
    expect(result).toEqual({
      callId,
      iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }, { urls: ['turn:turn.cloudflare.com:3478'], username: 'turn-user-1', credential: 'secret-1' }],
      expiresAt: new Date(clock.now + 3_600_000).toISOString(),
      degrade: 'none',
    });
    expect(turn.generateSpy).toHaveBeenCalledWith(3_600);
    expect(await rowOf(h, callId, alice)).toMatchObject({ turnUsername: 'turn-user-1', turnRevokedAt: null, relaySince: new Date(clock.now).toISOString() });

    expect(await h.callService.userRelayExhausted(alice.id)).toBe(false);
    clock.now += DAILY_MEDIA_SECONDS_PER_USER * 1000;
    expect(DAILY_MEDIA_SECONDS_PER_USER).toBeLessThan(MONTHLY_MEDIA_SECONDS_PER_USER);
    expect(await h.callService.userRelayExhausted(alice.id)).toBe(true);

    expect((await iceServers(alice.client, callId)).iceServers).toEqual(STUN_ONLY_SERVERS);
    expect(turn.generated).toBe(1);
  });

  it('returns stun only when 1:1 relay time already used up the limit', async () => {
    const turn = fakeTurn();
    const h = await setup({ turnProvider: turn });
    const alice = await member(h, 'Alice');
    const bob = await member(h, 'Bobby');
    const roomId = await groupOf(h, alice, [bob]);
    vi.spyOn(h.callRepository, 'relaySecondsForUser').mockResolvedValue(DAILY_MEDIA_SECONDS_PER_USER);
    const callId = await start(alice, roomId);
    await join(bob, callId);

    expect((await iceServers(alice.client, callId)).iceServers).toEqual(STUN_ONLY_SERVERS);
    expect(turn.generated).toBe(0);
  });

  it('returns stun only without a provider, past the hard stop and when generation fails', async () => {
    const plain = await directCall();
    expect((await iceServers(plain.alice.client, plain.callId)).iceServers).toEqual(STUN_ONLY_SERVERS);
    await closeScenario();

    const turn = fakeTurn();
    turn.failGenerate = true;
    const { h, alice, bob, callId } = await directCall({ turn });
    const release = vi.spyOn(h.callBudget, 'releaseRelay');
    expect((await iceServers(alice.client, callId)).iceServers).toEqual(STUN_ONLY_SERVERS);
    expect(release).toHaveBeenCalledTimes(1);

    turn.failGenerate = false;
    await meterAt(h, HARD_STOP_BYTES);
    expect((await iceServers(bob.client, callId)).iceServers).toEqual(STUN_ONLY_SERVERS);
    expect(turn.generated).toBe(0);
    expect((await rowOf(h, callId, bob)).turnUsername).toBeNull();
  });

  it('refuses turn alone, in sfu topology, to outsiders and unbound tabs, and during the cooldown', async () => {
    const turn = fakeTurn();
    const h = await setup({ turnProvider: turn });
    const alice = await member(h, 'Alice');
    const bob = await member(h, 'Bobby');
    const carol = await member(h, 'Carol');
    const roomId = await groupOf(h, alice, [bob, carol]);
    const callId = await start(alice, roomId);
    expect((await errorOf(alice.client, 'group-call:ice-servers', { callId })).code).toBe('groupCall.invalidState');

    await join(bob, callId);
    expect((await errorOf(carol.client, 'group-call:ice-servers', { callId })).code).toBe('groupCall.notParticipant');
    expect((await errorOf(await tab(h, bob), 'group-call:ice-servers', { callId })).code).toBe('groupCall.notParticipant');
    await iceServers(alice.client, callId);
    expect((await errorOf(alice.client, 'group-call:ice-servers', { callId })).code).toBe('call.rateLimited');

    await join(carol, callId);
    clock.now += ICE_COOLDOWN_MS;
    expect((await errorOf(alice.client, 'group-call:ice-servers', { callId })).code).toBe('groupCall.invalidState');
    expect(turn.generated).toBe(1);
  });

  it('replaces the previous credential of the participant', async () => {
    const turn = fakeTurn();
    const { h, alice, callId } = await directCall({ turn });
    await iceServers(alice.client, callId);
    const since = (await rowOf(h, callId, alice)).relaySince;
    clock.now += ICE_COOLDOWN_MS;
    await iceServers(alice.client, callId);

    expect(turn.revoked).toEqual(['turn-user-1']);
    expect(await rowOf(h, callId, alice)).toMatchObject({ turnUsername: 'turn-user-2', relaySince: since });
  });

  it('revokes a credential generated for someone who left in the meantime', async () => {
    const turn = fakeTurn();
    const { h, alice, bob, callId } = await directCall({ turn });
    let resume: () => void = () => undefined;
    turn.holdNextGenerate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const results = collectEvents(bob.client, 'group-call:ice-servers-result');
    const refused = errorOf(bob.client, 'group-call:ice-servers', { callId });
    await vi.waitFor(() => expect(turn.generateSpy).toHaveBeenCalled());
    await h.groupCallService.onRoomMemberRemoved((await h.groupCallRepository.findById(callId))?.roomId ?? '', bob.id);
    resume();

    expect((await refused).code).toBe('groupCall.notParticipant');
    expect(turn.revoked).toEqual(['turn-user-1']);
    expect(results).toHaveLength(0);
    expect((await rowOf(h, callId, bob)).turnUsername).toBeNull();
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id]);
  });

  it('revokes and closes the relay window on leave and on call end', async () => {
    const turn = fakeTurn();
    const { h, alice, bob, callId } = await directCall({ turn });
    await iceServers(alice.client, callId);
    await iceServers(bob.client, callId);

    clock.now += 5_000;
    await leave(bob, callId);
    expect(turn.revoked).toEqual(['turn-user-2']);
    expect(await rowOf(h, callId, bob)).toMatchObject({ turnUsername: null, turnRevokedAt: new Date(clock.now).toISOString(), relayMs: 5_000, relaySince: null });

    clock.now += 2_000;
    await leave(alice, callId);
    expect(turn.revoked).toEqual(['turn-user-2', 'turn-user-1']);
    expect(await rowOf(h, callId, alice)).toMatchObject({ turnUsername: null, relayMs: 7_000, relaySince: null });
  });

  it('retries a failed revocation of a departed participant and gives up only after the credential expired', async () => {
    const turn = fakeTurn();
    const { h, bob, alice, callId } = await directCall({ turn });
    await iceServers(alice.client, callId);
    await iceServers(bob.client, callId);
    turn.failRevoke = true;
    clock.now += 5_000;
    await leave(bob, callId);
    expect(await rowOf(h, callId, bob)).toMatchObject({ turnUsername: 'turn-user-2', turnRevokedAt: null });

    turn.failRevoke = false;
    clock.now += 2_000;
    await h.groupCallService.runMaintenance();
    expect(turn.revoked).toEqual(['turn-user-2']);
    expect(await rowOf(h, callId, bob)).toMatchObject({ turnUsername: null, turnRevokedAt: new Date(clock.now).toISOString(), relayMs: 5_000 });

    turn.failRevoke = true;
    await leave(alice, callId);
    clock.now += 3_600_000;
    await h.groupCallService.runMaintenance();
    expect((await rowOf(h, callId, alice)).turnUsername).toBe('turn-user-1');
    clock.now += 1;
    await h.groupCallService.runMaintenance();
    expect((await rowOf(h, callId, alice)).turnUsername).toBeNull();
    expect(turn.revoked).toEqual(['turn-user-2']);
  });

  it('revokes on a direct heartbeat and keeps a relayed one', async () => {
    const turn = fakeTurn();
    const { h, alice, callId } = await directCall({ turn });
    await iceServers(alice.client, callId);
    await beat(h, alice, callId, true);
    await beat(h, alice, callId);
    expect(turn.revoked).toEqual([]);

    clock.now += 4_000;
    await beat(h, alice, callId, false);
    expect(turn.revoked).toEqual(['turn-user-1']);
    expect(await rowOf(h, callId, alice)).toMatchObject({ turnUsername: null, relaySince: null, relayMs: 4_000, leftAt: null });
  });

  it('revokes the credential of the device that lost the participation', async () => {
    const turn = fakeTurn();
    const { h, bob, callId } = await directCall({ turn });
    await iceServers(bob.client, callId);
    const other = await tab(h, bob);
    await join(bob, callId, other, newDevice());

    expect(turn.revoked).toEqual(['turn-user-1']);
    expect((await rowOf(h, callId, bob)).turnUsername).toBeNull();
  });

  it('revokes the direct credential of whoever reports sfu ready', async () => {
    const turn = fakeTurn();
    const { h, alice, bob, carol, callId } = await directCall({ turn });
    await iceServers(alice.client, callId);
    await iceServers(bob.client, callId);
    await join(carol, callId);
    expect(turn.revoked).toEqual([]);

    await ready(h, alice, callId, 'sfu');
    expect(turn.revoked).toEqual(['turn-user-1']);
    expect((await rowOf(h, callId, bob)).turnUsername).toBe('turn-user-2');
  });

  it('revokes what is left once the migration timeout passed after entering the sfu', async () => {
    const turn = fakeTurn();
    const { h, alice, bob, carol, callId } = await directCall({ turn });
    await iceServers(alice.client, callId);
    await iceServers(bob.client, callId);
    await join(carol, callId);

    clock.now += MIGRATION_TIMEOUT_MS - 1;
    await h.groupCallService.runMaintenance();
    expect(turn.revoked).toEqual([]);

    turn.failRevoke = true;
    clock.now += 1;
    await h.groupCallService.runMaintenance();
    expect((await rowOf(h, callId, alice)).turnUsername).toBe('turn-user-1');

    turn.failRevoke = false;
    clock.now += 2_000;
    await h.groupCallService.runMaintenance();
    expect([...turn.revoked].sort()).toEqual(['turn-user-1', 'turn-user-2']);
    expect((await liveRows(h, callId)).map((row) => row.turnUsername)).toEqual([null, null, null]);
  });

  it('revokes credentials still held when the call leaves the sfu before the timeout', async () => {
    const turn = fakeTurn();
    const { h, alice, bob, carol, callId } = await directCall({ turn });
    await iceServers(alice.client, callId);
    await iceServers(bob.client, callId);
    await join(carol, callId);
    await leave(carol, callId);

    clock.now += DIRECT_RETURN_DELAY_MS;
    await h.groupCallService.runMaintenance();
    expect((await h.groupCallRepository.findById(callId))?.topology).toBe('to-direct');
    expect([...turn.revoked].sort()).toEqual(['turn-user-1', 'turn-user-2']);

    await iceServers(alice.client, callId);
    clock.now += MIGRATION_TIMEOUT_MS - DIRECT_RETURN_DELAY_MS;
    await h.groupCallService.runMaintenance();
    expect((await rowOf(h, callId, alice)).turnUsername).toBe('turn-user-3');
  });

  it('revokes every credential when the quota is exhausted', async () => {
    const turn = fakeTurn();
    const { h, alice, bob, callId } = await directCall({ turn });
    await iceServers(alice.client, callId);
    await iceServers(bob.client, callId);

    await meterAt(h, HARD_STOP_BYTES);
    await h.groupCallService.runMaintenance();

    expect([...turn.revoked].sort()).toEqual(['turn-user-1', 'turn-user-2']);
    expect((await liveRows(h, callId)).map((row) => [row.turnUsername, row.relaySince])).toEqual([[null, null], [null, null]]);
    expect((await stateOf(alice))?.callId).toBe(callId);
  });
});

describe('group call relay surface', () => {
  it('refuses every relay event with the flag off', async () => {
    const h = await setup({ enabled: false });
    const alice = await member(h, 'Alice');
    const callId = 'AAAAAAAAAAAAAAAAAAAAAA';
    for (const [event, payload] of [
      ['group-call:signal', { callId, to: 'x', envelope: 'e' }],
      ['group-call:keys', { callId, epoch: 0, envelopes: [{ to: 'x', envelope: 'k' }] }],
      ['group-call:topology-ready', { callId, topology: 'direct' }],
      ['group-call:ice-servers', { callId }],
    ] as const) {
      expect((await errorOf(alice.client, event, payload)).code).toBe('groupCall.disabled');
    }
  });

  it('sets the event budgets and documents the events', async () => {
    await setup();
    const { events } = DEFAULT_SOCKET_EVENT_BUDGETS;
    expect(events['group-call:signal']).toEqual({ capacity: 200, refillPerSecond: 60 });
    expect(events['group-call:keys']).toEqual({ capacity: 40, refillPerSecond: 4 });
    expect(events['group-call:topology-ready']).toEqual(events['group-call:join']);
    expect(events['group-call:ice-servers']).toEqual(events['group-call:join']);
    const documented = JSON.stringify(listSocketEvents());
    for (const name of ['group-call:signal', 'group-call:keys', 'group-call:topology-ready', 'group-call:ice-servers', 'group-call:ice-servers-result']) {
      expect(documented).toContain(name);
    }
  });
});
