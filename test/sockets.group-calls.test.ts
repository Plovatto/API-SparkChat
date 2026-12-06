import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupCallParticipants } from '@/database/schema.js';
import { listSocketEvents } from '@/docs/socket-registry.js';
import { UNLOAD_LEAVE_GRACE_DIRECT_MS, type TurnProvider } from '@/modules/calls/index.js';
import type { GroupCallStatePayload } from '@/modules/group-calls/group-call.events.js';
import { GROUP_CALL_AVAILABILITY_CACHE_MS, UNLOAD_LEAVE_GRACE_SFU_MS, type SfuActor } from '@/modules/group-calls/group-call.types.js';
import { SFU_CLOSE_BLOCK_MS, SFU_CLOSE_GRACE_MS } from '@/modules/group-calls/sfu-lease.js';
import { DEFAULT_SOCKET_EVENT_BUDGETS } from '@/sockets/socket-rate-limit.js';
import {
  beat,
  GB,
  clock,
  closeScenario,
  directCall,
  errorOf,
  groupOf,
  ids,
  join,
  liveRows,
  media,
  member,
  meterAt,
  newCallId,
  newDevice,
  oneToOne,
  privateRoom,
  setup,
  sfuCall,
  start,
  stateOf,
  stateWith,
  tab,
  type ErrorEvent,
  type Harness,
  type Member,
} from './support/group-call-scenario.js';
import { ManualTimers } from './support/manual-timers.js';
import { publishOf } from './support/sdp-fixture.js';
import { collectEvents, settle, waitForEvent, type TestClient } from './support/socket-harness.js';

afterEach(closeScenario);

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
    expect(state?.participants.map((participant) => [participant.userId, participant.nickname, participant.avatar])).toEqual([
      [alice.id, 'Alice', 0],
      [bob.id, 'Bobby', 0],
    ]);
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

  it('broadcasts live false when a participant socket disconnects and live true on resume', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const callId = await start(alice, roomId);
    await join(bob, callId);
    const liveOf = (state: GroupCallStatePayload) => state.participants.find((participant) => participant.userId === bob.id)?.live;

    const dropped = stateWith(alice.client, (state) => liveOf(state) === false);
    bob.client.disconnect();
    const state = await dropped;
    expect(ids(state)).toEqual([alice.id, bob.id]);

    const restored = stateWith(alice.client, (received) => liveOf(received) === true);
    const bobTab = await tab(h, bob);
    bobTab.emit('group-call:sync', { device: bob.device });
    expect(liveOf(await restored)).toBe(true);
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
    expect(await liveRows(h, callId)).toEqual([]);
    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'alone' });
  });

  it('ends the call at once when one person is left, completes it when the last one leaves and revokes their turn credentials', async () => {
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

    await settle();
    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'alone' });
    expect(await stateOf(alice)).toBeNull();

    const solo = await start(alice, roomId);
    const soloLeft = waitForEvent(alice.client, 'group-call:left');
    alice.client.emit('group-call:leave', { callId: solo });
    await soloLeft;
    await settle();
    expect(await h.groupCallRepository.findById(solo)).toMatchObject({ state: 'ended', endReason: 'completed' });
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

  it('refuses a third join from someone in a one to one call before reserving any quota', async () => {
    const h = await setup();
    const [alice, bob, carol, dave] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol'), await member(h, 'Dave')];
    const roomId = await groupOf(h, alice, [bob, carol]);
    const callId = await start(alice, roomId);
    await join(bob, callId);
    await oneToOne(carol, dave, await privateRoom(h, carol, dave));
    const grantsBefore = media(h).grants.length;

    const p = { callId, device: carol.device };
    expect((await errorOf(carol.client, 'group-call:join', p)).code).toBe('call.alreadyInCall');

    expect(media(h).grants).toHaveLength(grantsBefore);
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id, bob.id]);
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
    expect(leased.map((row) => [row.leaseAudio, row.leaseVideo])).toEqual([[3, 3], [3, 3], [3, 3]]);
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
    expect(media(h).grants[3]?.previous).toEqual({ coverage: { audio: 3, video: 3 }, coveredUntil: coveredUntil[0] });
    const rows = await liveRows(h, callId);
    expect(rows.map((row) => [row.leaseAudio, row.leaseVideo])).toEqual([[4, 4], [4, 4], [4, 4], [4, 4]]);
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

async function sfuActor(h: Harness, callId: string, user: Member): Promise<SfuActor> {
  const [row] = (await liveRows(h, callId)).filter((participant) => participant.userId === user.id);
  if (!row) {
    throw new Error('participant not found');
  }
  return { userId: user.id, authSessionId: row.authSessionId, callId, device: row.deviceToken };
}

const sharing = { muted: false, camera: true, screen: true };

describe('group call screen share flag', () => {
  const mediaOf = (state: GroupCallStatePayload, user: Member) => state.participants.find((participant) => participant.userId === user.id)?.media;

  async function shareScreen(user: Member, watcher: Member, callId: string): Promise<void> {
    const shared = stateWith(watcher.client, (state) => mediaOf(state, user)?.screen === true);
    user.client.emit('group-call:heartbeat', { callId, device: user.device, media: sharing });
    await shared;
  }

  it('broadcasts who is sharing the screen from the heartbeat media state', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const callId = await start(alice, roomId);
    await join(bob, callId);

    const shared = stateWith(bob.client, (state) => mediaOf(state, alice) !== undefined);
    alice.client.emit('group-call:heartbeat', { callId, device: alice.device, media: sharing });
    expect(mediaOf(await shared, alice)).toEqual(sharing);

    const stopped = stateWith(bob.client, (state) => mediaOf(state, alice)?.screen === undefined);
    alice.client.emit('group-call:heartbeat', { callId, device: alice.device, media: { muted: false, camera: true, screen: false } });
    expect(mediaOf(await stopped, alice)).toEqual({ muted: false, camera: true });

    const states = collectEvents(bob.client, 'group-call:state');
    alice.client.emit('group-call:heartbeat', { callId, device: alice.device, media: { muted: false, camera: true } });
    await beat(h, alice, callId);
    expect(states).toHaveLength(0);
  });

  it('refuses a screen flag that is not a boolean', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const callId = await start(alice, roomId);
    const error = await errorOf(alice.client, 'group-call:heartbeat', { callId, device: alice.device, media: { muted: false, camera: true, screen: 'yes' } });
    expect(error.code).toBe('validation.invalidPayload');
  });

  it('keeps the screen for the first sharer, applies the rest of a refused heartbeat and frees the screen once they stop', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const callId = await start(alice, roomId);
    await join(bob, callId);
    await shareScreen(alice, bob, callId);

    const bobMedia = stateWith(alice.client, (state) => mediaOf(state, bob) !== undefined);
    const refused = await errorOf(bob.client, 'group-call:heartbeat', { callId, device: bob.device, media: { muted: true, camera: false, screen: true } });
    expect(refused.code).toBe('groupCall.screenBusy');
    const state = await bobMedia;
    expect(mediaOf(state, bob)).toEqual({ muted: true, camera: false });
    expect(mediaOf(state, alice)).toEqual(sharing);

    const stopped = stateWith(bob.client, (received) => mediaOf(received, alice)?.screen === undefined);
    alice.client.emit('group-call:heartbeat', { callId, device: alice.device, media: { muted: false, camera: true, screen: false } });
    await stopped;
    await shareScreen(bob, alice, callId);
  });

  it('gives the screen flag to only one of two participants sharing at once', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const callId = await start(alice, roomId);
    await join(bob, callId);
    const errors = collectEvents<ErrorEvent>(alice.client, 'error');
    const bobErrors = collectEvents<ErrorEvent>(bob.client, 'error');

    alice.client.emit('group-call:heartbeat', { callId, device: alice.device, media: sharing });
    bob.client.emit('group-call:heartbeat', { callId, device: bob.device, media: sharing });
    await vi.waitFor(() => expect([...errors, ...bobErrors]).toEqual([expect.objectContaining({ code: 'groupCall.screenBusy', event: 'group-call:heartbeat' })]));
    const state = await stateOf(alice);
    expect(state?.participants.filter((participant) => participant.media?.screen === true)).toHaveLength(1);
  });

  it('refuses the screen flag while another participant publishes a screen on the sfu', async () => {
    const { h, alice, bob, callId } = await sfuCall();
    const actor = await sfuActor(h, callId, alice);
    await media(h).openSession(actor);
    await media(h).publish(actor, publishOf(['screen']));

    const refused = await errorOf(bob.client, 'group-call:heartbeat', { callId, device: bob.device, media: sharing });
    expect(refused.code).toBe('groupCall.screenBusy');
  });

  it('refuses the screen flag that arrives while another participant is publishing a screen', async () => {
    const { h, alice, bob, callId } = await sfuCall();
    const actor = await sfuActor(h, callId, bob);
    await media(h).openSession(actor);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const addLocal = h.groupSfu.addLocalTracks.bind(h.groupSfu);
    const adding = vi.spyOn(h.groupSfu, 'addLocalTracks').mockImplementationOnce(async (...args) => {
      await gate;
      return addLocal(...args);
    });
    const publishing = media(h).publish(actor, publishOf(['screen']));
    await vi.waitFor(() => expect(adding).toHaveBeenCalled());

    const touched = vi.spyOn(h.groupCallRepository, 'touchHeartbeat');
    const refused = errorOf(alice.client, 'group-call:heartbeat', { callId, device: alice.device, media: sharing });
    await vi.waitFor(() => expect(touched).toHaveBeenCalled());
    await settle();
    release();

    expect((await refused).code).toBe('groupCall.screenBusy');
    await expect(publishing).resolves.toMatchObject({ tracks: [{ kind: 'screen', ok: true }] });
    const state = await stateOf(bob);
    expect(state ? mediaOf(state, alice)?.screen : undefined).toBeUndefined();
    const again = await errorOf(alice.client, 'group-call:heartbeat', { callId, device: alice.device, media: sharing });
    expect(again.code).toBe('groupCall.screenBusy');
  });

  it('refuses a screen publish on the sfu while another participant holds the screen flag', async () => {
    const { h, alice, bob, callId } = await sfuCall();
    await shareScreen(alice, bob, callId);
    const actor = await sfuActor(h, callId, bob);
    await media(h).openSession(actor);

    await expect(media(h).publish(actor, publishOf(['screen', 'screenAudio']))).rejects.toMatchObject({ code: 'groupCall.screenBusy' });
    await expect(media(h).publish(actor, publishOf(['audio']))).resolves.toMatchObject({ tracks: [{ ok: true }] });
  });
});

describe('group call sfu sources', () => {
  const sourcesOf = (state: GroupCallStatePayload, user: Member) => state.participants.find((participant) => participant.userId === user.id)?.sources;

  it('broadcasts the published source ids after a publish, an unpublish and a restart', async () => {
    const { h, alice, bob, callId } = await sfuCall();
    const actor = await sfuActor(h, callId, alice);
    const { sessionId } = await media(h).openSession(actor);

    const published = stateWith(bob.client, (state) => sourcesOf(state, alice)?.camera !== undefined);
    await media(h).publish(actor, publishOf(['audio', 'camera']));
    const first = sourcesOf(await published, alice);
    expect(Object.keys(first ?? {}).sort()).toEqual(['audio', 'camera']);
    expect(first?.camera).not.toContain(sessionId);
    const synced = await stateOf(bob);
    expect(synced ? sourcesOf(synced, alice) : undefined).toEqual(first);

    const unpublished = stateWith(bob.client, (state) => sourcesOf(state, alice)?.audio === undefined);
    await media(h).close(actor, { mids: ['0'] });
    expect(sourcesOf(await unpublished, alice)).toEqual({ camera: first?.camera });

    const restarted = stateWith(bob.client, (state) => sourcesOf(state, alice) === undefined);
    await media(h).openSession(actor, { restart: true });
    await restarted;

    const republished = stateWith(bob.client, (state) => sourcesOf(state, alice)?.camera !== undefined);
    await media(h).publish(actor, publishOf(['camera']));
    expect(sourcesOf(await republished, alice)?.camera).not.toBe(first?.camera);
  });

  it('broadcasts the screen audio source with the screen and drops both when the screen closes', async () => {
    const { h, alice, bob, callId } = await sfuCall();
    const actor = await sfuActor(h, callId, alice);
    await media(h).openSession(actor);

    const published = stateWith(bob.client, (state) => sourcesOf(state, alice)?.screenAudio !== undefined);
    await media(h).publish(actor, publishOf(['screen', 'screenAudio']));
    expect(Object.keys(sourcesOf(await published, alice) ?? {}).sort()).toEqual(['screen', 'screenAudio']);

    const closed = stateWith(bob.client, (state) => sourcesOf(state, alice) === undefined);
    await media(h).close(actor, { mids: ['0'] });
    await closed;
    const synced = await stateOf(bob);
    expect(synced ? sourcesOf(synced, alice) : undefined).toBeUndefined();
  });
});

describe('group call availability', () => {
  function availabilityOf(client: TestClient): Promise<{ available: boolean }> {
    const result = waitForEvent<{ available: boolean }>(client, 'group-call:availability');
    client.emit('group-call:availability');
    return result;
  }

  it('answers only whether a new group call can start, without reasons or numbers', async () => {
    const h = await setup();
    const alice = await member(h, 'Alice');
    expect(await availabilityOf(alice.client)).toEqual({ available: true });

    await meterAt(h, 860 * GB);
    expect(await availabilityOf(alice.client)).toEqual({ available: false });
  });

  it('reports unavailable while the meter is unhealthy or an sfu close is overdue', async () => {
    const h = await setup();
    const alice = await member(h, 'Alice');
    const overdue = vi.spyOn(h.groupCallRepository, 'hasOverdueCloses').mockResolvedValueOnce(true);
    expect(await availabilityOf(alice.client)).toEqual({ available: false });
    overdue.mockRestore();

    clock.now += GROUP_CALL_AVAILABILITY_CACHE_MS;
    vi.spyOn(h.callBudget, 'snapshot').mockResolvedValueOnce({ ...(await h.callBudget.snapshot()), healthy: false });
    expect(await availabilityOf(alice.client)).toEqual({ available: false });
    clock.now += GROUP_CALL_AVAILABILITY_CACHE_MS;
    expect(await availabilityOf(alice.client)).toEqual({ available: true });
  });

  it('pushes the recovery to a client whose answer said unavailable between two available sweeps', async () => {
    const h = await setup();
    const alice = await member(h, 'Alice');
    await h.groupCallService.runMaintenance();
    clock.now += GROUP_CALL_AVAILABILITY_CACHE_MS;
    vi.spyOn(h.groupCallRepository, 'hasOverdueCloses').mockResolvedValueOnce(true);
    expect(await availabilityOf(alice.client)).toEqual({ available: false });
    await settle();
    const pushed = collectEvents(alice.client, 'group-call:availability');

    clock.now += GROUP_CALL_AVAILABILITY_CACHE_MS;
    await h.groupCallService.runMaintenance();
    await settle();
    expect(pushed).toEqual([{ available: true }]);
  });

  it('pushes the recovery to a client that asked before the first sweep after boot', async () => {
    const h = await setup();
    const alice = await member(h, 'Alice');
    vi.spyOn(h.groupCallRepository, 'hasOverdueCloses').mockResolvedValueOnce(true);
    expect(await availabilityOf(alice.client)).toEqual({ available: false });
    const pushed = collectEvents(alice.client, 'group-call:availability');

    clock.now += GROUP_CALL_AVAILABILITY_CACHE_MS;
    await h.groupCallService.runMaintenance();
    await settle();
    expect(pushed).toEqual([{ available: true }]);
  });

  it('serves queries and idle sweeps from a short-lived value but never admission', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const roomId = await groupOf(h, alice, [bob]);
    const overdue = vi.spyOn(h.groupCallRepository, 'hasOverdueCloses');
    expect(await availabilityOf(alice.client)).toEqual({ available: true });
    expect(await availabilityOf(bob.client)).toEqual({ available: true });
    await h.groupCallService.runMaintenance();
    expect(overdue).toHaveBeenCalledTimes(1);

    overdue.mockResolvedValueOnce(true);
    const error = await errorOf(alice.client, 'group-call:start', { callId: newCallId(), roomId, kind: 'voice', device: alice.device });
    expect(error.code).toBe('groupCall.unavailable');
    expect(overdue).toHaveBeenCalledTimes(2);
    expect(await availabilityOf(alice.client)).toEqual({ available: true });

    clock.now += GROUP_CALL_AVAILABILITY_CACHE_MS;
    await h.groupCallService.runMaintenance();
    expect(overdue).toHaveBeenCalledTimes(3);
  });

  it('only lets recent overdue sfu closes block new group calls', async () => {
    const h = await setup();
    const alice = await member(h, 'Alice');
    const overdue = vi.spyOn(h.groupCallRepository, 'hasOverdueCloses');
    expect(await availabilityOf(alice.client)).toEqual({ available: true });
    expect(overdue).toHaveBeenLastCalledWith(clock.now - SFU_CLOSE_GRACE_MS, clock.now - SFU_CLOSE_BLOCK_MS);
  });

  it('fails closed when the check itself fails', async () => {
    const h = await setup();
    const alice = await member(h, 'Alice');
    vi.spyOn(h.groupCallRepository, 'hasOverdueCloses').mockRejectedValueOnce(new Error('db down'));
    expect(await availabilityOf(alice.client)).toEqual({ available: false });
  });

  it('reports unavailable with the flag off without touching the meter or the database', async () => {
    const h = await setup({ enabled: false });
    const alice = await member(h, 'Alice');
    const snapshot = vi.spyOn(h.callBudget, 'snapshot');
    const overdue = vi.spyOn(h.groupCallRepository, 'hasOverdueCloses');
    expect(await availabilityOf(alice.client)).toEqual({ available: false });
    await h.groupCallService.runMaintenance();
    expect(snapshot).not.toHaveBeenCalled();
    expect(overdue).not.toHaveBeenCalled();
  });

  it('pushes a change to every signed-in socket and nothing to anonymous ones', async () => {
    const h = await setup();
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const anonymous = await h.connect();
    await h.groupCallService.runMaintenance();
    const aliceEvents = collectEvents(alice.client, 'group-call:availability');
    const bobEvents = collectEvents(bob.client, 'group-call:availability');
    const anonymousEvents = collectEvents(anonymous, 'group-call:availability');

    await h.groupCallService.runMaintenance();
    await settle();
    expect(aliceEvents).toHaveLength(0);

    await meterAt(h, 860 * GB);
    await h.groupCallService.runMaintenance();
    await settle();
    expect(aliceEvents).toEqual([{ available: false }]);
    expect(bobEvents).toEqual([{ available: false }]);

    await meterAt(h, 100 * GB);
    await h.groupCallService.runMaintenance();
    await settle();
    expect(aliceEvents).toEqual([{ available: false }, { available: true }]);
    expect(anonymousEvents).toHaveLength(0);
  });

  it('is rate limited like the other group call actions and documented', () => {
    const { events } = DEFAULT_SOCKET_EVENT_BUDGETS;
    expect(events['group-call:availability']).toEqual(events['group-call:join']);
    const documented = JSON.stringify(listSocketEvents());
    expect(documented).toContain('group-call:availability');
  });
});

describe('group call tab closed', () => {
  it('removes a direct participant five minutes after the tab closed and ends the call left alone', async () => {
    const timers = new ManualTimers();
    const { h, alice, bob, callId } = await directCall({ schedule: timers.schedule });
    const bobTab = await tab(h, bob);
    bob.client.emit('group-call:unload', { callId });
    await settle();
    expect(timers.pendingDelays()).toEqual([UNLOAD_LEAVE_GRACE_DIRECT_MS]);
    bob.client.disconnect();
    await settle();

    clock.now += UNLOAD_LEAVE_GRACE_DIRECT_MS;
    const left = waitForEvent(bobTab, 'group-call:left');
    const ended = waitForEvent(alice.client, 'group-call:ended');
    await timers.runAll();
    expect(await left).toEqual({ callId, reason: 'left' });
    expect(await ended).toMatchObject({ callId, reason: 'alone' });
    expect((await liveRows(h, callId)).map((row) => row.userId)).not.toContain(bob.id);
  });

  it('removes an sfu participant thirty seconds after the tab closed and tells the others as for a leave', async () => {
    const timers = new ManualTimers();
    const { h, alice, carol, callId } = await sfuCall({ schedule: timers.schedule });
    const carolTab = await tab(h, carol);
    carol.client.emit('group-call:unload', { callId });
    await settle();
    expect(timers.pendingDelays()).toEqual([UNLOAD_LEAVE_GRACE_SFU_MS]);
    carol.client.disconnect();
    await settle();

    clock.now += UNLOAD_LEAVE_GRACE_SFU_MS;
    const left = waitForEvent(carolTab, 'group-call:left');
    const state = stateWith(alice.client, (received) => received.callId === callId && !ids(received).includes(carol.id));
    await timers.runAll();
    expect(await left).toEqual({ callId, reason: 'left' });
    expect(ids(await state)).not.toContain(carol.id);
    expect((await liveRows(h, callId)).map((row) => row.userId)).not.toContain(carol.id);
  });

  it('drops a pending unload when the same tab keeps sending heartbeats', async () => {
    const timers = new ManualTimers();
    const { bob, callId } = await directCall({ schedule: timers.schedule });
    bob.client.emit('group-call:unload', { callId });
    await settle();
    expect(timers.pendingDelays()).toEqual([UNLOAD_LEAVE_GRACE_DIRECT_MS]);

    bob.client.emit('group-call:heartbeat', { callId, device: bob.device });
    await settle();
    expect(timers.pendingDelays()).toEqual([]);
  });

  it('keeps the participant when the same tab comes back within the grace', async () => {
    const timers = new ManualTimers();
    const { h, alice, bob, callId } = await directCall({ schedule: timers.schedule });
    bob.client.emit('group-call:unload', { callId });
    await settle();
    bob.client.disconnect();
    await settle();
    const returned = await tab(h, bob);
    const resumed = waitForEvent(returned, 'group-call:state');
    returned.emit('group-call:sync', { device: bob.device });
    await resumed;

    clock.now += UNLOAD_LEAVE_GRACE_DIRECT_MS;
    const left = collectEvents(returned, 'group-call:left');
    const ended = collectEvents(alice.client, 'group-call:ended');
    await timers.runAll();
    await settle();
    expect(left).toHaveLength(0);
    expect(ended).toHaveLength(0);
    expect((await liveRows(h, callId)).map((row) => row.userId)).toContain(bob.id);
  });

  it('silently ignores an unload from a socket that is not bound to the participation or for an unknown call', async () => {
    const timers = new ManualTimers();
    const { h, alice, bob, dave, callId } = await directCall({ schedule: timers.schedule });
    const bobTab = await tab(h, bob);
    const errors = [bobTab, dave.client, alice.client].map((client) => collectEvents(client, 'error'));
    bobTab.emit('group-call:unload', { callId });
    dave.client.emit('group-call:unload', { callId });
    alice.client.emit('group-call:unload', { callId: newCallId() });
    await settle();
    expect(timers.pendingDelays()).toEqual([]);
    expect(errors.flat()).toHaveLength(0);
  });
});
