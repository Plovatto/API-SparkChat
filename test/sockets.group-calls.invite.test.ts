import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupCallInvites } from '@/database/schema.js';
import { CallRateLimiter } from '@/modules/calls/index.js';
import type { CallEndReason, CallState } from '@/modules/calls/call.types.js';
import type { GroupCallIncomingPayload } from '@/modules/group-calls/group-call.events.js';
import {
  ENVELOPE,
  GB,
  clock,
  closeScenario,
  errorOf,
  groupOf,
  ids,
  join,
  liveRows,
  media,
  member,
  meterAt,
  oneToOne,
  privateRoom,
  setup,
  start,
  stateOf,
  tab,
  type Harness,
  type Member,
} from './support/group-call-scenario.js';
import { collectEvents, settle, waitForEvent } from './support/socket-harness.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeScenario();
});

const LIVE_STATES: CallState[] = ['accepted', 'active'];

interface InviteUpdate {
  callId: string;
  inviteeId: string;
  outcome: string;
}

function inviteOf(inviter: Member, callId: string, invitee: Member) {
  return { callId, inviteeId: invitee.id, envelope: ENVELOPE, device: inviter.device };
}

async function invite(inviter: Member, callId: string, invitee: Member): Promise<GroupCallIncomingPayload> {
  const incoming = waitForEvent<GroupCallIncomingPayload>(invitee.client, 'group-call:incoming');
  inviter.client.emit('group-call:invite', inviteOf(inviter, callId, invitee));
  return incoming;
}

async function candidatesOf(user: Member, callId: string): Promise<string[]> {
  const result = waitForEvent<{ callId: string; userIds: string[] }>(user.client, 'group-call:candidates-result');
  user.client.emit('group-call:candidates', { callId });
  return (await result).userIds;
}

async function systemEventsIn(h: Harness, roomId: string): Promise<string[]> {
  const messages = await h.messageService.getRoomMessages(roomId);
  return messages.flatMap((message) => (message.systemEvent ? [message.systemEvent.type] : []));
}

async function stateOfCall(h: Harness, callId: string): Promise<CallState | undefined> {
  return (await h.callRepository.findById(callId))?.state;
}

async function upgradeScene(h: Harness) {
  const [alice, bob, carol] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol')];
  const roomAB = await privateRoom(h, alice, bob);
  await privateRoom(h, alice, carol);
  const oneToOneId = await oneToOne(alice, bob, roomAB);
  return { alice, bob, carol, roomAB, oneToOneId };
}

async function upgraded(h: Harness) {
  const scene = await upgradeScene(h);
  const { callId } = await invite(scene.alice, scene.oneToOneId, scene.carol);
  await join(scene.carol, callId);
  return { ...scene, callId };
}

describe('upgrading a live 1:1 call', () => {
  it('turns a live 1:1 into a 3-person sfu call only when the invite is accepted', async () => {
    const h = await setup();
    const { alice, bob, carol, roomAB, oneToOneId } = await upgradeScene(h);
    const aliceUpdates = collectEvents<InviteUpdate>(alice.client, 'group-call:invite-update');
    const bobUpdates = collectEvents<InviteUpdate>(bob.client, 'group-call:invite-update');

    const incoming = await invite(alice, oneToOneId, carol);
    const pendingId = incoming.callId;
    expect(incoming).toEqual({
      callId: pendingId,
      origin: 'private',
      roomId: null,
      kind: 'video',
      invitedBy: alice.id,
      envelope: ENVELOPE,
      ringExpiresAt: new Date(clock.now + 45_000).toISOString(),
    });
    await settle();
    expect(LIVE_STATES).toContain(await stateOfCall(h, oneToOneId));
    expect(await h.groupCallRepository.findById(pendingId)).toMatchObject({ state: 'pending', origin: 'private', sourceCallId: oneToOneId, createdBy: alice.id });
    expect(aliceUpdates).toEqual([{ callId: pendingId, inviteeId: carol.id, outcome: 'ringing' }]);
    expect(bobUpdates).toEqual([{ callId: pendingId, inviteeId: carol.id, outcome: 'ringing' }]);

    const carolTab = await tab(h, carol);
    const redelivered = waitForEvent<GroupCallIncomingPayload>(carolTab, 'group-call:incoming');
    carolTab.emit('group-call:sync', {});
    expect(await redelivered).toEqual(incoming);

    const bobUpgraded = waitForEvent(bob.client, 'group-call:upgraded');
    const bobEnded = waitForEvent<{ reason: CallEndReason }>(bob.client, 'call:ended');
    const ringEndedOnOtherTab = waitForEvent(carolTab, 'group-call:ring-ended');
    await join(carol, pendingId);

    expect(await bobUpgraded).toEqual({ fromCallId: oneToOneId, callId: pendingId });
    expect(await bobEnded).toMatchObject({ callId: oneToOneId, reason: 'completed' });
    expect(await ringEndedOnOtherTab).toEqual({ callId: pendingId });
    const state = await stateOf(carol);
    expect(state).toMatchObject({ callId: pendingId, origin: 'private', roomId: null, topology: 'sfu' });
    expect(ids(state).sort()).toEqual([alice.id, bob.id, carol.id].sort());
    expect(state?.participants.every((participant) => participant.live)).toBe(true);
    const rows = await liveRows(h, pendingId);
    expect(rows.find((row) => row.userId === alice.id)?.deviceToken).toBe(alice.device);
    expect(rows.find((row) => row.userId === bob.id)?.deviceToken).toBe(bob.device);
    expect(rows.every((row) => row.leaseExpiresAt !== null)).toBe(true);
    expect(media(h).grants.map((grant) => [grant.purpose, grant.granted])).toEqual([
      ['open', true],
      ['open', true],
      ['open', true],
    ]);
    expect(await stateOfCall(h, oneToOneId)).toBe('ended');
    await settle();
    expect(aliceUpdates.at(-1)).toEqual({ callId: pendingId, inviteeId: carol.id, outcome: 'accepted' });
    expect(await systemEventsIn(h, roomAB)).toEqual([]);
  });

  it('refuses an upgrade when the other 1:1 device is an old client', async () => {
    const h = await setup();
    const [alice, bob, carol] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol')];
    const roomAB = await privateRoom(h, alice, bob);
    await privateRoom(h, alice, carol);
    const oneToOneId = await oneToOne(alice, bob, roomAB, { caller: true, callee: false });

    expect((await errorOf(alice.client, 'group-call:invite', inviteOf(alice, oneToOneId, carol))).code).toBe('groupCall.peerUnsupported');
    expect(await h.groupCallRepository.findLiveBySource(oneToOneId)).toBeNull();
  });

  it('refuses an invite from a socket that is not the bound one or with another device', async () => {
    const h = await setup();
    const { alice, carol, oneToOneId } = await upgradeScene(h);
    const aliceTab = await tab(h, alice);

    expect((await errorOf(aliceTab, 'group-call:invite', inviteOf(alice, oneToOneId, carol))).code).toBe('groupCall.notParticipant');
    expect((await errorOf(alice.client, 'group-call:invite', { ...inviteOf(alice, oneToOneId, carol), device: 'x'.repeat(22) })).code).toBe('groupCall.notParticipant');
    expect(await h.groupCallRepository.findLiveBySource(oneToOneId)).toBeNull();
  });

  it('excludes an invitee blocked with any participant without saying why and hides them from candidates', async () => {
    const h = await setup();
    const { alice, bob, carol, oneToOneId } = await upgradeScene(h);
    const [dave, erin, frank] = [await member(h, 'Daveo'), await member(h, 'Erinn'), await member(h, 'Frank')];
    await privateRoom(h, alice, dave);
    await h.roomService.blockUser(await privateRoom(h, bob, dave), bob.id, dave.id);
    await h.roomService.blockUser(await privateRoom(h, alice, erin), erin.id, alice.id);
    await privateRoom(h, bob, frank);

    const candidates = await candidatesOf(alice, oneToOneId);
    expect(candidates).toEqual([carol.id]);
    expect(await candidatesOf(bob, oneToOneId)).toEqual([frank.id]);
    expect((await errorOf(alice.client, 'group-call:invite', inviteOf(alice, oneToOneId, dave))).code).toBe('groupCall.inviteRefused');
    expect((await errorOf(alice.client, 'group-call:invite', inviteOf(alice, oneToOneId, erin))).code).toBe('groupCall.inviteRefused');
    expect((await errorOf(alice.client, 'group-call:invite', inviteOf(alice, oneToOneId, frank))).code).toBe('groupCall.inviteRefused');
    expect((await errorOf(alice.client, 'group-call:invite', inviteOf(alice, oneToOneId, bob))).code).toBe('groupCall.inviteRefused');
    const pending = await h.groupCallRepository.findLiveBySource(oneToOneId);
    expect(pending ? await h.groupCallRepository.pendingSeats(pending.id, new Date(clock.now).toISOString()) : 0).toBe(0);
  });

  it('refuses at accept an invitee who got blocked with a participant after the invite', async () => {
    const h = await setup();
    const { alice, bob, carol, oneToOneId } = await upgradeScene(h);
    const { callId } = await invite(alice, oneToOneId, carol);
    await h.roomService.blockUser(await privateRoom(h, bob, carol), carol.id, bob.id);

    expect((await errorOf(carol.client, 'group-call:join', { callId, device: carol.device })).code).toBe('groupCall.inviteRefused');
    expect(LIVE_STATES).toContain(await stateOfCall(h, oneToOneId));
    expect(await liveRows(h, callId)).toEqual([]);
  });

  it('echoes the clientTempId of an invite on every refusal', async () => {
    const h = await setup();
    const { alice, carol, oneToOneId } = await upgradeScene(h);
    const dave = await member(h, 'Daveo');
    const tagged = (invitee: Member) => ({ ...inviteOf(alice, oneToOneId, invitee), clientTempId: invitee.id });

    const invalid = await errorOf(alice.client, 'group-call:invite', { ...tagged(carol), envelope: '' });
    expect(invalid).toMatchObject({ code: 'validation.invalidPayload', clientTempId: carol.id });
    expect(await errorOf(alice.client, 'group-call:invite', tagged(dave))).toMatchObject({ code: 'groupCall.inviteRefused', clientTempId: dave.id });
    vi.spyOn(CallRateLimiter.prototype, 'canStart').mockReturnValue(false);
    expect(await errorOf(alice.client, 'group-call:invite', tagged(carol))).toMatchObject({ code: 'call.rateLimited', clientTempId: carol.id });
    expect(await errorOf(alice.client, 'group-call:invite', { ...inviteOf(alice, oneToOneId, carol), clientTempId: 'x'.repeat(201) })).not.toHaveProperty('clientTempId');
  });

  it('answers peerBusy for an invitee in another call', async () => {
    const h = await setup();
    const { alice, carol, oneToOneId } = await upgradeScene(h);
    const dave = await member(h, 'Daveo');
    await oneToOne(carol, dave, await privateRoom(h, carol, dave));

    expect((await errorOf(alice.client, 'group-call:invite', inviteOf(alice, oneToOneId, carol))).code).toBe('call.peerBusy');
  });

  it('cancels pending invites when the 1:1 ends', async () => {
    const h = await setup();
    const { alice, carol, oneToOneId } = await upgradeScene(h);
    const { callId } = await invite(alice, oneToOneId, carol);

    const ringEnded = waitForEvent(carol.client, 'group-call:ring-ended');
    alice.client.emit('call:hangup', { callId: oneToOneId });

    expect(await ringEnded).toEqual({ callId });
    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'ended', endReason: 'cancelled' });
    expect((await errorOf(carol.client, 'group-call:join', { callId, device: carol.device })).code).toBe('groupCall.invalidState');
  });

  it('keeps the 1:1 when leases are refused at accept', async () => {
    const h = await setup();
    const { alice, carol, roomAB, oneToOneId } = await upgradeScene(h);
    clock.now += 59_000;
    const { callId } = await invite(alice, oneToOneId, carol);
    await settle();
    await meterAt(h, 860 * GB, 2_000);
    const aliceUpdates = collectEvents<InviteUpdate>(alice.client, 'group-call:invite-update');
    const carolTab = await tab(h, carol);
    const ringEndedOnOtherTab = waitForEvent(carolTab, 'group-call:ring-ended');

    expect((await errorOf(carol.client, 'group-call:join', { callId, device: carol.device })).code).toBe('groupCall.unavailable');
    expect(await ringEndedOnOtherTab).toEqual({ callId });
    await settle();
    expect(aliceUpdates).toEqual([{ callId, inviteeId: carol.id, outcome: 'expired' }]);
    expect(await h.groupCallRepository.findRingingInvite(callId, carol.id, new Date(clock.now).toISOString())).toBeNull();
    expect(LIVE_STATES).toContain(await stateOfCall(h, oneToOneId));
    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'pending' });
    expect(await liveRows(h, callId)).toEqual([]);
    alice.client.emit('call:hangup', { callId: oneToOneId });
    await settle();
    expect(await systemEventsIn(h, roomAB)).toEqual(['call.ended']);
  });

  it('refuses a new upgrade invite at 85% without touching the 1:1', async () => {
    const h = await setup();
    const { alice, carol, oneToOneId } = await upgradeScene(h);
    await meterAt(h, 860 * GB);

    expect((await errorOf(alice.client, 'group-call:invite', inviteOf(alice, oneToOneId, carol))).code).toBe('groupCall.unavailable');
    expect(await h.groupCallRepository.findLiveBySource(oneToOneId)).toBeNull();
    expect(LIVE_STATES).toContain(await stateOfCall(h, oneToOneId));
  });

  it('does not upgrade when the 1:1 was hung up in the same millisecond', async () => {
    const h = await setup();
    const { bob, carol, oneToOneId, alice } = await upgradeScene(h);
    const { callId } = await invite(alice, oneToOneId, carol);
    const realEnd = h.callRepository.end.bind(h.callRepository);
    vi.spyOn(h.callRepository, 'end').mockImplementationOnce(async (id, fromState, reason, endedAtIso, options) => {
      await realEnd(id, fromState, 'completed', endedAtIso);
      return realEnd(id, fromState, reason, endedAtIso, options);
    });
    const bobUpgraded = collectEvents(bob.client, 'group-call:upgraded');

    expect((await errorOf(carol.client, 'group-call:join', { callId, device: carol.device })).code).toBe('call.invalidState');
    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'pending' });
    expect(await liveRows(h, callId)).toEqual([]);
    expect(await h.groupCallRepository.isUserInCall(carol.id)).toBe(false);
    expect(bobUpgraded).toEqual([]);
  });

  it('keeps the 1:1 when the pending call is cancelled while the invite is being accepted', async () => {
    const h = await setup();
    const { alice, carol, oneToOneId } = await upgradeScene(h);
    const { callId } = await invite(alice, oneToOneId, carol);
    const realEnd = h.callRepository.end.bind(h.callRepository);
    vi.spyOn(h.callRepository, 'end').mockImplementationOnce(async (...args) => {
      await h.groupCallRepository.end(callId, 'cancelled', new Date(clock.now).toISOString(), clock.now);
      return realEnd(...args);
    });

    expect((await errorOf(carol.client, 'group-call:join', { callId, device: carol.device })).code).toBe('call.invalidState');
    expect(LIVE_STATES).toContain(await stateOfCall(h, oneToOneId));
    expect(await liveRows(h, callId)).toEqual([]);
  });

  it('lets a later participant invite, up to 8 seats including pending invites', async () => {
    const h = await setup();
    const { carol, callId } = await upgraded(h);
    const dave = await member(h, 'Daveo');
    await privateRoom(h, carol, dave);
    await invite(carol, callId, dave);
    const daveState = await join(dave, callId);
    expect(daveState.participants).toHaveLength(4);

    const guests: Member[] = [];
    for (let index = 0; index < 5; index += 1) {
      const guest = await member(h, `Guest${index}`);
      await privateRoom(h, dave, guest);
      guests.push(guest);
    }
    for (const guest of guests.slice(0, 4)) {
      await invite(dave, callId, guest);
    }

    expect((await errorOf(dave.client, 'group-call:invite', inviteOf(dave, callId, guests[4]!))).code).toBe('groupCall.full');
    expect(media(h).grants.filter((grant) => grant.purpose === 'join').length).toBe(1);
  });

  it('replaces a still ringing invite with a fresh one from whoever repeats it', async () => {
    const h = await setup();
    const { alice, bob, carol, oneToOneId } = await upgradeScene(h);
    await privateRoom(h, bob, carol);
    const first = await invite(alice, oneToOneId, carol);
    clock.now += 40_000;

    const again = await invite(bob, oneToOneId, carol);

    expect(again).toEqual({ ...first, invitedBy: bob.id, ringExpiresAt: new Date(clock.now + 45_000).toISOString() });
    const ringing = await h.groupCallRepository.ringingInvites(first.callId, new Date(clock.now).toISOString());
    expect(ringing.map((row) => row.inviterId)).toEqual([bob.id]);
  });

  it('keeps the participant and the invite when a join fails after it was written', async () => {
    const h = await setup();
    const { carol, callId } = await upgraded(h);
    const dave = await member(h, 'Daveo');
    await privateRoom(h, carol, dave);
    await invite(carol, callId, dave);
    vi.spyOn(h.groupCallRepository, 'bumpEpoch').mockRejectedValueOnce(new Error('database blip'));
    const ringEnded = collectEvents(dave.client, 'group-call:ring-ended');

    await errorOf(dave.client, 'group-call:join', { callId, device: dave.device });
    await settle();

    expect((await liveRows(h, callId)).map((row) => row.userId)).toContain(dave.id);
    expect(await h.groupCallRepository.findRingingInvite(callId, dave.id, new Date(clock.now).toISOString())).not.toBeNull();
    expect(ringEnded).toEqual([]);
  });

  it('rings again when an expired invite was not swept yet', async () => {
    const h = await setup();
    const { alice, carol, oneToOneId } = await upgradeScene(h);
    const first = await invite(alice, oneToOneId, carol);
    clock.now += 46_000;

    const again = await invite(alice, oneToOneId, carol);

    expect(again.callId).toBe(first.callId);
    expect(again.ringExpiresAt).toBe(new Date(clock.now + 45_000).toISOString());
  });

  it('tells the inviters when an invite is declined or expires', async () => {
    const h = await setup();
    const { alice, bob, carol, oneToOneId } = await upgradeScene(h);
    const dave = await member(h, 'Daveo');
    await privateRoom(h, alice, dave);
    const { callId } = await invite(alice, oneToOneId, carol);
    await invite(alice, oneToOneId, dave);
    await settle();
    const bobUpdates = collectEvents<InviteUpdate>(bob.client, 'group-call:invite-update');

    carol.client.emit('group-call:decline', { callId });
    await settle();
    clock.now += 45_000;
    await h.groupCallService.runMaintenance();
    await settle();

    expect(bobUpdates).toEqual([
      { callId, inviteeId: carol.id, outcome: 'declined' },
      { callId, inviteeId: dave.id, outcome: 'expired' },
    ]);
  });

  it('refuses invites into room calls', async () => {
    const h = await setup();
    const [alice, bob, carol] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol')];
    await privateRoom(h, alice, carol);
    const callId = await start(alice, await groupOf(h, alice, [bob]));

    expect((await errorOf(alice.client, 'group-call:invite', inviteOf(alice, callId, carol))).code).toBe('groupCall.notAllowed');
  });

  it('makes the blocker leave a private call when both are in it, but leaves room calls alone', async () => {
    const h = await setup();
    const { alice, carol, callId } = await upgraded(h);
    const left = waitForEvent(alice.client, 'group-call:left');

    await h.groupCallService.onUserBlocked(alice.id, carol.id);

    expect(await left).toEqual({ callId, reason: 'blocked' });
    expect((await liveRows(h, callId)).map((row) => row.userId)).not.toContain(alice.id);

    const [dave, erin] = [await member(h, 'Daveo'), await member(h, 'Erinn')];
    const roomCallId = await start(dave, await groupOf(h, dave, [erin]));
    await join(erin, roomCallId);
    await h.groupCallService.onUserBlocked(dave.id, erin.id);
    expect((await liveRows(h, roomCallId)).map((row) => row.userId).sort()).toEqual([dave.id, erin.id].sort());
  });

  it('makes the blocker leave a private call when the block arrives over the socket', async () => {
    const h = await setup();
    const { alice, bob, roomAB, callId } = await upgraded(h);
    const left = waitForEvent(alice.client, 'group-call:left');

    alice.client.emit('user:block', { roomId: roomAB, blockedUserId: bob.id });

    expect(await left).toEqual({ callId, reason: 'blocked' });
    expect((await liveRows(h, callId)).map((row) => row.userId)).not.toContain(alice.id);
  });
});

async function inviteStates(h: Harness, callId: string, inviteeId: string): Promise<string[]> {
  const rows = await h.db.select().from(groupCallInvites).where(and(eq(groupCallInvites.callId, callId), eq(groupCallInvites.inviteeId, inviteeId)));
  return rows.map((row) => row.state);
}

describe('upgrade and invite review fixes', () => {
  it('removes without a reason and cancels the ring when a block lands during the upgrade write', async () => {
    const h = await setup();
    const { alice, bob, carol, oneToOneId } = await upgradeScene(h);
    const { callId } = await invite(alice, oneToOneId, carol);
    const carolTab = await tab(h, carol);
    const realEnd = h.callRepository.end.bind(h.callRepository);
    vi.spyOn(h.callRepository, 'end').mockImplementationOnce(async (...args) => {
      const ended = await realEnd(...args);
      await h.roomService.blockUser(await privateRoom(h, bob, carol), bob.id, carol.id);
      return ended;
    });
    const left = waitForEvent(carol.client, 'group-call:left');
    const ringEnded = waitForEvent(carolTab, 'group-call:ring-ended');
    await settle();
    const aliceUpdates = collectEvents<InviteUpdate>(alice.client, 'group-call:invite-update');
    const bobUpdates = collectEvents<InviteUpdate>(bob.client, 'group-call:invite-update');
    const carolUpdates = collectEvents<InviteUpdate>(carol.client, 'group-call:invite-update');

    expect((await errorOf(carol.client, 'group-call:join', { callId, device: carol.device })).code).toBe('groupCall.inviteRefused');
    expect(await left).toEqual({ callId, reason: 'removed' });
    expect(await ringEnded).toEqual({ callId });
    await settle();
    expect(aliceUpdates).toEqual([{ callId, inviteeId: carol.id, outcome: 'expired' }]);
    expect(bobUpdates).toEqual([{ callId, inviteeId: carol.id, outcome: 'expired' }]);
    expect(carolUpdates).toEqual([]);
    expect(await inviteStates(h, callId, carol.id)).toEqual(['cancelled']);
    expect((await liveRows(h, callId)).map((row) => row.userId).sort()).toEqual([alice.id, bob.id].sort());
  });

  it('removes without a reason and cancels the ring when a block lands during a join write', async () => {
    const h = await setup();
    const { alice, carol, callId } = await upgraded(h);
    const dave = await member(h, 'Daveo');
    await privateRoom(h, carol, dave);
    await invite(carol, callId, dave);
    const realJoin = h.groupCallRepository.join.bind(h.groupCallRepository);
    vi.spyOn(h.groupCallRepository, 'join').mockImplementationOnce(async (...args) => {
      const outcome = await realJoin(...args);
      await h.roomService.blockUser(await privateRoom(h, alice, dave), dave.id, alice.id);
      return outcome;
    });
    const left = waitForEvent(dave.client, 'group-call:left');
    await settle();
    const carolUpdates = collectEvents<InviteUpdate>(carol.client, 'group-call:invite-update');
    const daveUpdates = collectEvents<InviteUpdate>(dave.client, 'group-call:invite-update');

    expect((await errorOf(dave.client, 'group-call:join', { callId, device: dave.device })).code).toBe('groupCall.inviteRefused');
    expect(await left).toEqual({ callId, reason: 'removed' });
    await settle();
    expect(carolUpdates).toEqual([{ callId, inviteeId: dave.id, outcome: 'expired' }]);
    expect(daveUpdates).toEqual([]);
    expect(await inviteStates(h, callId, dave.id)).toEqual(['cancelled']);
    expect((await liveRows(h, callId)).map((row) => row.userId)).not.toContain(dave.id);
  });

  it('upgrades a 1:1 that became active between the read and the batch', async () => {
    const h = await setup();
    const { bob, carol, oneToOneId, alice } = await upgradeScene(h);
    const { callId } = await invite(alice, oneToOneId, carol);
    expect(await stateOfCall(h, oneToOneId)).toBe('accepted');
    const realEnd = h.callRepository.end.bind(h.callRepository);
    vi.spyOn(h.callRepository, 'end').mockImplementationOnce(async (...args) => {
      await h.callRepository.markActive(oneToOneId);
      return realEnd(...args);
    });
    const bobUpgraded = waitForEvent(bob.client, 'group-call:upgraded');

    await join(carol, callId);

    expect(await bobUpgraded).toEqual({ fromCallId: oneToOneId, callId });
    expect(await stateOfCall(h, oneToOneId)).toBe('ended');
    expect((await liveRows(h, callId)).map((row) => row.userId).sort()).toEqual([alice.id, bob.id, carol.id].sort());
  });

  it.each([
    ['refused', { granted: false, leases: new Map() }],
    ['partial', { granted: true, leases: new Map() }],
  ])('keeps the 1:1 when available() passes but the lease grant is %s', async (_label, result) => {
    const h = await setup();
    const { alice, carol, oneToOneId } = await upgradeScene(h);
    const { callId } = await invite(alice, oneToOneId, carol);
    const grant = vi.spyOn(media(h), 'grantLeases').mockResolvedValueOnce(result);

    expect((await errorOf(carol.client, 'group-call:join', { callId, device: carol.device })).code).toBe('groupCall.unavailable');
    expect(grant).toHaveBeenCalledOnce();
    expect(LIVE_STATES).toContain(await stateOfCall(h, oneToOneId));
    expect(await h.groupCallRepository.findById(callId)).toMatchObject({ state: 'pending' });
    expect(await liveRows(h, callId)).toEqual([]);
  });

  it('reads no group call data when a 1:1 ends with group calls off', async () => {
    const h = await setup({ enabled: false });
    const [alice, bob] = [await member(h, 'Alice'), await member(h, 'Bobby')];
    const oneToOneId = await oneToOne(alice, bob, await privateRoom(h, alice, bob));
    const lookup = vi.spyOn(h.groupCallRepository, 'findLiveBySource');
    const ended = waitForEvent(bob.client, 'call:ended');

    alice.client.emit('call:hangup', { callId: oneToOneId });

    await ended;
    await settle();
    expect(lookup).not.toHaveBeenCalled();
  });
});
