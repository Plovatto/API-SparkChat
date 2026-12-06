import { afterEach, describe, expect, it } from 'vitest';
import type { GroupCallStatePayload } from '@/modules/group-calls/group-call.events.js';
import { closeScenario, errorOf, groupOf, ids, join, liveRows, member, newDevice, setup, start, stateWith, tab } from './support/group-call-scenario.js';
import { collectEvents, settle, waitForEvent } from './support/socket-harness.js';

afterEach(closeScenario);

async function callWithOtherDevice() {
  const h = await setup();
  const [alice, bob, carol] = [await member(h, 'Alice'), await member(h, 'Bobby'), await member(h, 'Carol')];
  const roomId = await groupOf(h, alice, [bob, carol]);
  const callId = await start(alice, roomId);
  const bobPhone = await tab(h, bob);
  const phoneState = stateWith(bobPhone, (state) => state.callId === callId && ids(state).includes(bob.id));
  await join(bob, callId);
  return { h, alice, bob, carol, callId, bobPhone, phoneState: await phoneState };
}

describe('group call on another device of the same user', () => {
  it('tells the other signed-in sockets of the user when the participation starts, answers their sync without resumable and tells them when it ends', async () => {
    const { bob, callId, bobPhone, phoneState } = await callWithOtherDevice();
    expect(phoneState.resumable).toBeUndefined();

    const synced = waitForEvent<GroupCallStatePayload | null>(bobPhone, 'group-call:state');
    bobPhone.emit('group-call:sync', { device: newDevice() });
    const answer = await synced;
    expect(answer?.callId).toBe(callId);
    expect(ids(answer)).toContain(bob.id);
    expect(answer?.resumable).toBeUndefined();

    const transferred = collectEvents(bob.client, 'group-call:transferred');
    const phoneLeft = waitForEvent(bobPhone, 'group-call:left');
    bob.client.emit('group-call:leave', { callId });
    expect(await phoneLeft).toEqual({ callId, reason: 'left' });
    expect(transferred).toEqual([]);
  });

  it('refuses a plain leave from another live socket of the user and keeps the participation', async () => {
    const { h, bob, callId, bobPhone } = await callWithOtherDevice();

    const error = await errorOf(bobPhone, 'group-call:leave', { callId });

    expect(error.code).toBe('groupCall.notParticipant');
    expect((await liveRows(h, callId)).map((row) => row.userId)).toContain(bob.id);
  });

  it('ends the participation of the user from another of their sockets with force', async () => {
    const { h, alice, bob, callId, bobPhone } = await callWithOtherDevice();

    const boundLeft = waitForEvent(bob.client, 'group-call:left');
    const phoneLeft = waitForEvent(bobPhone, 'group-call:left');
    const aliceState = stateWith(alice.client, (state) => state.callId === callId && !ids(state).includes(bob.id));
    bobPhone.emit('group-call:leave', { callId, force: true });

    expect(await boundLeft).toEqual({ callId, reason: 'left' });
    expect(await phoneLeft).toEqual({ callId, reason: 'left' });
    expect(ids(await aliceState)).toEqual([alice.id]);
    expect((await liveRows(h, callId)).map((row) => row.userId)).toEqual([alice.id]);
  });

  it('never lets another account end a participation with force', async () => {
    const { h, bob, carol, callId } = await callWithOtherDevice();

    const error = await errorOf(carol.client, 'group-call:leave', { callId, force: true });
    await settle();

    expect(error.code).toBe('groupCall.notParticipant');
    expect((await liveRows(h, callId)).map((row) => row.userId)).toContain(bob.id);
  });

  it('moves the participation to the other device when it joins and tells the old one', async () => {
    const { h, bob, callId, bobPhone } = await callWithOtherDevice();
    const phoneDevice = newDevice();

    const transferred = waitForEvent(bob.client, 'group-call:transferred');
    const oldDeviceState = stateWith(bob.client, (state) => state.callId === callId && ids(state).includes(bob.id));
    await join(bob, callId, bobPhone, phoneDevice);

    expect(await transferred).toEqual({ callId });
    expect((await oldDeviceState).resumable).toBeUndefined();
    expect((await liveRows(h, callId)).find((row) => row.userId === bob.id)?.deviceToken).toBe(phoneDevice);
  });
});
