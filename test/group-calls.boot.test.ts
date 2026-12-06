import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallRateLimiter, type TurnProvider } from '@/modules/calls/index.js';
import { SFU_RETRY_BACKOFF_MAX_MS } from '@/modules/group-calls/group-call.media.js';
import { createGroupCallBridge, GroupCallMedia, GroupCallService, SfuLeases } from '@/modules/group-calls/index.js';
import { SFU_CLOSE_GRACE_MS } from '@/modules/group-calls/sfu-lease.js';
import { fakeTurn } from './support/fake-turn.js';
import { clock, closeScenario, ENVELOPE, groupOf, liveRows, member, newCallId, oneToOne, privateRoom, setup, sfuCall, type Harness, type Member } from './support/group-call-scenario.js';
import { collectEvents, waitForEvent } from './support/socket-harness.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeScenario();
});

function restarted(h: Harness, options: { enabled: boolean; turn?: TurnProvider }) {
  const now = () => clock.now;
  const media = new GroupCallMedia(h.groupCallRepository, h.groupSfu, new SfuLeases(h.realtimeQuota, h.callBudget, h.groupCallRepository, now), h.callBudget, { now });
  const service = new GroupCallService(h.io, h.groupCallRepository, h.roomService, h.userService, h.callService, h.callBudget, media, new CallRateLimiter(now), options.turn ?? null, {
    enabled: options.enabled,
    now,
  });
  return { media, service };
}

function restartedService(h: Harness, options: { enabled: boolean; turn?: TurnProvider }) {
  return restarted(h, options).service;
}

async function leftoverSession(h: Harness, callId: string, user: Member, mids: string[], unrecorded: string[] = []): Promise<string> {
  const [participant] = (await liveRows(h, callId)).filter((row) => row.userId === user.id);
  if (!participant) {
    throw new Error('participant not found');
  }
  const sessionId = `s-${user.id}`;
  await h.groupCallRepository.insertSession({ id: sessionId, callId, participantId: participant.id, userId: user.id, createdAt: clock.now });
  await h.groupCallRepository.insertTracks(
    mids.map((mid) => ({
      id: `t-${user.id}-${mid}`,
      sessionId,
      callId,
      direction: 'publish' as const,
      kind: mid === '0' ? ('audio' as const) : ('camera' as const),
      mid,
      trackName: `track-${mid}`,
      sourceTrackId: null,
      rid: null,
      createdAt: clock.now,
    })),
  );
  h.groupSfu.seedActive(sessionId, [...mids, ...unrecorded]);
  clock.now += 1;
  return sessionId;
}

async function seededGroupCall(h: Harness, members: Member[]): Promise<string> {
  const [first, ...others] = members;
  if (!first) {
    throw new Error('no members');
  }
  const callId = newCallId();
  const roomId = await groupOf(h, first, others);
  const joinedAt = new Date(clock.now).toISOString();
  const participant = (user: Member) => ({ id: `p-${user.id}`, userId: user.id, deviceToken: user.device, authSessionId: `auth-${user.id}`, joinedAt });
  await h.groupCallRepository.createRoomCall({ id: callId, origin: 'room', roomId, sourceCallId: null, kind: 'video', createdBy: first.id, createdAt: joinedAt }, participant(first));
  for (const other of others) {
    await h.groupCallRepository.join(callId, participant(other));
  }
  return callId;
}

async function oneToOneHappyPath(h: Harness, caller: Member, callee: Member): Promise<void> {
  const callId = await oneToOne(caller, callee, await privateRoom(h, caller, callee), { caller: false, callee: false });
  const signal = waitForEvent(callee.client, 'call:signal');
  caller.client.emit('call:signal', { callId, to: callee.id, envelope: ENVELOPE });
  expect(await signal).toEqual({ callId, from: caller.id, envelope: ENVELOPE });
  const ended = waitForEvent<{ callId: string; reason: string }>(callee.client, 'call:ended');
  caller.client.emit('call:hangup', { callId });
  expect(await ended).toMatchObject({ callId });
}

async function liveOneToOne(h: Harness, dave: Member) {
  const erin = await member(h, 'Erinn');
  const callId = await oneToOne(dave, erin, await privateRoom(h, dave, erin));
  const row = await h.callRepository.findById(callId);
  return { dave, callId, state: row?.state };
}

describe('group call boot cleanup', () => {
  it.each([true, false])('closes group calls and their sfu tracks on boot while a 1:1 call survives (flag %s)', async (enabled) => {
    const { h, alice, bob, dave, callId } = await sfuCall();
    const aliceSession = await leftoverSession(h, callId, alice, ['0', '1', '2']);
    const bobSession = await leftoverSession(h, callId, bob, ['0', '1'], ['7']);
    const oneToOneCall = await liveOneToOne(h, dave);
    const service = restartedService(h, { enabled });

    expect(await service.closeLeftovers()).toEqual({ pendingCloses: 2 });

    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'server-restart' });
    expect(await liveRows(h, callId)).toEqual([]);
    await vi.waitFor(async () => expect(await h.groupCallRepository.findSession(bobSession)).toMatchObject({ closedAt: clock.now }));
    expect(h.groupSfu.sessionReads).toEqual([aliceSession, bobSession]);
    expect(h.groupSfu.forceClosed(aliceSession)).toEqual(['0', '1', '2']);
    expect(h.groupSfu.forceClosed(bobSession).sort()).toEqual(['0', '1', '7']);
    expect(await h.groupCallRepository.findSession(aliceSession)).toMatchObject({ closedAt: clock.now });
    expect(await h.groupCallRepository.hasOverdueCloses(clock.now)).toBe(false);
    expect(await service.hasLeftovers()).toBe(false);
    expect((await h.callRepository.findById(oneToOneCall.callId))?.state).toBe(oneToOneCall.state);
    const state = waitForEvent<{ callId: string } | null>(oneToOneCall.dave.client, 'call:state');
    oneToOneCall.dave.client.emit('call:sync', { callId: oneToOneCall.callId, device: oneToOneCall.dave.device });
    expect(await state).toMatchObject({ callId: oneToOneCall.callId });
  });

  it.each([true, false])('keeps unconfirmed closes pending after a failed boot cleanup, blocks new sfu calls and retries them later (flag %s)', async (enabled) => {
    const { h, alice, callId } = await sfuCall();
    const session = await leftoverSession(h, callId, alice, ['0', '1']);
    h.groupSfu.failNext('getSession', 2);
    h.groupSfu.closesFail = true;
    const service = restartedService(h, { enabled });

    expect(await service.closeLeftovers()).toEqual({ pendingCloses: 1 });
    await vi.waitFor(() => expect(h.groupSfu.sessionReads).toEqual([session]));

    expect(await h.groupCallRepository.findSession(session)).toMatchObject({ closeRequestedAt: clock.now, closedAt: null });
    expect(await h.groupCallRepository.hasOverdueCloses(clock.now)).toBe(true);
    expect(await service.hasLeftovers()).toBe(true);
    clock.now += SFU_CLOSE_GRACE_MS;
    h.callBudget.invalidate();
    expect(await service.available()).toBe(false);

    h.groupSfu.closesFail = false;
    clock.now += SFU_RETRY_BACKOFF_MAX_MS;
    await service.runMaintenance();
    clock.now += SFU_RETRY_BACKOFF_MAX_MS;
    await service.runMaintenance();

    expect(h.groupSfu.activeMids(session)).toEqual([]);
    expect((await h.groupCallRepository.findSession(session))?.closedAt).not.toBeNull();
    expect(await service.hasLeftovers()).toBe(false);
    expect(await service.available()).toBe(enabled);
  });

  it('never blocks boot on the provider and closes nothing when there is nothing left open', async () => {
    const { h, alice, callId } = await sfuCall();
    await leftoverSession(h, callId, alice, ['0']);
    const release = h.groupSfu.hold('getSession');
    const service = restartedService(h, { enabled: false });

    expect(await service.closeLeftovers()).toEqual({ pendingCloses: 1 });
    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'server-restart' });
    release();

    const again = restartedService(h, { enabled: false });
    await vi.waitFor(async () => expect(await again.hasLeftovers()).toBe(false));
    const reads = h.groupSfu.sessionReads.length;
    expect(await again.closeLeftovers()).toEqual({ pendingCloses: 0 });
    expect(h.groupSfu.sessionReads).toHaveLength(reads);
  });

  it('runs the boot sfu pass under the maintenance lock, so maintenance never closes the same session at once', async () => {
    const { h, alice, callId } = await sfuCall();
    const session = await leftoverSession(h, callId, alice, ['0']);
    const release = h.groupSfu.hold('getSession');
    const { media, service } = restarted(h, { enabled: true });

    await service.closeLeftovers();
    await vi.waitFor(() => expect(h.groupSfu.sessionReads).toEqual([session]));
    expect(await media.runMaintenance([])).toEqual({ expired: [], endCalls: [] });
    await media.maintainLeftovers();
    expect(h.groupSfu.count('closeTracks')).toBe(0);
    release();

    await vi.waitFor(async () => expect((await h.groupCallRepository.findSession(session))?.closedAt).toBe(clock.now));
    expect(h.groupSfu.forceClosed(session)).toEqual(['0']);
    expect(h.groupSfu.sessionReads).toEqual([session]);
  });

  it('revokes the stored TURN credentials of group participants on boot', async () => {
    const turn = fakeTurn();
    const { h, alice, bob, callId } = await sfuCall();
    const rows = await liveRows(h, callId);
    const nowIso = new Date(clock.now).toISOString();
    for (const row of rows.filter((candidate) => candidate.userId === alice.id || candidate.userId === bob.id)) {
      await h.groupCallRepository.recordTurnIssued(row.id, `turn-${row.userId}`, nowIso);
    }
    const service = restartedService(h, { enabled: false, turn });

    await service.closeLeftovers();

    await vi.waitFor(() => expect(turn.revoked.sort()).toEqual([`turn-${alice.id}`, `turn-${bob.id}`].sort()));
    await vi.waitFor(async () => expect(await service.hasLeftovers()).toBe(false));
  });
});

describe('group calls with the flag off', () => {
  it.each([
    ['without the sfu pair', true],
    ['with the sfu pair', false],
  ])('behaves exactly like before for 1:1 calls and never reaches the sfu (%s)', async (_label, withoutMedia) => {
    const h = await setup({ enabled: false, withoutMedia });
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const config = waitForEvent(alice.client, 'call:config');
    alice.client.emit('call:sync', {});
    expect(await config).toEqual({ enabled: true, relayAvailable: false, degrade: 'none' });
    const availability = waitForEvent(alice.client, 'group-call:availability');
    alice.client.emit('group-call:availability');
    expect(await availability).toEqual({ available: false });
    const pushes = collectEvents(bob.client, 'group-call:availability');

    await oneToOneHappyPath(h, alice, bob);
    await h.groupCallService.runMaintenance();
    await h.groupCallService.runMaintenance();

    expect(h.groupSfu.log).toEqual([]);
    expect(pushes).toEqual([]);
    expect(await h.groupCallService.hasLeftovers()).toBe(false);
  });

  it('ends leftover group calls on boot without the sfu pair, reports the open sessions and keeps 1:1 calls working', async () => {
    const h = await setup({ enabled: false, withoutMedia: true });
    const [alice, bob, carol, dave] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol'), await member(h, 'Daveo')];
    const callId = await seededGroupCall(h, [alice, bob, carol]);
    await leftoverSession(h, callId, alice, ['0', '1']);
    const bridge = createGroupCallBridge(h.groupCallRepository, false);
    expect(await bridge.isInCall(alice.id)).toBe(true);

    expect(await h.groupCallService.closeLeftovers()).toEqual({ pendingCloses: 1 });

    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'server-restart' });
    expect(await liveRows(h, callId)).toEqual([]);
    expect(await h.groupCallRepository.hasOverdueCloses(clock.now)).toBe(true);
    expect(await h.groupCallService.hasLeftovers()).toBe(false);
    expect(await bridge.isInCall(alice.id)).toBe(false);
    await h.groupCallService.runMaintenance();
    await oneToOneHappyPath(h, dave, carol);
    expect(h.groupSfu.log).toEqual([]);
  });

  it('reads no group call rows on logout, room removal or block, while the bridge still reads them', async () => {
    const h = await setup({ enabled: false, withoutMedia: true });
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const callId = await seededGroupCall(h, [alice, bob]);
    const roomId = (await h.groupCallRepository.findById(callId))?.roomId ?? '';
    const byUser = vi.spyOn(h.groupCallRepository, 'findActiveForUser');
    const byRoom = vi.spyOn(h.groupCallRepository, 'findLiveByRoom');

    await h.groupCallService.releaseSocket(alice.client.id ?? '', alice.id);
    await h.groupCallService.onRoomMemberRemoved(roomId, bob.id);
    await h.groupCallService.onUserBlocked(alice.id, bob.id);

    expect(byUser).not.toHaveBeenCalled();
    expect(byRoom).not.toHaveBeenCalled();
    const bridge = createGroupCallBridge(h.groupCallRepository, false);
    expect(await bridge.isInCall(bob.id)).toBe(true);
    expect(await bridge.relaySecondsForUser(bob.id, new Date(clock.now - 1000).toISOString(), new Date(clock.now).toISOString())).toBe(0);
  });
});
