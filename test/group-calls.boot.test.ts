import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallRateLimiter, type TurnProvider } from '@/modules/calls/index.js';
import { SFU_RETRY_BACKOFF_MAX_MS } from '@/modules/group-calls/group-call.media.js';
import { GroupCallMedia, GroupCallService, SfuLeases } from '@/modules/group-calls/index.js';
import { SFU_CLOSE_GRACE_MS } from '@/modules/group-calls/sfu-lease.js';
import { fakeTurn } from './support/fake-turn.js';
import { clock, closeScenario, ENVELOPE, liveRows, member, oneToOne, privateRoom, setup, sfuCall, type Harness, type Member } from './support/group-call-scenario.js';
import { collectEvents, waitForEvent } from './support/socket-harness.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeScenario();
});

function restartedService(h: Harness, options: { enabled: boolean; turn?: TurnProvider }) {
  const now = () => clock.now;
  const media = new GroupCallMedia(h.groupCallRepository, h.groupSfu, new SfuLeases(h.realtimeQuota, h.callBudget, h.groupCallRepository, now), h.callBudget, { now });
  return new GroupCallService(h.io, h.groupCallRepository, h.roomService, h.callService, h.callBudget, media, new CallRateLimiter(now), options.turn ?? null, {
    enabled: options.enabled,
    now,
  });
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
  it('behaves exactly like before for 1:1 calls and never reaches the sfu', async () => {
    const h = await setup({ enabled: false });
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const config = waitForEvent(alice.client, 'call:config');
    alice.client.emit('call:sync', {});
    expect(await config).toEqual({ enabled: true, relayAvailable: false, degrade: 'none' });
    const availability = waitForEvent(alice.client, 'group-call:availability');
    alice.client.emit('group-call:availability');
    expect(await availability).toEqual({ available: false });
    const pushes = collectEvents(bob.client, 'group-call:availability');

    const callId = await oneToOne(alice, bob, await privateRoom(h, alice, bob), { caller: false, callee: false });
    const signal = waitForEvent(bob.client, 'call:signal');
    alice.client.emit('call:signal', { callId, to: bob.id, envelope: ENVELOPE });
    expect(await signal).toEqual({ callId, from: alice.id, envelope: ENVELOPE });
    const ended = waitForEvent<{ callId: string; reason: string }>(bob.client, 'call:ended');
    alice.client.emit('call:hangup', { callId });
    expect(await ended).toMatchObject({ callId });
    await h.groupCallService.runMaintenance();
    await h.groupCallService.runMaintenance();

    expect(h.groupSfu.log).toEqual([]);
    expect(pushes).toEqual([]);
    expect(await h.groupCallService.hasLeftovers()).toBe(false);
  });
});
