import { afterEach, describe, expect, it } from 'vitest';
import type { GroupCallRoomCallEntry, GroupCallRoomStatusPayload } from '@/modules/group-calls/group-call.events.js';
import {
  clock,
  closeScenario,
  ENVELOPE,
  groupOf,
  join,
  leave,
  member,
  newDevice,
  oneToOne,
  privateRoom,
  setup,
  start,
  tab,
  type Harness,
  type Member,
} from './support/group-call-scenario.js';
import { collectEvents, settle, waitForEvent } from './support/socket-harness.js';

afterEach(closeScenario);

const STATUS = 'group-call:room-status';

function rostersOf(statuses: GroupCallRoomStatusPayload[]): (string[] | null)[] {
  return statuses.map((status) => status.call?.participants ?? null);
}

async function roomCallsOf(user: Member): Promise<GroupCallRoomCallEntry[]> {
  const result = waitForEvent<{ calls: GroupCallRoomCallEntry[] }>(user.client, 'group-call:room-calls-result');
  user.client.emit('group-call:room-calls');
  return (await result).calls;
}

async function fourMembers(h: Harness) {
  const [alice, bob, carol, dave] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol'), await member(h, 'Daveo')];
  const roomId = await groupOf(h, alice, [bob, carol, dave]);
  return { alice, bob, carol, dave, roomId };
}

describe('room call status', () => {
  it('tells a member who is not in the call when it starts, changes and ends', async () => {
    const h = await setup();
    const { alice, bob, carol, dave, roomId } = await fourMembers(h);
    const daveStatuses = collectEvents<GroupCallRoomStatusPayload>(dave.client, STATUS);
    const startedAt = new Date(clock.now).toISOString();

    const callId = await start(alice, roomId);
    await settle();
    expect(daveStatuses).toEqual([{ roomId, call: { callId, kind: 'video', participants: [alice.id], startedAt } }]);

    await join(bob, callId);
    await settle();
    expect(rostersOf(daveStatuses)).toEqual([[alice.id], [alice.id, bob.id]]);

    await join(carol, callId);
    await settle();
    await leave(carol, callId);
    await leave(bob, callId);
    expect(rostersOf(daveStatuses)).toEqual([[alice.id], [alice.id, bob.id], [alice.id, bob.id, carol.id], [alice.id, bob.id], [alice.id]]);

    await leave(alice, callId);
    expect(rostersOf(daveStatuses)).toEqual([[alice.id], [alice.id, bob.id], [alice.id, bob.id, carol.id], [alice.id, bob.id], [alice.id], null]);
    expect(daveStatuses.at(-1)).toEqual({ roomId, call: null });
  });

  it('reaches every socket of every member, in the call or not', async () => {
    const h = await setup();
    const { alice, bob, dave, roomId } = await fourMembers(h);
    const daveOtherTab = await tab(h, dave);
    const aliceStatuses = collectEvents<GroupCallRoomStatusPayload>(alice.client, STATUS);
    const bobStatuses = collectEvents<GroupCallRoomStatusPayload>(bob.client, STATUS);
    const daveStatuses = collectEvents<GroupCallRoomStatusPayload>(dave.client, STATUS);
    const daveTabStatuses = collectEvents<GroupCallRoomStatusPayload>(daveOtherTab, STATUS);

    await start(alice, roomId);
    await settle();

    expect(aliceStatuses).toHaveLength(1);
    expect(bobStatuses).toHaveLength(1);
    expect(daveStatuses).toHaveLength(1);
    expect(daveTabStatuses).toEqual(daveStatuses);
  });

  it('does not announce again when a participant only moves to another device', async () => {
    const h = await setup();
    const { alice, bob, dave, roomId } = await fourMembers(h);
    const callId = await start(alice, roomId);
    await join(bob, callId);
    await settle();
    const daveStatuses = collectEvents<GroupCallRoomStatusPayload>(dave.client, STATUS);

    await join(bob, callId, await tab(h, bob), newDevice());
    await settle();

    expect(daveStatuses).toHaveLength(0);
  });

  it('stops telling a member who was removed from the room, and clears what they saw', async () => {
    const h = await setup();
    const { alice, bob, carol, roomId } = await fourMembers(h);
    const callId = await start(alice, roomId);
    await settle();
    const bobStatuses = collectEvents<GroupCallRoomStatusPayload>(bob.client, STATUS);

    await h.roomService.removeMember(roomId, alice.id, bob.id);
    await h.groupCallService.onRoomMemberRemoved(roomId, bob.id);
    await settle();
    expect(bobStatuses).toEqual([{ roomId, call: null }]);

    await join(carol, callId);
    await settle();
    expect(bobStatuses).toHaveLength(1);
  });

  it('never announces a private call', async () => {
    const h = await setup();
    const [alice, bob, carol] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol')];
    const roomAB = await privateRoom(h, alice, bob);
    await privateRoom(h, alice, carol);
    const oneToOneId = await oneToOne(alice, bob, roomAB);
    const statuses = [alice, bob, carol].map((user) => collectEvents<GroupCallRoomStatusPayload>(user.client, STATUS));

    const incoming = waitForEvent<{ callId: string }>(carol.client, 'group-call:incoming');
    alice.client.emit('group-call:invite', { callId: oneToOneId, inviteeId: carol.id, envelope: ENVELOPE, device: alice.device });
    const { callId } = await incoming;
    await join(carol, callId);
    await leave(carol, callId);
    await settle();

    expect(statuses.flat()).toHaveLength(0);
  });
});

describe('room calls request', () => {
  it('lists the live calls of the rooms of the requester only', async () => {
    const h = await setup();
    const [alice, bob, carol, dave, erin] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol'), await member(h, 'Daveo'), await member(h, 'Erinn')];
    const firstRoom = await groupOf(h, alice, [bob]);
    const secondRoom = await groupOf(h, carol, [dave]);
    await groupOf(h, alice, [erin]);
    const startedAt = new Date(clock.now).toISOString();
    const firstCall = await start(alice, firstRoom);
    const secondCall = await start(carol, secondRoom);
    await join(dave, secondCall);

    expect(await roomCallsOf(bob)).toEqual([{ roomId: firstRoom, callId: firstCall, kind: 'video', participants: [alice.id], startedAt }]);
    expect(await roomCallsOf(dave)).toEqual([{ roomId: secondRoom, callId: secondCall, kind: 'video', participants: [carol.id, dave.id], startedAt }]);
    expect((await roomCallsOf(alice)).map((entry) => entry.roomId)).toEqual([firstRoom]);
    expect(await roomCallsOf(erin)).toEqual([]);
    expect(await roomCallsOf(await member(h, 'Mallory'))).toEqual([]);
  });

  it('forgets a call once it has ended', async () => {
    const h = await setup();
    const { alice, bob, roomId } = await fourMembers(h);
    const callId = await start(alice, roomId);
    expect(await roomCallsOf(bob)).toHaveLength(1);

    await leave(alice, callId);

    expect(await roomCallsOf(bob)).toEqual([]);
  });

  it('answers with an empty list when group calls are disabled', async () => {
    const h = await setup({ enabled: false });
    const alice = await member(h, 'Alice');
    const bob = await member(h, 'Bobby');
    await groupOf(h, alice, [bob]);
    const statuses = collectEvents<GroupCallRoomStatusPayload>(bob.client, STATUS);

    expect(await roomCallsOf(alice)).toEqual([]);
    await settle();

    expect(statuses).toHaveLength(0);
  });
});
