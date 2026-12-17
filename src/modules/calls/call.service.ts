import type { SQL } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { logger } from '../../config/logger.js';
import { isUniqueViolation } from '../../database/unique-violation.js';
import { AppError } from '../../lib/app-error.js';
import { KeyedSerialQueue } from '../../lib/keyed-serial-queue.js';
import { KeyedTimers, type ScheduleTimer } from '../../lib/keyed-timers.js';
import type { AppServer } from '../../sockets/events.js';
import { emitToUser, isUserSocket, joinUserSocketsToRoom, listUserSockets, userRoom } from '../../sockets/user-sockets.js';
import { INITIAL_MESSAGES_LIMIT, systemEvent, type MessageService } from '../messages/index.js';
import type { RoomRecord, RoomService } from '../rooms/index.js';
import { ASSISTANT_USER_ID } from '../users/index.js';
import { exceedsUserLimits, userLimitWindows, type CallBudget } from './call-budget.js';
import type { CallMediaState, CallServerToClientEvents, CallStatePayload } from './call.events.js';
import { CallDeclineTokens } from './call-decline-token.js';
import type { CallRateLimiter } from './call.rate-limiter.js';
import type { CallRepository } from './call.repository.js';
import { isLiveState, LIVE_CALL_STATES, peerRoleOf, transition, type CallEvent } from './call.state.js';
import {
  HEARTBEAT_TIMEOUT_MS,
  LONG_CALL_MS,
  PEER_PRESENCE_MS,
  PEER_RESUME_GRACE_MS,
  TAKEOVER_SILENCE_MS,
  TRANSFER_PENDING_MS,
  MAX_ENVELOPE_LENGTH,
  RESTART_GRACE_MS,
  RING_TIMEOUT_MS,
  TURN_TTL_SECONDS,
  UNLOAD_LEAVE_GRACE_DIRECT_MS,
  type CallDegrade,
  type CallEndReason,
  type CallKind,
  type CallRecord,
  type CallRole,
  type GroupCallBridge,
  type IceServer,
} from './call.types.js';
import { SignalQueue } from './call.signal-queue.js';
import { TurnCredentialStore, type HeldCredential } from './turn-credential-store.js';
import {
  issueCommittedCredential,
  revokeRetiredUsernames,
  revokeUsernames,
  splitUsernames,
  STUN_ONLY_SERVERS,
  type TurnProvider,
} from './turn-credentials.js';

const SWEEP_INTERVAL_MS = 2000;
const REVOKE_SWEEP_BATCH = 50;
const ABANDONED_CALL_MS = 20_000;

export interface CallActor {
  userId: string;
  socketId: string;
}

export interface CallPushNotifier {
  incomingCall(input: { userId: string; callId: string; roomId: string; kind: CallKind; ringExpiresAtMs: number; declineToken?: string; group?: true }): void;
  callEnded(input: { userId: string; callId: string; reason: CallEndReason | 'answered' }): void;
}

export interface CallServiceOptions {
  enabled?: boolean;
  now?: () => number;
  push?: CallPushNotifier;
  declineTokens?: CallDeclineTokens;
  groups?: GroupCallBridge;
  schedule?: ScheduleTimer;
}

export interface IceServersResult {
  callId: string;
  iceServers: IceServer[];
  expiresAt: string;
  relayOnly: boolean;
  degrade: CallDegrade;
}

export interface CallConfig {
  enabled: boolean;
  relayAvailable: boolean;
  degrade: CallDegrade;
  groups?: true;
}

export interface CallHandOver {
  guard: SQL;
  statements(call: CallRecord, endedAtIso: string): BatchItem<'sqlite'>[];
  announce(ended: CallRecord): void;
}

export interface HandOverParticipant {
  userId: string;
  socketId: string | null;
  device: string | null;
  authSessionId: string | null;
  groupCapable: boolean;
}

export interface HandOverSource {
  callId: string;
  kind: CallKind;
  participants: HandOverParticipant[];
}

interface GroupCapableSocket {
  socketId: string;
  authSessionId: string;
}

interface SocketBindings {
  caller?: string;
  callee?: string;
}

interface CredentialOwner {
  callId: string;
  role: CallRole;
}

function roleOf(call: CallRecord, userId: string): CallRole | null {
  if (call.callerId === userId) {
    return 'caller';
  }
  return call.calleeId === userId ? 'callee' : null;
}

function peerOf(call: CallRecord, role: CallRole): string {
  return role === 'caller' ? call.calleeId : call.callerId;
}

export class CallService {
  private readonly bindings = new Map<string, SocketBindings>();
  private readonly beats = new Map<string, Partial<Record<CallRole, number>>>();
  private readonly mediaStates = new Map<string, Partial<Record<CallRole, CallMediaState>>>();
  private readonly connectedAt = new Map<string, number>();
  private readonly pendingTransfers = new Map<string, { role: CallRole; socketId: string; startedAt: number; envelope: string; delivered: boolean }>();
  private readonly ringingInvites = new Map<string, IncomingCallPayload>();
  private readonly signalQueue = new SignalQueue();
  private readonly socketDevices = new Map<string, string>();
  private readonly boundDevices = new Map<string, Partial<Record<CallRole, string>>>();
  private readonly groupCapable = new Map<string, Partial<Record<CallRole, GroupCapableSocket>>>();
  private readonly liveCalls = new Map<string, CallRecord>();
  private readonly credentials = new TurnCredentialStore<CredentialOwner>(credentialKey);
  private readonly issuance = new KeyedSerialQueue();
  private readonly unloadTimers: KeyedTimers;
  private readonly now: () => number;
  private readonly enabled: boolean;
  private readonly graceUntil: number;
  private readonly push: CallPushNotifier | null;
  private readonly declineTokens: CallDeclineTokens;
  private readonly groups: GroupCallBridge | null;

  constructor(
    private readonly io: AppServer,
    private readonly repository: CallRepository,
    private readonly roomService: RoomService,
    private readonly messageService: MessageService,
    private readonly budget: CallBudget,
    private readonly limiter: CallRateLimiter,
    private readonly turnProvider: TurnProvider | null,
    options: CallServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.enabled = options.enabled ?? true;
    this.graceUntil = this.now() + RESTART_GRACE_MS;
    this.push = options.push ?? null;
    this.declineTokens = options.declineTokens ?? new CallDeclineTokens({ now: this.now });
    this.groups = options.groups ?? null;
    this.unloadTimers = new KeyedTimers((err, key) => logger.error({ err, key }, 'Failed to leave a call after its tab closed'), options.schedule);
  }

  async getConfig(): Promise<CallConfig> {
    if (!this.enabled) {
      return { enabled: false, relayAvailable: false, degrade: 'none' };
    }
    const snapshot = await this.budget.snapshot();
    return {
      enabled: true,
      relayAvailable: this.turnProvider !== null && snapshot.relayAvailable,
      degrade: snapshot.degrade,
      ...(this.groups?.enabled() ? { groups: true as const } : {}),
    };
  }

  startMaintenance(): () => void {
    const timer = setInterval(() => {
      this.runMaintenance().catch((err: unknown) => {
        logger.error({ err }, 'Call maintenance failed');
      });
    }, SWEEP_INTERVAL_MS);
    timer.unref();
    return () => {
      clearInterval(timer);
      this.unloadTimers.clear();
    };
  }

  noteDevice(actor: CallActor, device: string | undefined): void {
    if (device) {
      this.socketDevices.set(actor.socketId, device);
    }
  }

  private rememberBoundDevice(callId: string, role: CallRole, socketId: string): void {
    const devices = this.boundDevices.get(callId) ?? {};
    const device = this.socketDevices.get(socketId);
    if (device) {
      devices[role] = device;
    } else {
      delete devices[role];
    }
    this.boundDevices.set(callId, devices);
  }

  private isSameDevice(call: CallRecord, role: CallRole, socketId: string): boolean {
    const device = this.socketDevices.get(socketId);
    return device !== undefined && this.boundDevices.get(call.id)?.[role] === device;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private isBoundSocketConnected(call: CallRecord, role: CallRole): boolean {
    return this.isSocketConnected(this.boundSocket(call, role));
  }

  private emitDeclinedElsewhere(call: CallRecord, exceptSocketId?: string): void {
    const room = this.io.in(userRoom(call.calleeId));
    (exceptSocketId === undefined ? room : room.except(exceptSocketId)).emit('call:declined-elsewhere', { callId: call.id });
  }

  private isSocketConnected(socketId: string | undefined): socketId is string {
    return socketId !== undefined && this.io.sockets.sockets.has(socketId);
  }

  private async endAbandonedCall(userId: string): Promise<void> {
    const call = await this.repository.findOpenForUser(userId);
    if (!call || this.now() < this.graceUntil || !isLiveState(call.state) || this.hasConnectedParticipant(call)) {
      return;
    }
    const silentFor = this.now() - Math.max(this.lastBeatOfAny(call), this.connectedAt.get(call.id) ?? 0);
    if (silentFor < ABANDONED_CALL_MS) {
      return;
    }
    await this.finish(call.id, { type: 'heartbeat-timeout' });
  }

  private purgeSocketDevices(): void {
    for (const socketId of this.socketDevices.keys()) {
      if (!this.io.sockets.sockets.has(socketId)) {
        this.socketDevices.delete(socketId);
      }
    }
  }

  async runMaintenance(): Promise<void> {
    this.purgeSocketDevices();
    this.expirePendingTransfers();
    await this.sweepOpenCalls();
    await this.sweepCredentials();
    await this.revokeRetiredCredentials();
    await this.enforceQuota();
    this.limiter.purge();
  }

  async start(actor: CallActor, input: { callId: string; roomId: string; kind: CallKind; envelope: string }): Promise<void> {
    this.requireEnabled();
    assertEnvelopeSize(input.envelope);

    const room = await this.roomService.getRoomById(input.roomId);
    const calleeId = room ? privateCallPeer(this.roomService, room, actor.userId) : null;
    if (!calleeId) {
      throw AppError.of('call.notAllowed');
    }

    if (!this.limiter.canStart(actor.userId, calleeId)) {
      throw AppError.of('call.rateLimited');
    }

    if (await this.repository.findById(input.callId)) {
      throw AppError.of('call.invalidState');
    }

    await this.sweepOpenCalls();

    const createdAtMs = this.now();
    const newCall = {
      id: input.callId,
      roomId: input.roomId,
      callerId: actor.userId,
      calleeId,
      kind: input.kind,
      createdAt: new Date(createdAtMs).toISOString(),
    };

    await this.endAbandonedCall(actor.userId);

    if (await this.isBusy(actor.userId)) {
      throw AppError.of('call.alreadyInCall');
    }

    if (await this.isBusy(calleeId)) {
      await this.rejectBusy(newCall);
      throw AppError.of('call.peerBusy');
    }

    if (!(await this.repository.insertIfBothFree(newCall))) {
      if (await this.isBusy(actor.userId)) {
        throw AppError.of('call.alreadyInCall');
      }
      await this.rejectBusy(newCall);
      throw AppError.of('call.peerBusy');
    }

    this.limiter.recordRing(input.callId, actor.userId);
    this.bindings.set(input.callId, { caller: actor.socketId });
    this.rememberBoundDevice(input.callId, 'caller', actor.socketId);
    const incoming: IncomingCallPayload = {
      callId: input.callId,
      roomId: input.roomId,
      kind: input.kind,
      callerId: actor.userId,
      envelope: input.envelope,
      ringExpiresAt: new Date(createdAtMs + RING_TIMEOUT_MS).toISOString(),
    };
    this.ringingInvites.set(input.callId, incoming);
    this.push?.incomingCall({
      userId: calleeId,
      callId: input.callId,
      roomId: input.roomId,
      kind: input.kind,
      ringExpiresAtMs: createdAtMs + RING_TIMEOUT_MS,
      declineToken: this.declineTokens.issue(calleeId, input.callId, createdAtMs + RING_TIMEOUT_MS),
    });
    try {
      if (room) {
        await this.revealRoom(room, newCall.createdAt);
      }
    } catch (err) {
      logger.error({ err, callId: input.callId }, 'Failed to reveal the room for an incoming call');
    }
    this.io.to(userRoom(calleeId)).emit('call:incoming', incoming);
  }

  async releaseSocket(socketId: string, userId: string): Promise<void> {
    this.socketDevices.delete(socketId);
    for (const [callId, pending] of this.pendingTransfers) {
      if (pending.socketId === socketId) {
        this.pendingTransfers.delete(callId);
      }
    }
    const call = await this.repository.findOpenForUser(userId);
    if (!call) {
      return;
    }
    const role = roleOf(call, userId);
    if (!role) {
      return;
    }
    const bound = this.boundSocket(call, role);
    const ringingCaller = call.state === 'ringing' && role === 'caller' && bound === socketId;
    if (bound !== socketId && !ringingCaller) {
      return;
    }
    const bindings = this.bindings.get(call.id);
    if (bindings) {
      delete bindings[role];
    }
    if (call.state === 'ringing' && role === 'callee') {
      return;
    }
    await this.finish(call.id, { type: 'hangup', by: role });
  }

  async endCallsBetween(userId: string, otherUserId: string): Promise<void> {
    const call = await this.repository.findOpenForUser(userId);
    if (!call || roleOf(call, otherUserId) === null) {
      return;
    }
    const role = roleOf(call, userId) ?? 'caller';
    await this.finish(call.id, call.state === 'ringing' && role === 'callee' ? { type: 'decline' } : { type: 'hangup', by: role });
  }

  async accept(actor: CallActor, input: { callId: string; envelope: string }): Promise<void> {
    this.requireEnabled();
    assertEnvelopeSize(input.envelope);

    const call = await this.requireParticipant(input.callId, actor.userId, 'callee');
    if (call.state === 'ringing' && this.now() - Date.parse(call.createdAt) >= RING_TIMEOUT_MS) {
      await this.finish(call.id, { type: 'ring-timeout' });
      throw AppError.of('call.invalidState');
    }

    const accepted = await this.repository.accept(
      call.id,
      actor.userId,
      actor.socketId,
      this.nowIso(),
      new Date(this.now() - RING_TIMEOUT_MS).toISOString(),
    );

    if (!accepted) {
      const current = await this.repository.findById(call.id);
      if (current && isLiveState(current.state)) {
        return;
      }
      throw AppError.of('call.invalidState');
    }

    this.ringingInvites.delete(call.id);
    this.limiter.recordConnected(call.id, call.callerId, call.calleeId);
    const bindings = this.bindings.get(call.id) ?? {};
    bindings.callee = actor.socketId;
    this.bindings.set(call.id, bindings);
    this.rememberBoundDevice(call.id, 'callee', actor.socketId);

    this.io.to(userRoom(call.callerId)).emit('call:accepted', { callId: call.id, envelope: input.envelope, deviceId: actor.socketId });
    this.io.to(actor.socketId).emit('call:accepted', { callId: call.id, envelope: input.envelope, deviceId: actor.socketId });
    this.io.in(userRoom(call.calleeId)).except(actor.socketId).emit('call:answered-elsewhere', { callId: call.id });
    this.push?.callEnded({ userId: call.calleeId, callId: call.id, reason: 'answered' });
  }

  async decline(actor: CallActor, callId: string): Promise<void> {
    this.requireEnabled();
    const call = await this.requireParticipant(callId, actor.userId, 'callee');
    if (call.state !== 'ringing') {
      throw AppError.of('call.invalidState');
    }
    const ended = await this.finish(callId, { type: 'decline' });
    if (ended) {
      this.emitDeclinedElsewhere(call, actor.socketId);
    }
  }

  async declineWithToken(input: { callId: string; token: string }): Promise<void> {
    this.requireEnabled();
    const verified = this.declineTokens.verify(input.token, input.callId);
    if (!verified) {
      throw AppError.of('call.notAllowed');
    }
    const call = await this.requireParticipant(input.callId, verified.userId, 'callee');
    if (call.state !== 'ringing') {
      throw AppError.of('call.invalidState');
    }
    const ended = await this.finish(call.id, { type: 'decline' });
    if (!ended) {
      throw AppError.of('call.invalidState');
    }
    this.emitDeclinedElsewhere(call);
  }

  async hangup(actor: CallActor, callId: string, force = false): Promise<void> {
    this.requireEnabled();
    const call = await this.requireParticipant(callId, actor.userId);
    if (call.state === 'ended') {
      return;
    }
    const role = roleOf(call, actor.userId);
    if (role && !force && isLiveState(call.state)) {
      if (!this.mayTakeOver(call, role, actor.socketId)) {
        throw AppError.of('call.notAllowed');
      }
    }
    if (role === 'caller' && call.state === 'ringing') {
      this.limiter.refundQuickCancel(callId);
    }
    const ended = await this.finish(callId, { type: 'hangup', by: role ?? 'caller' });
    if (ended && role === 'callee' && call.state === 'ringing') {
      this.emitDeclinedElsewhere(call, actor.socketId);
    }
  }

  async unload(actor: CallActor, callId: string): Promise<void> {
    if (!this.enabled) {
      return;
    }
    const bound = await this.boundOpenCall(actor, callId);
    if (bound?.role === 'caller' && bound.call.state === 'ringing') {
      await this.hangup(actor, callId);
      return;
    }
    if (bound) {
      this.unloadTimers.set(credentialKey({ callId, role: bound.role }), UNLOAD_LEAVE_GRACE_DIRECT_MS, () => this.leaveAfterUnload(actor, callId));
    }
  }

  private async leaveAfterUnload(actor: CallActor, callId: string): Promise<void> {
    if (await this.boundOpenCall(actor, callId)) {
      await this.hangup(actor, callId);
    }
  }

  private async boundOpenCall(actor: CallActor, callId: string): Promise<{ call: CallRecord; role: CallRole } | null> {
    const call = await this.repository.findById(callId);
    const role = call && call.state !== 'ended' ? roleOf(call, actor.userId) : null;
    return call && role && this.boundSocket(call, role) === actor.socketId ? { call, role } : null;
  }

  async transfer(actor: CallActor, input: { callId: string; envelope: string }): Promise<void> {
    this.requireEnabled();
    assertEnvelopeSize(input.envelope);
    const call = await this.requireParticipant(input.callId, actor.userId);
    const role = roleOf(call, actor.userId);
    if (!role) {
      throw AppError.of('call.notAllowed');
    }
    if (!isLiveState(call.state)) {
      throw AppError.of('call.invalidState');
    }
    const previous = this.boundSocket(call, role);
    if (previous === actor.socketId) {
      throw AppError.of('call.invalidState');
    }
    const peerRole = peerRoleOf(role);
    const peerSocket = this.boundSocket(call, peerRole);
    const peerConnected = this.isSocketConnected(peerSocket);
    if (!peerConnected && !this.isResumingTogether(call, role, actor.socketId)) {
      throw AppError.of('call.invalidState');
    }
    this.expirePendingTransfers();
    const pending = this.pendingTransfers.get(call.id);
    if (!peerConnected && pending?.role === peerRole && isUserSocket(this.io, pending.socketId, roleUserId(call, peerRole))) {
      this.clearPendingTransfer(call.id);
      await this.moveRole(call, role, actor.socketId);
      await this.moveRole(call, peerRole, pending.socketId);
      this.io.to(actor.socketId).emit('call:peer-transfer', { callId: call.id, from: roleUserId(call, peerRole), envelope: pending.envelope });
      this.io.to(pending.socketId).emit('call:peer-transfer', { callId: call.id, from: actor.userId, envelope: input.envelope });
      return;
    }
    if (pending && this.io.sockets.sockets.has(pending.socketId)) {
      throw AppError.of('call.invalidState');
    }
    if (!this.limiter.tryTransfer(call.id)) {
      throw AppError.of('call.rateLimited');
    }
    this.clearPendingTransfer(call.id);
    this.pendingTransfers.set(call.id, { role, socketId: actor.socketId, startedAt: this.now(), envelope: input.envelope, delivered: peerConnected });
    if (peerConnected) {
      this.io.to(peerSocket).emit('call:peer-transfer', { callId: call.id, from: actor.userId, envelope: input.envelope });
    }
  }

  private expirePendingTransfers(): void {
    const current = this.now();
    for (const [callId, pending] of this.pendingTransfers) {
      if (current - pending.startedAt >= TRANSFER_PENDING_MS) {
        this.pendingTransfers.delete(callId);
        this.io.to(pending.socketId).emit('call:transfer-failed', { callId });
      }
    }
  }

  private clearPendingTransfer(callId: string): void {
    this.pendingTransfers.delete(callId);
  }

  async transferAccept(actor: CallActor, input: { callId: string; envelope: string }): Promise<void> {
    this.requireEnabled();
    assertEnvelopeSize(input.envelope);
    const call = await this.requireParticipant(input.callId, actor.userId);
    const role = roleOf(call, actor.userId);
    if (!role) {
      throw AppError.of('call.notAllowed');
    }
    if (!isLiveState(call.state)) {
      throw AppError.of('call.invalidState');
    }
    this.requireBoundSocket(call, role, actor.socketId);
    this.markBeat(call.id, role);
    const movingRole = peerRoleOf(role);
    this.expirePendingTransfers();
    const pending = this.pendingTransfers.get(call.id);
    if (!pending || pending.role !== movingRole || !isUserSocket(this.io, pending.socketId, roleUserId(call, movingRole))) {
      this.clearPendingTransfer(call.id);
      throw AppError.of('call.invalidState');
    }
    this.clearPendingTransfer(call.id);
    await this.moveRole(call, movingRole, pending.socketId);
    this.io.to(pending.socketId).emit('call:transfer-accepted', { callId: call.id, envelope: input.envelope });
  }

  private async moveRole(call: CallRecord, role: CallRole, socketId: string): Promise<void> {
    const previous = this.boundSocket(call, role);
    this.forgetMedia(call.id, role);
    this.signalQueue.drop(call.id, role);
    await this.takeOver(call, role, socketId);
    if (previous !== undefined && previous !== socketId) {
      this.io.to(previous).emit('call:transferred', { callId: call.id });
    }
    this.credentials.forget({ callId: call.id, role });
    const oldUsernames = splitUsernames(turnUsernamesOf(call, role));
    if (this.turnProvider && oldUsernames.length > 0) {
      void revokeUsernames(this.turnProvider, oldUsernames).catch(() => undefined);
    }
  }

  async silence(actor: CallActor, callId: string): Promise<void> {
    this.requireEnabled();
    await this.requireParticipant(callId, actor.userId, 'callee');
  }

  async signal(actor: CallActor, input: { callId: string; to: string; envelope: string }): Promise<void> {
    this.requireEnabled();
    assertEnvelopeSize(input.envelope);

    const call = this.boundLiveCall(input.callId, actor) ?? (await this.requireParticipant(input.callId, actor.userId));
    const role = roleOf(call, actor.userId);
    if (!role || peerOf(call, role) !== input.to) {
      throw AppError.of('call.notAllowed');
    }
    if (!isLiveState(call.state)) {
      throw AppError.of('call.invalidState');
    }
    if (!this.limiter.trySignal(call.id)) {
      throw AppError.of('call.rateLimited');
    }

    this.requireBoundSocket(call, role, actor.socketId);
    this.markBeat(call.id, role);

    if (role === 'callee' && call.state === 'accepted') {
      await this.repository.markActive(call.id);
    }
    this.rememberLiveCall(call, role === 'callee' ? 'active' : call.state);

    const peerRole = peerRoleOf(role);
    const payload = { callId: call.id, from: actor.userId, envelope: input.envelope };
    const peerSocket = this.boundSocket(call, peerRole);
    const reachable = peerSocket !== undefined && isUserSocket(this.io, peerSocket, roleUserId(call, peerRole)) ? peerSocket : null;
    this.signalQueue.deliver(peerRole, payload, { socketId: reachable, now: this.now() }, (socketId) => {
      this.io.to(socketId).emit('call:signal', payload);
    });
  }

  isBoundTo(callId: string, socketId: string): boolean {
    const bindings = this.bindings.get(callId);
    return bindings?.caller === socketId || bindings?.callee === socketId;
  }

  holdsCall(socketId: string): boolean {
    return [...this.bindings.keys()].some((callId) => this.isBoundTo(callId, socketId));
  }

  private boundLiveCall(callId: string, actor: CallActor): CallRecord | null {
    const call = this.liveCalls.get(callId);
    const role = call ? roleOf(call, actor.userId) : null;
    return call && role && this.bindings.get(callId)?.[role] === actor.socketId ? call : null;
  }

  private rememberLiveCall(call: CallRecord, state: CallRecord['state']): void {
    if (this.bindings.has(call.id)) {
      this.liveCalls.set(call.id, { ...call, state });
    }
  }

  async heartbeat(actor: CallActor, callId: string, relayed?: boolean, media?: CallMediaState, groups?: true): Promise<void> {
    this.requireEnabled();
    const call = await this.requireParticipant(callId, actor.userId);
    if (isLiveState(call.state)) {
      const role = roleOf(call, actor.userId);
      if (!role) {
        throw AppError.of('call.notAllowed');
      }
      if (this.boundSocket(call, role) !== actor.socketId) {
        if (!this.mayTakeOver(call, role, actor.socketId)) {
          throw AppError.of('call.notAllowed');
        }
        await this.takeOver(call, role, actor.socketId);
        this.noteGroupCapable(call.id, role, actor.socketId, groups);
        if (media) {
          await this.rememberMedia(call, role, actor.socketId, media);
        } else {
          this.forgetMedia(call.id, role);
        }
        return;
      }
      this.markBeat(call.id, role);
      this.unloadTimers.cancel(credentialKey({ callId, role }));
      this.noteGroupCapable(call.id, role, actor.socketId, groups);
      this.signalQueue.drop(call.id, role);
      await this.rememberMedia(call, role, actor.socketId, media);
      await this.repository.touchHeartbeat(callId, this.nowIso());
      if (relayed !== undefined) {
        await this.followRelayRoute(call, role, relayed);
      }
    }
  }

  private async followRelayRoute(call: CallRecord, role: CallRole, relayed: boolean): Promise<void> {
    const open = (role === 'caller' ? call.callerRelaySince : call.calleeRelaySince) !== null;
    const holding = splitUsernames(turnUsernamesOf(call, role)).length > 0;
    if (relayed ? open || !holding : !open) {
      return;
    }
    await this.repository.setRelayWindow(call.id, role, relayed, this.nowIso());
  }

  private noteGroupCapable(callId: string, role: CallRole, socketId: string, groups: true | undefined): void {
    const sockets = this.groupCapable.get(callId) ?? {};
    const authSessionId = this.io.sockets.sockets.get(socketId)?.data.sessionId;
    if (groups && authSessionId) {
      sockets[role] = { socketId, authSessionId };
    } else {
      delete sockets[role];
    }
    this.groupCapable.set(callId, sockets);
  }

  async handOverSource(callId: string): Promise<HandOverSource | null> {
    const call = await this.repository.findById(callId);
    if (!call || !isLiveState(call.state)) {
      return null;
    }
    const participants = (['caller', 'callee'] as const).map((role) => {
      const socketId = this.boundSocket(call, role) ?? null;
      const device = this.boundDevices.get(call.id)?.[role] ?? null;
      const capable = this.groupCapable.get(call.id)?.[role];
      const current = capable !== undefined && capable.socketId === socketId;
      return {
        userId: roleUserId(call, role),
        socketId,
        device,
        authSessionId: current ? capable.authSessionId : null,
        groupCapable: current && device !== null,
      };
    });
    return { callId: call.id, kind: call.kind, participants };
  }

  async handOver(callId: string, handOver: CallHandOver): Promise<CallRecord | null> {
    const call = await this.repository.findById(callId);
    if (!call || !isLiveState(call.state)) {
      return null;
    }
    const endedAtIso = this.nowIso();
    let ended: CallRecord | null;
    try {
      ended = await this.repository.end(call.id, LIVE_CALL_STATES, 'completed', endedAtIso, {
        markRevoked: this.turnProvider === null,
        guard: handOver.guard,
        extra: handOver.statements(call, endedAtIso),
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return null;
      }
      throw err;
    }
    if (!ended) {
      return null;
    }
    handOver.announce(ended);
    await this.afterEnd(ended, { systemMessage: false });
    return ended;
  }

  private async rememberMedia(call: CallRecord, role: CallRole, socketId: string, media: CallMediaState | undefined): Promise<void> {
    if (!media) {
      return;
    }
    const known = this.mediaStates.get(call.id);
    const previous = known?.[role];
    const states = known ?? {};
    states[role] = { muted: media.muted, camera: media.camera };
    this.mediaStates.set(call.id, states);
    if (!known) {
      const current = await this.repository.findById(call.id);
      if (!current || current.state === 'ended') {
        this.mediaStates.delete(call.id);
        return;
      }
    }
    if (!previous || previous.muted !== media.muted || previous.camera !== media.camera) {
      this.io.in(userRoom(roleUserId(call, role))).except(socketId).emit('call:state', this.statePayload(call, call.state === 'accepted' ? 'accepted' : 'active', role, null));
    }
  }

  private forgetMedia(callId: string, role: CallRole): void {
    const states = this.mediaStates.get(callId);
    if (!states) {
      return;
    }
    delete states[role];
    if (!states.caller && !states.callee) {
      this.mediaStates.delete(callId);
    }
  }

  private markBeat(callId: string, role: CallRole): void {
    const beats = this.beats.get(callId) ?? {};
    beats[role] = this.now();
    this.beats.set(callId, beats);
  }

  private lastBeatOf(call: CallRecord, role: CallRole): number {
    return this.beats.get(call.id)?.[role] ?? Date.parse(call.lastHeartbeatAt ?? call.answeredAt ?? call.createdAt);
  }

  private lastBeatOfAny(call: CallRecord): number {
    return Math.max(this.lastBeatOf(call, 'caller'), this.lastBeatOf(call, 'callee'));
  }

  private isAbandonedLongCall(call: CallRecord, current: number): boolean {
    if (!call.answeredAt || current - Date.parse(call.answeredAt) < LONG_CALL_MS) {
      return false;
    }
    return current >= this.graceUntil && !this.bothParticipantsConnected(call) && current - this.lastBeatOfAny(call) >= HEARTBEAT_TIMEOUT_MS;
  }

  private mayTakeOver(call: CallRecord, role: CallRole, socketId: string): boolean {
    return this.canTakeOver(call, role, socketId) || this.isSameDevice(call, role, socketId) || this.now() - this.lastBeatOf(call, role) >= TAKEOVER_SILENCE_MS;
  }

  private async takeOver(call: CallRecord, role: CallRole, socketId: string): Promise<void> {
    if (this.boundSocket(call, role) !== socketId) {
      this.limiter.allowNextIceServers(call.id, roleUserId(call, role), socketId);
      if (!this.isSameDevice(call, role, socketId)) {
        this.signalQueue.drop(call.id, role);
      }
    }
    const bindings = this.bindings.get(call.id) ?? {};
    bindings[role] = socketId;
    this.bindings.set(call.id, bindings);
    this.rememberBoundDevice(call.id, role, socketId);
    if (role === 'callee') {
      await this.repository.rebindAcceptedDevice(call.id, socketId);
    }
    this.markBeat(call.id, role);
    await this.repository.touchHeartbeat(call.id, this.nowIso());
    for (const queued of this.signalQueue.take(call.id, role, this.now())) {
      this.io.to(socketId).emit('call:signal', queued);
    }
    this.deliverPendingTransfer(call, role, socketId);
  }

  private deliverPendingTransfer(call: CallRecord, role: CallRole, socketId: string): void {
    const pending = this.pendingTransfers.get(call.id);
    if (!pending || pending.delivered || pending.role === role || !this.isSocketConnected(socketId)) {
      return;
    }
    pending.delivered = true;
    this.io.to(socketId).emit('call:peer-transfer', { callId: call.id, from: roleUserId(call, pending.role), envelope: pending.envelope });
  }

  async sync(actor: CallActor, currentCallId?: string | null): Promise<void> {
    this.io.to(actor.socketId).emit('call:config', await this.getConfig());
    this.requireEnabled();
    const call = await this.repository.findOpenForUser(actor.userId);
    const role = call ? roleOf(call, actor.userId) : null;
    if (!call || !role || call.state === 'ended') {
      this.io.to(actor.socketId).emit('call:state', null);
      return;
    }

    const inCall = currentCallId === undefined || currentCallId === call.id;
    if (inCall && isLiveState(call.state)) {
      if (this.canTakeOver(call, role, actor.socketId) || this.isSameDevice(call, role, actor.socketId)) {
        await this.takeOver(call, role, actor.socketId);
      }
    }

    const payload = this.statePayload(call, call.state, role, actor.socketId);
    this.io.to(actor.socketId).emit('call:state', payload);
    const invite = this.ringingInvites.get(call.id);
    if (call.state === 'ringing' && role === 'callee' && invite && Date.parse(invite.ringExpiresAt) > this.now()) {
      this.io.to(actor.socketId).emit('call:incoming', invite);
    }
  }

  private statePayload(call: CallRecord, state: CallStatePayload['state'], role: CallRole, socketId: string | null): CallStatePayload {
    const payload: CallStatePayload = {
      callId: call.id,
      state,
      roomId: call.roomId,
      kind: call.kind,
      peerId: peerOf(call, role),
      role,
      answeredAt: call.answeredAt,
      transferable: this.isTransferable(call, role, socketId ?? ''),
      peerLive: this.isPeerLive(call, role),
    };
    if (socketId !== null && ((payload.transferable && !this.isBoundSocketConnected(call, role) && this.isSameDevice(call, role, socketId)) || this.isResumingTogether(call, role, socketId))) {
      payload.resumable = true;
    }
    const media = this.mediaStates.get(call.id)?.[role];
    if (media && isLiveState(call.state)) {
      payload.media = { ...media };
    }
    return payload;
  }

  async iceServers(actor: CallActor, input: { callId: string; protectIp: boolean }): Promise<IceServersResult> {
    this.requireEnabled();
    const call = await this.requireParticipant(input.callId, actor.userId);
    const role = roleOf(call, actor.userId);
    if (!role) {
      throw AppError.of('call.notAllowed');
    }
    if (!isLiveState(call.state)) {
      throw AppError.of('call.invalidState');
    }
    if (!this.limiter.tryIceServers(call.id, actor.userId, actor.socketId)) {
      throw AppError.of('call.rateLimited');
    }

    const snapshot = await this.budget.snapshot();
    const stunOnly = (): IceServersResult => {
      if (input.protectIp) {
        throw AppError.of('call.relayUnavailable');
      }
      return {
        callId: call.id,
        iceServers: STUN_ONLY_SERVERS,
        expiresAt: new Date(this.now() + TURN_TTL_SECONDS * 1000).toISOString(),
        relayOnly: false,
        degrade: snapshot.degrade,
      };
    };
    const relayed = ({ credential, expiresAtMs }: HeldCredential): IceServersResult => ({
      callId: call.id,
      iceServers: credential.iceServers,
      expiresAt: new Date(expiresAtMs).toISOString(),
      relayOnly: input.protectIp,
      degrade: snapshot.degrade,
    });

    const provider = this.turnProvider;
    if (!provider || snapshot.exhausted) {
      return stunOnly();
    }
    const owner = { callId: call.id, role };
    const outcome = await this.issuance.run(credentialKey(owner), async (): Promise<HeldCredential | null> => {
      const current = await this.repository.findById(call.id);
      if (!current || !isLiveState(current.state)) {
        throw AppError.of('call.invalidState');
      }
      if (await this.userRelayExhausted(actor.userId)) {
        await this.dropRelayCredentials(current, role);
        return null;
      }
      const held = this.credentials.reusable(owner, this.now());
      if (held) {
        return held;
      }
      const renewal = splitUsernames(turnUsernamesOf(current, role)).length > 0;
      if (!(renewal ? snapshot.renewalAvailable : snapshot.relayAvailable)) {
        return null;
      }
      return this.issueCredential(provider, current, role, renewal);
    });
    return outcome ? relayed(outcome) : stunOnly();
  }

  private requireEnabled(): void {
    if (!this.enabled) {
      throw AppError.of('call.disabled');
    }
  }

  private async requireParticipant(callId: string, userId: string, requiredRole?: CallRole): Promise<CallRecord> {
    const call = await this.repository.findById(callId);
    if (!call) {
      throw AppError.of('call.notFound');
    }
    const role = roleOf(call, userId);
    if (!role || (requiredRole && role !== requiredRole)) {
      throw AppError.of('call.notAllowed');
    }
    return call;
  }

  async isBusy(userId: string): Promise<boolean> {
    if (await this.repository.findOpenForUser(userId)) {
      return true;
    }
    return (await this.groups?.isInCall(userId)) ?? false;
  }

  private async rejectBusy(newCall: Parameters<CallRepository['insertEnded']>[0]): Promise<void> {
    await this.repository.insertEnded(newCall, 'busy');
    const ended = await this.repository.findById(newCall.id);
    if (ended) {
      this.io.to(userRoom(ended.callerId)).emit('call:ended', {
        callId: ended.id,
        reason: 'busy',
        endedAt: ended.endedAt ?? newCall.createdAt,
      });
      await this.postSystemMessage(ended);
    }
  }

  private async finish(callId: string, event: CallEvent, endedAtMs: number = this.now()): Promise<CallRecord | null> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const call = await this.repository.findById(callId);
      if (!call) {
        return null;
      }
      const next = transition(call.state, event);
      if (!next?.endReason) {
        return null;
      }
      const ended = await this.repository.end(callId, call.state, next.endReason, new Date(endedAtMs).toISOString(), {
        markRevoked: this.turnProvider === null,
      });
      if (ended) {
        await this.afterEnd(ended);
        return ended;
      }
    }
    return null;
  }

  private async afterEnd(call: CallRecord, options: { systemMessage?: boolean } = {}): Promise<void> {
    this.bindings.delete(call.id);
    this.boundDevices.delete(call.id);
    this.groupCapable.delete(call.id);
    this.beats.delete(call.id);
    this.mediaStates.delete(call.id);
    this.connectedAt.delete(call.id);
    this.clearPendingTransfer(call.id);
    this.ringingInvites.delete(call.id);
    this.signalQueue.delete(call.id);
    this.liveCalls.delete(call.id);
    this.credentials.forget({ callId: call.id, role: 'caller' });
    this.credentials.forget({ callId: call.id, role: 'callee' });
    this.unloadTimers.cancel(credentialKey({ callId: call.id, role: 'caller' }));
    this.unloadTimers.cancel(credentialKey({ callId: call.id, role: 'callee' }));
    this.limiter.forgetCall(call.id);

    const payload = { callId: call.id, reason: call.endReason ?? 'failed', endedAt: call.endedAt ?? this.nowIso() };
    this.io.to(userRoom(call.callerId)).to(userRoom(call.calleeId)).emit('call:ended', payload);
    if (!call.answeredAt) {
      this.push?.callEnded({ userId: call.calleeId, callId: call.id, reason: payload.reason });
    }

    this.groups?.onCallEnded?.(call);
    this.budget.invalidate();
    if (options.systemMessage !== false) {
      await this.postSystemMessage(call);
    }
    await this.revokeCredentials(call);
  }

  private async postSystemMessage(call: CallRecord): Promise<void> {
    try {
      const base = { kind: call.kind, callerId: call.callerId, reason: call.endReason ?? 'failed' };
      const event = call.answeredAt
        ? systemEvent('call.ended', {
            ...base,
            durationSec: String(Math.max(0, Math.round((Date.parse(call.endedAt ?? call.answeredAt) - Date.parse(call.answeredAt)) / 1000))),
          })
        : systemEvent('call.missed', base);
      const room = await this.roomService.getRoomById(call.roomId);
      if (!room || (!call.answeredAt && !room.visibleTo.includes(call.calleeId))) {
        return;
      }
      const message = await this.messageService.createSystemMessage(call.roomId, event);
      this.io.to(call.roomId).emit('message:new', await this.messageService.toNewView(message));
      await this.revealRoom(room, message.timestamp);
    } catch (err) {
      logger.error({ err, callId: call.id }, 'Failed to record call system message');
    }
  }

  private async revealRoom(room: RoomRecord, messageTimestamp: string): Promise<void> {
    const newlyVisible = room.participants.filter((id) => !room.visibleTo.includes(id));
    if (newlyVisible.length === 0) {
      return;
    }
    const reactivatedBefore = new Date(new Date(messageTimestamp).getTime() - 1000).toISOString();
    const updated = (await this.roomService.makeVisibleForAll(room, reactivatedBefore)) ?? room;
    for (const userId of newlyVisible) {
      if (listUserSockets(this.io, userId).length === 0) {
        continue;
      }
      const after = this.roomService.getVisibilityCutoff(updated, userId);
      const [summary, { messages: page }] = await Promise.all([
        this.roomService.buildSummary(updated, userId),
        this.messageService.getRoomMessagesPage(room.id, { after, limit: INITIAL_MESSAGES_LIMIT, viewerId: userId }),
      ]);
      await joinUserSocketsToRoom(this.io, userId, room.id);
      emitToUser(this.io, userId).emit('room:new', { room: summary, messages: await this.messageService.toViews(page) });
    }
  }

  private async issueCredential(provider: TurnProvider, call: CallRecord, role: CallRole, renewal: boolean): Promise<HeldCredential | null> {
    const expiresAtMs = this.now() + TURN_TTL_SECONDS * 1000;
    const credential = await issueCommittedCredential(provider, this.budget, roleUserId(call, role), TURN_TTL_SECONDS, { renewal });
    if (!credential) {
      return null;
    }

    const previous = splitUsernames(turnUsernamesOf(call, role));
    const recorded = await this.repository.recordTurnIssued(call.id, role, [credential.username, ...previous].join(','), this.nowIso());
    this.budget.invalidate();
    if (!recorded) {
      await provider.revoke(credential.username).catch(() => undefined);
      throw AppError.of('call.invalidState');
    }
    const owner = { callId: call.id, role };
    this.credentials.hold(owner, credential, expiresAtMs);
    this.credentials.retire(owner, previous, this.now());
    return { credential, expiresAtMs };
  }

  private async revokeRetiredCredentials(): Promise<void> {
    const provider = this.turnProvider;
    for (const { owner, usernames } of this.credentials.takeDue(this.now())) {
      if (!provider) {
        continue;
      }
      await this.issuance.run(credentialKey(owner), async () => {
        const call = await this.repository.findById(owner.callId);
        if (!call || !isLiveState(call.state)) {
          return;
        }
        const stored = turnUsernamesOf(call, owner.role);
        const remaining = await revokeRetiredUsernames(provider, stored, usernames);
        if (stored !== null && remaining !== null) {
          await this.repository.closeRelayWindow(call.id, owner.role, this.nowIso(), stored, remaining.length > 0 ? remaining.join(',') : null);
        }
      });
    }
  }

  async enforceQuota(): Promise<void> {
    if (!(await this.budget.snapshot()).exhausted) {
      return;
    }
    for (const call of await this.repository.findOpen()) {
      await this.dropRelayCredentials(call, 'caller');
      await this.dropRelayCredentials(call, 'callee');
    }
  }

  private async dropRelayCredentials(call: CallRecord, role: CallRole): Promise<void> {
    this.credentials.forget({ callId: call.id, role });
    const provider = this.turnProvider;
    const stored = turnUsernamesOf(call, role);
    const usernames = splitUsernames(stored);
    if (!provider || stored === null || usernames.length === 0) {
      return;
    }
    const failed = await revokeUsernames(provider, usernames);
    await this.repository.closeRelayWindow(call.id, role, this.nowIso(), stored, failed.length > 0 ? failed.join(',') : null);
    this.budget.invalidate();
  }

  async userRelayExhausted(userId: string): Promise<boolean> {
    const { monthStartIso, dayStartIso, nowIso } = userLimitWindows(this.now());
    const [monthSeconds, daySeconds] = await Promise.all([
      this.relaySecondsBetween(userId, monthStartIso, nowIso),
      this.relaySecondsBetween(userId, dayStartIso, nowIso),
    ]);
    return exceedsUserLimits(monthSeconds, daySeconds);
  }

  private async relaySecondsBetween(userId: string, fromIso: string, toIso: string): Promise<number> {
    const [direct, group] = await Promise.all([
      this.repository.relaySecondsForUser(userId, fromIso, toIso),
      this.groups?.relaySecondsForUser(userId, fromIso, toIso) ?? 0,
    ]);
    return direct + group;
  }

  private requireBoundSocket(call: CallRecord, role: CallRole, socketId: string): void {
    if (this.boundSocket(call, role) !== socketId) {
      throw AppError.of('call.notAllowed');
    }
  }

  private bothParticipantsConnected(call: CallRecord): boolean {
    return (['caller', 'callee'] as const).every((role) => this.isBoundSocketConnected(call, role));
  }

  private hasConnectedParticipant(call: CallRecord): boolean {
    return (['caller', 'callee'] as const).some((role) => this.isBoundSocketConnected(call, role));
  }

  private boundSocket(call: CallRecord, role: CallRole): string | undefined {
    const bound = this.bindings.get(call.id)?.[role];
    if (bound !== undefined) {
      return bound;
    }
    return role === 'callee' ? (call.acceptedDeviceId ?? undefined) : undefined;
  }

  private isTransferable(call: CallRecord, role: CallRole, socketId: string): boolean {
    if (!isLiveState(call.state)) {
      return false;
    }
    if (this.boundSocket(call, role) === socketId) {
      return false;
    }
    const peerRole = peerRoleOf(role);
    const peerSocket = this.boundSocket(call, peerRole);
    return this.isSocketConnected(peerSocket) && this.now() - this.lastBeatOf(call, peerRole) < PEER_PRESENCE_MS;
  }

  private isPeerLive(call: CallRecord, role: CallRole): boolean {
    if (!isLiveState(call.state)) {
      return true;
    }
    const peerRole = peerRoleOf(role);
    const peerSocket = this.boundSocket(call, peerRole);
    if (this.isSocketConnected(peerSocket)) {
      return true;
    }
    return this.now() - this.lastBeatOf(call, peerRole) < PEER_RESUME_GRACE_MS;
  }

  private isResumingTogether(call: CallRecord, role: CallRole, socketId: string): boolean {
    return isLiveState(call.state) && this.isSameDevice(call, role, socketId) && !this.isBoundSocketConnected(call, role) && !this.isBoundSocketConnected(call, peerRoleOf(role)) && this.isPeerLive(call, role);
  }

  private canTakeOver(call: CallRecord, role: CallRole, socketId: string): boolean {
    const bound = this.boundSocket(call, role);
    return bound === undefined || bound === socketId || !this.io.sockets.sockets.has(bound);
  }

  private async revokeCredentials(call: CallRecord): Promise<void> {
    const usernames = [...splitUsernames(call.turnUsername), ...splitUsernames(call.calleeTurnUsername)];
    if (usernames.length === 0 || call.turnRevokedAt) {
      return;
    }
    const provider = this.turnProvider;
    if (!provider || (await revokeUsernames(provider, usernames)).length === 0) {
      await this.repository.markRevoked(call.id, this.nowIso());
    }
  }

  async sweepOpenCalls(): Promise<void> {
    const current = this.now();
    for (const call of await this.repository.findOpen()) {
      if (call.state === 'ringing') {
        if (current - Date.parse(call.createdAt) >= RING_TIMEOUT_MS) {
          await this.finish(call.id, { type: 'ring-timeout' }, Date.parse(call.createdAt) + RING_TIMEOUT_MS);
        }
        continue;
      }

      if (this.isAbandonedLongCall(call, current)) {
        await this.finish(call.id, { type: 'heartbeat-timeout' }, this.lastBeatOfAny(call));
        continue;
      }

      if (this.hasConnectedParticipant(call)) {
        this.connectedAt.set(call.id, current);
        continue;
      }

      const lastBeat = Math.max(
        Date.parse(call.lastHeartbeatAt ?? call.answeredAt ?? call.createdAt),
        this.connectedAt.get(call.id) ?? 0,
      );
      if (current >= this.graceUntil && current - lastBeat >= HEARTBEAT_TIMEOUT_MS) {
        await this.finish(call.id, { type: 'heartbeat-timeout' }, lastBeat);
      }
    }
  }

  async sweepCredentials(): Promise<void> {
    const pending = await this.repository.findEndedWithUnrevokedCredentials(REVOKE_SWEEP_BATCH);
    for (const call of pending) {
      const expired = call.endedAt !== null && this.now() - Date.parse(call.endedAt) > TURN_TTL_SECONDS * 1000;
      if (expired && this.turnProvider) {
        await this.repository.markRevoked(call.id, this.nowIso());
        continue;
      }
      await this.revokeCredentials(call);
    }
  }
}

type IncomingCallPayload = Parameters<CallServerToClientEvents['call:incoming']>[0];

export function privateCallPeer(roomService: RoomService, room: RoomRecord, userId: string): string | null {
  if (room.type !== 'private' || room.participants.length !== 2 || !room.participants.includes(userId)) {
    return null;
  }
  if (room.participants.includes(ASSISTANT_USER_ID)) {
    return null;
  }
  const peerId = room.participants.find((id) => id !== userId);
  if (!peerId || roomService.isBlocked(room, userId)) {
    return null;
  }
  return peerId;
}

function roleUserId(call: CallRecord, role: CallRole): string {
  return role === 'caller' ? call.callerId : call.calleeId;
}

function credentialKey({ callId, role }: CredentialOwner): string {
  return `${callId}:${role}`;
}

function turnUsernamesOf(call: CallRecord, role: CallRole): string | null {
  return role === 'caller' ? call.turnUsername : call.calleeTurnUsername;
}

function assertEnvelopeSize(envelope: string): void {
  if (envelope.length > MAX_ENVELOPE_LENGTH) {
    throw AppError.of('call.signalTooLarge');
  }
}
