import { randomBytes, randomUUID } from 'node:crypto';
import { logger } from '../../config/logger.js';
import { AppError } from '../../lib/app-error.js';
import { KeyedSerialQueue } from '../../lib/keyed-serial-queue.js';
import { KeyedTimers, type ScheduleTimer } from '../../lib/keyed-timers.js';
import type { AppServer } from '../../sockets/events.js';
import { emitToUser, isUserSocket, listSignedInSockets, userRoom } from '../../sockets/user-sockets.js';
import {
  issueCommittedCredential,
  MAX_CALL_DURATION_MS,
  privateCallPeer,
  revokeRetiredUsernames,
  revokeUsernames,
  RING_TIMEOUT_MS,
  SignalQueue,
  splitUsernames,
  STUN_ONLY_SERVERS,
  TurnCredentialStore,
  TURN_TTL_SECONDS,
  UNLOAD_LEAVE_GRACE_DIRECT_MS,
  type CallActor,
  type CallBudget,
  type CallKind,
  type CallPushNotifier,
  type CallRateLimiter,
  type CallRecord,
  type CallService,
  type HandOverParticipant,
  type HandOverSource,
  type TurnCredential,
  type TurnProvider,
} from '../calls/index.js';
import type { RoomRecord, RoomService } from '../rooms/index.js';
import { ASSISTANT_USER_ID, type UserService } from '../users/index.js';
import type {
  GroupCallIceServersPayload,
  GroupCallIncomingPayload,
  GroupCallInviteOutcome,
  GroupCallKeyEnvelope,
  GroupCallLeftReason,
  GroupCallMediaState,
  GroupCallReadyTopology,
  GroupCallRoomCall,
  GroupCallRoomCallEntry,
  GroupCallSources,
  GroupCallStatePayload,
} from './group-call.events.js';
import { GroupKeyStore } from './group-call.key-store.js';
import { leaseInForce, leaseOf, type GroupCallRepository } from './group-call.repository.js';
import { INITIAL_TOPOLOGY, stepTopology, type TopologyEvent, type TopologyState } from './group-call.topology.js';
import {
  ALONE_TIMEOUT_MS,
  GROUP_CALL_AVAILABILITY_CACHE_MS,
  GROUP_HEARTBEAT_LIVENESS_MS,
  MAX_GROUP_CALL_PARTICIPANTS,
  MAX_RINGING_ROOM_MEMBERS,
  MIGRATION_TIMEOUT_MS,
  SFU_TOPOLOGIES,
  UNLOAD_LEAVE_GRACE_SFU_MS,
  type GroupCallEndReason,
  type GroupCallMediaControl,
  type GroupCallRecord,
  type GroupParticipantRecord,
  type GroupTopology,
  type MaintainedCall,
  type NewInvite,
  type NewParticipant,
  type ParticipantLease,
  type PublishedSource,
} from './group-call.types.js';
import { degradeFor, SFU_CLOSE_BLOCK_MS, SFU_CLOSE_GRACE_MS } from './sfu-lease.js';

const MAINTENANCE_INTERVAL_MS = 2000;
const REVOKE_SWEEP_BATCH = 50;
const DIRECT_ROUTES: GroupTopology[] = ['direct', 'to-direct'];
const KEY_ROUTES: GroupTopology[] = ['sfu', 'to-direct'];

export type GroupCallTarget = 'direct' | 'sfu';

interface MediaCloseOptions {
  closeMedia: boolean;
}

type RingEndReason = 'answered' | 'declined' | 'missed' | 'cancelled';

interface RelayContext {
  call: GroupCallRecord;
  sender: GroupParticipantRecord;
  participants: GroupParticipantRecord[];
  peers: GroupParticipantRecord[];
}

interface InviteContext {
  call: GroupCallRecord | null;
  source: HandOverSource | null;
  userIds: string[];
  target: GroupCallTarget;
}

interface CredentialOwner {
  callId: string;
  participantId: string;
}

interface UpgradeMember {
  participant: Omit<NewParticipant, 'joinedAt' | 'lease'>;
  socketId: string | null;
}

export interface GroupCallServiceOptions {
  enabled: boolean;
  now?: () => number;
  push?: CallPushNotifier;
  schedule?: ScheduleTimer;
}

export class GroupCallService {
  private readonly queue = new KeyedSerialQueue();
  private readonly topologies = new Map<string, TopologyState>();
  private readonly aloneSince = new Map<string, number>();
  private readonly bindings = new Map<string, string>();
  private readonly superseded = new Map<string, Set<string>>();
  private readonly beats = new Map<string, number>();
  private readonly mediaStates = new Map<string, GroupCallMediaState>();
  private readonly signalQueue = new SignalQueue();
  private readonly credentials = new TurnCredentialStore<CredentialOwner>(({ participantId }) => participantId);
  private readonly relayedKeys = new GroupKeyStore();
  private readonly sfuSince = new Map<string, number>();
  private readonly incoming = new Map<string, GroupCallIncomingPayload>();
  private readonly announcedRosters = new Map<string, string>();
  private maintaining = false;
  private publishedAvailability: { available: boolean; atMs: number } | null = null;
  private refreshingAvailability: Promise<boolean> | null = null;
  private readonly now: () => number;
  private readonly enabled: boolean;
  private readonly push: CallPushNotifier | null;
  private readonly unloadTimers: KeyedTimers;

  constructor(
    private readonly io: AppServer,
    private readonly repository: GroupCallRepository,
    private readonly roomService: RoomService,
    private readonly userService: UserService,
    private readonly callService: CallService,
    private readonly budget: CallBudget,
    private readonly media: GroupCallMediaControl | null,
    private readonly limiter: CallRateLimiter,
    private readonly turnProvider: TurnProvider | null,
    options: GroupCallServiceOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.enabled = options.enabled;
    this.push = options.push ?? null;
    this.unloadTimers = new KeyedTimers((err, key) => logger.error({ err, participantId: key }, 'Failed to leave a group call after its tab closed'), options.schedule);
    media?.onSourcesChanged((callId) => this.announceSources(callId));
    media?.useScreenClaims((callId, userId) => this.screenClaimedByOther(callId, userId));
  }

  async available(target: GroupCallTarget = 'direct'): Promise<boolean> {
    return (await this.unavailability(target)) === null;
  }

  private async unavailability(target: GroupCallTarget): Promise<string | null> {
    if (!this.isEnabled()) {
      return 'disabled';
    }
    const { healthy, exhausted, level } = await this.budget.snapshot();
    if (!healthy) {
      return 'budget-unhealthy';
    }
    if (exhausted || (target === 'direct' && level === 'no-new-calls')) {
      return 'budget-level';
    }
    const now = this.now();
    return (await this.repository.hasOverdueCloses(now - SFU_CLOSE_GRACE_MS, now - SFU_CLOSE_BLOCK_MS)) ? 'overdue-closes' : null;
  }

  private async requireAvailable(target: GroupCallTarget, stage: string): Promise<void> {
    const reason = await this.unavailability(target);
    if (reason !== null) {
      logger.warn({ reason, stage }, 'Group calls unavailable');
      throw AppError.of('groupCall.unavailable');
    }
  }

  availability(): Promise<boolean> {
    const published = this.publishedAvailability;
    if (published && this.now() - published.atMs < GROUP_CALL_AVAILABILITY_CACHE_MS) {
      return Promise.resolve(published.available);
    }
    this.refreshingAvailability ??= this.publishAvailability().finally(() => {
      this.refreshingAvailability = null;
    });
    return this.refreshingAvailability;
  }

  private async publishAvailability(): Promise<boolean> {
    let available = false;
    try {
      available = await this.available();
    } catch (err) {
      logger.error({ err }, 'Group call availability check failed');
    }
    const previous = this.publishedAvailability;
    this.publishedAvailability = { available, atMs: this.now() };
    if (previous && previous.available !== available) {
      for (const socket of listSignedInSockets(this.io)) {
        socket.emit('group-call:availability', { available });
      }
    }
    return available;
  }

  async start(actor: CallActor, input: { callId: string; roomId: string; kind: CallKind; device: string }): Promise<void> {
    this.requireEnabled();
    const room = await this.roomService.getRoomById(input.roomId);
    if (!room || room.type !== 'group' || !this.roomService.isParticipant(room, actor.userId) || room.participants.includes(ASSISTANT_USER_ID)) {
      throw AppError.of('groupCall.notAllowed');
    }
    if (room.participants.length > MAX_RINGING_ROOM_MEMBERS) {
      throw AppError.of('groupCall.roomTooLarge');
    }
    if (!this.limiter.canStart(actor.userId, room.id)) {
      throw AppError.of('call.rateLimited');
    }
    await this.requireAvailable('direct', 'start');
    const authSessionId = this.authSessionOf(actor);
    await this.queue.run(input.callId, async () => {
      if (await this.repository.findById(input.callId)) {
        throw AppError.of('groupCall.invalidState');
      }
      const nowMs = this.now();
      const createdAt = new Date(nowMs).toISOString();
      const participantId = randomUUID();
      const outcome = await this.repository.createRoomCall(
        { id: input.callId, origin: 'room', roomId: room.id, sourceCallId: null, kind: input.kind, createdBy: actor.userId, createdAt },
        { id: participantId, userId: actor.userId, deviceToken: input.device, authSessionId, joinedAt: createdAt },
      );
      if (outcome === 'room-busy') {
        const live = await this.repository.findLiveByRoom(room.id);
        throw AppError.of('groupCall.roomBusy', { callId: live?.id ?? '' });
      }
      if (outcome === 'user-busy') {
        throw AppError.of('call.alreadyInCall');
      }
      this.limiter.recordRing(input.callId, actor.userId);
      this.topologies.set(input.callId, INITIAL_TOPOLOGY);
      this.aloneSince.set(input.callId, nowMs);
      this.bind(participantId, actor.socketId, nowMs);
      const current = await this.roomService.getRoomById(room.id);
      if (!current || !this.roomService.isParticipant(current, actor.userId)) {
        await this.removeNonMember(input.callId, actor.userId);
        throw AppError.of('groupCall.notAllowed');
      }
      await this.ringRoom(input.callId, current, input.kind, actor.userId, nowMs);
      await this.broadcastState(input.callId);
    });
  }

  async join(actor: CallActor, input: { callId: string; device: string }): Promise<void> {
    this.requireEnabled();
    const authSessionId = this.authSessionOf(actor);
    await this.queue.run(input.callId, async () => {
      try {
        await this.enterCall(actor, input, authSessionId);
      } catch (error) {
        await this.dropUnansweredInvite(input.callId, actor.userId);
        throw error;
      }
    });
  }

  private async enterCall(actor: CallActor, input: { callId: string; device: string }, authSessionId: string): Promise<void> {
    const found = await this.repository.findById(input.callId);
    if (found?.state === 'pending') {
      await this.acceptUpgrade(found, actor, input.device, authSessionId);
      return;
    }
    const call = await this.requireActiveCall(input.callId);
    const participants = await this.repository.activeParticipants(call.id);
    await this.requireMayJoin(call, actor.userId, participants);
    const existing = participants.find((participant) => participant.userId === actor.userId);
    if (existing) {
      await this.transfer(call, existing, participants, actor, input.device, authSessionId);
      return;
    }
    await this.admit(call, participants, actor, input.device, authSessionId);
  }

  private async dropUnansweredInvite(callId: string, userId: string): Promise<void> {
    try {
      if (await this.participantOf(callId, userId)) {
        return;
      }
      const invite = await this.repository.findRingingInvite(callId, userId, this.nowIso());
      if (invite && (await this.repository.settleInvite(invite.id, 'cancelled'))) {
        this.endRing(callId, userId, 'cancelled');
        await this.announceInvite(callId, userId, 'expired');
      }
    } catch (err) {
      logger.error({ err, callId }, 'Failed to release the invite of a failed group call join');
    }
  }

  async decline(actor: CallActor, callId: string): Promise<void> {
    this.requireEnabled();
    const invite = await this.repository.findRingingInvite(callId, actor.userId, this.nowIso());
    if (!invite) {
      throw AppError.of('groupCall.notFound');
    }
    if (await this.repository.settleInvite(invite.id, 'declined')) {
      this.endRing(callId, actor.userId, 'declined');
      await this.announceInvite(callId, actor.userId, 'declined');
    }
  }

  async invite(actor: CallActor, input: { callId: string; inviteeId: string; envelope: string; device: string }): Promise<void> {
    this.requireEnabled();
    const context = await this.inviteContext(actor, input.callId, input.device);
    requireGroupCapable(context.source);
    await this.requireAvailable(context.target, 'invite');
    if (!this.limiter.canStart(actor.userId, input.inviteeId)) {
      throw AppError.of('call.rateLimited');
    }
    const call = context.call ?? (await this.pendingUpgrade(actor, context.source));
    await this.queue.run(call.id, () => this.ringInvitee(call.id, actor, input));
  }

  async candidates(actor: CallActor, callId: string): Promise<string[]> {
    this.requireEnabled();
    const { userIds } = await this.inviteContext(actor, callId);
    const others = userIds.filter((userId) => userId !== actor.userId);
    const candidates: string[] = [];
    for (const room of await this.roomService.getVisibleRoomsForUser(actor.userId)) {
      const peerId = privateCallPeer(this.roomService, room, actor.userId);
      if (peerId && !userIds.includes(peerId) && !candidates.includes(peerId) && !(await this.blockedWithAny(peerId, others))) {
        candidates.push(peerId);
      }
    }
    return candidates;
  }

  onCallEnded(call: CallRecord): void {
    if (!this.isEnabled()) {
      return;
    }
    this.cancelUpgrade(call.id).catch((err: unknown) => {
      logger.error({ err, callId: call.id }, 'Failed to cancel a pending group call upgrade');
    });
  }

  async onUserBlocked(userId: string, blockedUserId: string): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    const found = await this.repository.findActiveForUser(userId);
    if (!found || found.call.origin !== 'private') {
      return;
    }
    await this.queue.run(found.call.id, async () => {
      const call = await this.repository.findById(found.call.id);
      if (!call || call.state !== 'active') {
        return;
      }
      const participants = await this.repository.activeParticipants(call.id);
      const blocker = participants.find((participant) => participant.userId === userId);
      if (blocker && participants.some((participant) => participant.userId === blockedUserId)) {
        await this.removeParticipant(call, blocker, 'blocked');
      }
    });
  }

  async leave(actor: CallActor, callId: string, force = false): Promise<void> {
    this.requireEnabled();
    await this.queue.run(callId, () => this.leaveCall(actor, callId, force));
  }

  private async leaveCall(actor: CallActor, callId: string, force = false): Promise<void> {
    const call = await this.requireActiveCall(callId);
    const participant = await this.participantOf(call.id, actor.userId);
    if (!participant || (!force && !this.mayActFor(participant, actor.socketId))) {
      throw AppError.of('groupCall.notParticipant');
    }
    await this.removeParticipant(call, participant, 'left');
  }

  async unload(actor: CallActor, callId: string): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    await this.queue.run(callId, async () => {
      const call = await this.repository.findById(callId);
      const participant = call?.state === 'active' ? await this.participantOf(call.id, actor.userId) : null;
      if (!call || !participant || this.bindings.get(participant.id) !== actor.socketId) {
        return;
      }
      const graceMs = SFU_TOPOLOGIES.has(call.topology) ? UNLOAD_LEAVE_GRACE_SFU_MS : UNLOAD_LEAVE_GRACE_DIRECT_MS;
      this.unloadTimers.set(participant.id, graceMs, () => this.leaveAfterUnload(actor, callId, participant.id));
    });
  }

  private async leaveAfterUnload(actor: CallActor, callId: string, participantId: string): Promise<void> {
    await this.queue.run(callId, async () => {
      if (this.bindings.get(participantId) === actor.socketId) {
        await this.leaveCall(actor, callId);
      }
    });
  }

  async heartbeat(actor: CallActor, input: { callId: string; device: string; relayed?: boolean; media?: GroupCallMediaState }): Promise<void> {
    this.requireEnabled();
    await this.queue.run(input.callId, async () => {
      const call = await this.requireActiveCall(input.callId);
      const participant = await this.participantOf(call.id, actor.userId);
      if (!participant || (this.bindings.get(participant.id) !== actor.socketId && !(await this.resume(call, participant, actor, input.device, { replaceLive: false })))) {
        throw AppError.of('groupCall.notParticipant');
      }
      const nowMs = this.now();
      this.beats.set(participant.id, nowMs);
      this.unloadTimers.cancel(participant.id);
      this.signalQueue.drop(call.id, participant.id);
      await this.repository.touchHeartbeat(participant.id, new Date(nowMs).toISOString());
      if (input.relayed !== undefined) {
        await this.followRelayRoute(participant, input.relayed, new Date(nowMs).toISOString());
      }
      const media = input.media;
      if (!media) {
        return;
      }
      const { busy, changed } =
        media.screen === true ? await this.screenExclusive(call.id, () => this.claimScreen(call.id, participant, media)) : { busy: false, changed: this.rememberMedia(participant.id, media) };
      if (changed) {
        await this.broadcastState(call.id);
      }
      if (busy) {
        throw AppError.of('groupCall.screenBusy');
      }
    });
  }

  async signal(actor: CallActor, input: { callId: string; to: string; envelope: string }): Promise<void> {
    this.requireEnabled();
    await this.queue.run(input.callId, async () => {
      const { call, sender, peers } = await this.requireRelayContext(actor, input.callId);
      await this.requireTopology(call, DIRECT_ROUTES);
      const peer = requireRecipient(peers, input.to);
      if (!this.limiter.trySignal(call.id)) {
        throw AppError.of('call.rateLimited');
      }
      const nowMs = this.now();
      this.beats.set(sender.id, nowMs);
      const payload = { callId: call.id, from: actor.userId, envelope: input.envelope };
      this.signalQueue.deliver(peer.id, payload, { socketId: this.reachableSocket(peer), now: nowMs }, (socketId) => {
        this.io.to(socketId).emit('group-call:signal', payload);
      });
    });
  }

  async keys(actor: CallActor, input: { callId: string; epoch: number; envelopes: GroupCallKeyEnvelope[] }): Promise<void> {
    this.requireEnabled();
    await this.queue.run(input.callId, async () => {
      const { call, peers } = await this.requireRelayContext(actor, input.callId);
      await this.requireTopology(call, KEY_ROUTES);
      if (input.epoch !== call.epoch) {
        throw AppError.of('groupCall.staleEpoch');
      }
      const deliveries = input.envelopes.map(({ to, envelope }) => ({ peer: requireRecipient(peers, to), envelope }));
      for (const { peer, envelope } of deliveries) {
        const key = { callId: call.id, epoch: call.epoch, from: actor.userId, envelope };
        this.relayedKeys.remember(peer.id, key);
        const socketId = this.reachableSocket(peer);
        if (socketId !== null) {
          this.io.to(socketId).emit('group-call:keys', key);
        }
      }
    });
  }

  async topologyReady(actor: CallActor, input: { callId: string; topology: GroupCallReadyTopology }): Promise<void> {
    this.requireEnabled();
    await this.queue.run(input.callId, async () => {
      const { call, sender, participants } = await this.requireRelayContext(actor, input.callId);
      if (input.topology === 'sfu') {
        await this.dropRelayCredentials([sender]);
        return;
      }
      if (await this.advanceTopology(call, { type: 'ready', userId: actor.userId, active: userIdsOf(participants), now: this.now() })) {
        await this.broadcastState(call.id);
      }
    });
  }

  async iceServers(actor: CallActor, callId: string): Promise<GroupCallIceServersPayload> {
    this.requireEnabled();
    const sender = await this.queue.run(callId, async () => {
      const context = await this.requireDirectPair(actor, callId);
      if (!this.limiter.tryIceServers(callId, actor.userId, actor.socketId)) {
        throw AppError.of('call.rateLimited');
      }
      return context.sender;
    });
    const snapshot = await this.budget.snapshot();
    const result = (iceServers: GroupCallIceServersPayload['iceServers'], expiresAtMs = this.now() + TURN_TTL_SECONDS * 1000): GroupCallIceServersPayload => ({
      callId,
      iceServers,
      expiresAt: new Date(expiresAtMs).toISOString(),
      degrade: degradeFor(snapshot.level),
    });
    const provider = this.turnProvider;
    if (!provider || snapshot.exhausted) {
      return result(STUN_ONLY_SERVERS);
    }
    if (await this.callService.userRelayExhausted(actor.userId)) {
      await this.queue.run(callId, () => this.dropRelayCredentials([sender]));
      return result(STUN_ONLY_SERVERS);
    }
    const held = this.credentials.reusable({ callId, participantId: sender.id }, this.now());
    if (held) {
      return result(held.credential.iceServers, held.expiresAtMs);
    }
    const renewal = splitUsernames(sender.turnUsername).length > 0;
    if (!(renewal ? snapshot.renewalAvailable : snapshot.relayAvailable)) {
      return result(STUN_ONLY_SERVERS);
    }
    const expiresAtMs = this.now() + TURN_TTL_SECONDS * 1000;
    const credential = await issueCommittedCredential(provider, this.budget, actor.userId, TURN_TTL_SECONDS, { renewal });
    if (!credential) {
      return result(STUN_ONLY_SERVERS);
    }
    await this.storeCredential(actor, callId, provider, credential, expiresAtMs);
    return result(credential.iceServers, expiresAtMs);
  }

  holdsCall(socketId: string): boolean {
    return [...this.bindings.values()].includes(socketId);
  }

  async sync(actor: CallActor, input: { device?: string } = {}): Promise<void> {
    const found = this.isEnabled() ? await this.repository.findActiveForUser(actor.userId) : null;
    if (!found || found.call.state !== 'active') {
      this.io.to(actor.socketId).emit('group-call:state', null);
      await this.redeliverInvites(actor);
      return;
    }
    await this.queue.run(found.call.id, async () => {
      const call = await this.repository.findById(found.call.id);
      const participant = call?.state === 'active' ? await this.participantOf(call.id, actor.userId) : null;
      if (!call || !participant) {
        this.io.to(actor.socketId).emit('group-call:state', null);
        return;
      }
      const bound = this.bindings.get(participant.id) === actor.socketId;
      const resumed = !bound && input.device !== undefined && (await this.resume(call, participant, actor, input.device, { replaceLive: true }));
      if (bound) {
        await this.replayRelays(call, participant, actor.socketId);
      }
      const payload = await this.statePayload(call, await this.repository.activeParticipants(call.id));
      this.io.to(actor.socketId).emit('group-call:state', resumed ? { ...payload, resumable: true } : payload);
      if (resumed) {
        await this.broadcastState(call.id);
      }
    });
  }

  async onSocketDisconnected(socketId: string, userId: string): Promise<void> {
    if (!this.isEnabled() || !this.holdsCall(socketId)) {
      return;
    }
    const found = await this.repository.findActiveForUser(userId);
    if (!found) {
      return;
    }
    await this.queue.run(found.call.id, async () => {
      const participant = await this.participantOf(found.call.id, userId);
      if (participant && this.bindings.get(participant.id) === socketId) {
        await this.broadcastState(found.call.id);
      }
    });
  }

  async releaseSocket(socketId: string, userId: string): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    const found = await this.repository.findActiveForUser(userId);
    if (!found) {
      return;
    }
    await this.queue.run(found.call.id, async () => {
      const participant = await this.participantOf(found.call.id, userId);
      if (participant && this.bindings.get(participant.id) === socketId) {
        await this.removeParticipant(found.call, participant, 'left');
      }
    });
  }

  async roomCalls(userId: string): Promise<GroupCallRoomCallEntry[]> {
    if (!this.isEnabled()) {
      return [];
    }
    const rooms = await this.roomService.getVisibleRoomsForUser(userId);
    const calls = await this.repository.findLiveRoomCalls(rooms.map((room) => room.id));
    const rosters = await this.repository.activeParticipantsByCall(calls.map((call) => call.id));
    return calls.flatMap((call) => {
      const participants = rosters.get(call.id) ?? [];
      return call.roomId !== null && participants.length > 0 ? [{ roomId: call.roomId, ...roomCallOf(call, participants) }] : [];
    });
  }

  async onRoomMemberRemoved(roomId: string, userId: string): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    const call = await this.repository.findLiveByRoom(roomId);
    if (!call) {
      return;
    }
    await this.queue.run(call.id, async () => {
      const invite = await this.repository.findRingingInvite(call.id, userId, this.nowIso());
      if (invite && (await this.repository.settleInvite(invite.id, 'cancelled'))) {
        this.endRing(call.id, userId, 'cancelled');
      }
      const participant = await this.participantOf(call.id, userId);
      if (participant) {
        await this.removeParticipant(call, participant, 'removed');
      }
      emitToUser(this.io, userId).emit('group-call:room-status', { roomId, call: null });
    });
  }

  async runMaintenance(): Promise<void> {
    if (this.maintaining) {
      return;
    }
    this.maintaining = true;
    try {
      await this.sweep();
    } finally {
      this.maintaining = false;
    }
  }

  private async sweep(): Promise<void> {
    await this.guardedMaintenance('calls', () => this.maintainCalls());
    await this.guardedMaintenance('media', () => this.maintainMedia());
    await this.guardedMaintenance('invites', () => this.expireRingingInvites());
    await this.guardedMaintenance('credentials', () => this.sweepCredentials());
    await this.guardedMaintenance('retired credentials', () => this.revokeRetiredCredentials());
    await this.guardedMaintenance('availability', async () => {
      await this.availability();
    });
  }

  private async maintainCalls(): Promise<void> {
    for (const call of await this.repository.findLive()) {
      if (call.state === 'active') {
        await this.guardedMaintenance(call.id, () => this.queue.run(call.id, () => this.maintainCall(call.id)));
      }
    }
  }

  private async expireRingingInvites(): Promise<void> {
    for (const invite of await this.repository.expireInvites(this.nowIso())) {
      this.endRing(invite.callId, invite.inviteeId, 'missed');
      await this.announceInvite(invite.callId, invite.inviteeId, 'expired');
    }
  }

  startMaintenance(options: { untilClean?: boolean } = {}): () => void {
    const timer = setInterval(() => {
      this.runMaintenance()
        .then(async () => {
          if (options.untilClean && !(await this.hasLeftovers())) {
            clearInterval(timer);
          }
        })
        .catch((err: unknown) => {
          logger.error({ err }, 'Group call maintenance failed');
        });
    }, MAINTENANCE_INTERVAL_MS);
    timer.unref();
    return () => {
      clearInterval(timer);
      this.unloadTimers.clear();
    };
  }

  async closeLeftovers(): Promise<{ pendingCloses: number }> {
    const nowMs = this.now();
    await this.repository.closeAllLive('server-restart', new Date(nowMs).toISOString(), nowMs);
    this.budget.invalidate();
    const pendingCloses = (await this.repository.unclosedSessions()).length;
    void this.guardedMaintenance('credentials', () => this.sweepCredentials());
    const media = this.media;
    if (media && pendingCloses > 0) {
      void this.guardedMaintenance('leftover media', () => media.closeLeftovers());
    }
    return { pendingCloses };
  }

  async hasLeftovers(): Promise<boolean> {
    if (this.media && (await this.repository.hasOverdueCloses(this.now()))) {
      return true;
    }
    return (await this.repository.findDepartedWithCredentials(1)).length > 0;
  }

  private async maintainCall(callId: string): Promise<void> {
    const call = await this.repository.findById(callId);
    if (!call || call.state !== 'active') {
      return;
    }
    const nowMs = this.now();
    if (nowMs - Date.parse(call.createdAt) >= MAX_CALL_DURATION_MS) {
      await this.endCall(callId, 'max-duration');
      return;
    }
    if (!this.topologyOf(call)) {
      await this.endCall(callId, 'server-restart');
      return;
    }
    const joined = await this.repository.activeParticipants(callId);
    const members = await this.membersOf(call, joined);
    for (const participant of joined) {
      if (!members.includes(participant)) {
        await this.removeParticipant(call, participant, 'removed');
        continue;
      }
      if (!this.isConnected(this.bindings.get(participant.id)) && nowMs - this.lastBeatOf(participant) >= GROUP_HEARTBEAT_LIVENESS_MS) {
        await this.removeParticipant(call, participant, 'connection-lost');
      }
    }
    const current = await this.repository.findById(callId);
    if (!current || current.state !== 'active') {
      return;
    }
    const participants = await this.repository.activeParticipants(callId);
    if (participants.length <= 1) {
      const since = this.aloneSince.get(callId) ?? nowMs;
      this.aloneSince.set(callId, since);
      if (nowMs - since >= ALONE_TIMEOUT_MS) {
        await this.endCall(callId, 'alone');
        return;
      }
    }
    if (await this.advanceTopology(current, { type: 'tick', active: userIdsOf(participants), now: nowMs })) {
      await this.broadcastState(callId);
    }
    await this.enforceRelayLimits(callId, nowMs);
  }

  private async maintainMedia(): Promise<void> {
    if (!this.media) {
      return;
    }
    if (!this.isEnabled()) {
      await this.media.maintainLeftovers();
      return;
    }
    const liveCalls: MaintainedCall[] = [];
    await this.guardedMaintenance('live calls', async () => {
      for (const call of await this.repository.findLive()) {
        if (call.state === 'active') {
          liveCalls.push({ call, live: (participant) => this.isLive(participant) });
        }
      }
    });
    const { expired, endCalls } = await this.media.runMaintenance(liveCalls, { serialize: (callId, task) => this.queue.run(callId, task) });
    for (const participantId of expired) {
      await this.guardedMaintenance(participantId, () => this.expireParticipant(participantId));
    }
    for (const { callId, reason } of endCalls) {
      await this.guardedMaintenance(callId, () => this.queue.run(callId, () => this.endCall(callId, reason, { closeMedia: false })));
    }
  }

  private async expireParticipant(participantId: string): Promise<void> {
    const found = await this.repository.findParticipant(participantId);
    if (!found) {
      return;
    }
    await this.queue.run(found.callId, async () => {
      const call = await this.repository.findById(found.callId);
      const participant = await this.repository.findParticipant(participantId);
      if (call?.state === 'active' && SFU_TOPOLOGIES.has(call.topology) && participant?.leftAt === null && !leaseInForce(participant, this.now())) {
        await this.removeParticipant(call, participant, 'lease-expired', { closeMedia: false });
      }
    });
  }

  private async guardedMaintenance(target: string, task: () => Promise<void>): Promise<void> {
    try {
      await task();
    } catch (err) {
      logger.error({ err, target }, 'Group call maintenance failed');
    }
  }

  private async enforceRelayLimits(callId: string, nowMs: number): Promise<void> {
    const since = this.sfuSince.get(callId);
    const switched = since !== undefined && nowMs - since >= MIGRATION_TIMEOUT_MS;
    if (!switched && !(await this.budget.snapshot()).exhausted) {
      return;
    }
    const revoked = await this.dropRelayCredentials(await this.repository.activeParticipants(callId));
    if (switched && revoked) {
      this.sfuSince.delete(callId);
    }
  }

  private async ringRoom(callId: string, room: RoomRecord, kind: CallKind, inviterId: string, nowMs: number): Promise<void> {
    const invitees: string[] = [];
    for (const memberId of room.participants) {
      if (memberId !== inviterId && !(await this.repository.isUserInCall(memberId)) && !(await this.callService.isBusy(memberId))) {
        invitees.push(memberId);
      }
    }
    const createdAt = new Date(nowMs).toISOString();
    const ringExpiresAtMs = nowMs + RING_TIMEOUT_MS;
    const ringExpiresAt = new Date(ringExpiresAtMs).toISOString();
    await this.repository.addInvites(invitees.map((inviteeId) => ({ id: randomUUID(), callId, inviterId, inviteeId, createdAt, expiresAt: ringExpiresAt })));
    for (const inviteeId of invitees) {
      emitToUser(this.io, inviteeId).emit('group-call:incoming', { callId, origin: 'room', roomId: room.id, kind, invitedBy: inviterId, ringExpiresAt });
      this.push?.incomingCall({ userId: inviteeId, callId, roomId: room.id, kind, ringExpiresAtMs, group: true });
    }
  }

  private async removeNonMember(callId: string, userId: string): Promise<void> {
    const call = await this.repository.findById(callId);
    const participant = call ? await this.participantOf(callId, userId) : null;
    if (call && participant) {
      await this.removeParticipant(call, participant, 'removed');
    }
  }

  private async refuseJoined(callId: string, userId: string, inviteId: string | null): Promise<never> {
    await this.removeNonMember(callId, userId);
    if (inviteId !== null && (await this.repository.settleInvite(inviteId, 'cancelled'))) {
      this.endRing(callId, userId, 'cancelled');
      await this.announceInvite(callId, userId, 'expired');
    }
    throw AppError.of('groupCall.inviteRefused');
  }

  private async admit(call: GroupCallRecord, participants: GroupParticipantRecord[], actor: CallActor, device: string, authSessionId: string): Promise<void> {
    const count = participants.length + 1;
    if (count > MAX_GROUP_CALL_PARTICIPANTS) {
      throw AppError.of('groupCall.full');
    }
    if (await this.callService.isBusy(actor.userId)) {
      throw AppError.of('call.alreadyInCall');
    }
    const participantId = randomUUID();
    const lease = count >= 3 ? await this.grantJoinLeases(call, participants, { participantId, userId: actor.userId }, count) : null;
    const nowMs = this.now();
    const outcome = await this.repository.join(call.id, {
      id: participantId,
      userId: actor.userId,
      deviceToken: device,
      authSessionId,
      joinedAt: new Date(nowMs).toISOString(),
      ...(lease ? { lease } : {}),
    });
    if (outcome === 'full') {
      throw AppError.of('groupCall.full');
    }
    if (outcome === 'user-busy') {
      throw AppError.of('call.alreadyInCall');
    }
    if (outcome === 'ended') {
      throw AppError.of('groupCall.invalidState');
    }
    this.bind(participantId, actor.socketId, nowMs);
    this.aloneSince.delete(call.id);
    const invite = await this.repository.findRingingInvite(call.id, actor.userId, new Date(nowMs).toISOString());
    await this.repository.bumpEpoch(call.id);
    this.forgetRelays(call.id);
    await this.advanceTopology(call, { type: 'participants', active: [...userIdsOf(participants), actor.userId], now: nowMs });
    if (call.origin === 'private' && !(invite && (await this.mayStillJoin(call, invite.inviterId, actor.userId)))) {
      await this.refuseJoined(call.id, actor.userId, invite?.id ?? null);
    }
    if (invite && (await this.repository.settleInvite(invite.id, 'accepted'))) {
      this.endRing(call.id, actor.userId, 'answered', actor.socketId);
      await this.announceInvite(call.id, actor.userId, 'accepted');
    }
    await this.broadcastState(call.id);
  }

  private async acceptUpgrade(call: GroupCallRecord, actor: CallActor, device: string, authSessionId: string): Promise<void> {
    const invite = await this.repository.findRingingInvite(call.id, actor.userId, this.nowIso());
    if (!invite || call.sourceCallId === null) {
      throw AppError.of('groupCall.notAllowed');
    }
    const sourceCallId = call.sourceCallId;
    const source = await this.callService.handOverSource(sourceCallId);
    if (!source) {
      throw AppError.of('call.invalidState');
    }
    const userIds = source.participants.map((participant) => participant.userId);
    const members = [...upgradeMembers(source.participants), { participant: { id: randomUUID(), userId: actor.userId, deviceToken: device, authSessionId }, socketId: actor.socketId }];
    if (userIds.includes(actor.userId) || !userIds.includes(invite.inviterId) || !(await this.invitableRoom(invite.inviterId, actor.userId, userIds))) {
      throw AppError.of('groupCall.inviteRefused');
    }
    if (await this.callService.isBusy(actor.userId)) {
      throw AppError.of('call.alreadyInCall');
    }
    await this.requireAvailable('direct', 'accept');
    const holders = members.map(({ participant }) => ({ participantId: participant.id, userId: participant.userId, lease: null }));
    const granted = await this.requireMedia().grantLeases(call.id, holders, holders.length, 'open');
    if (!granted.granted || holders.some((holder) => !granted.leases.has(holder.participantId))) {
      throw AppError.of('groupCall.unavailable');
    }
    const ended = await this.callService.handOver(sourceCallId, {
      guard: this.repository.upgradeGuard({ groupCallId: call.id, sourceCallId, userIds, inviteeId: actor.userId }),
      statements: (_source, endedAtIso) =>
        this.repository.upgradeStatements({
          groupCallId: call.id,
          sourceCallId,
          endedAtIso,
          participants: members.map(({ participant }) => {
            const lease = granted.leases.get(participant.id);
            return { ...participant, joinedAt: endedAtIso, ...(lease ? { lease } : {}) };
          }),
        }),
      announce: () => {
        for (const userId of userIds) {
          emitToUser(this.io, userId).emit('group-call:upgraded', { fromCallId: sourceCallId, callId: call.id });
        }
      },
    });
    if (!ended) {
      throw AppError.of('call.invalidState');
    }
    await this.startUpgraded(call.id, members, invite.id, invite.inviterId, actor);
  }

  private async startUpgraded(callId: string, members: UpgradeMember[], inviteId: string, inviterId: string, actor: CallActor): Promise<void> {
    const nowMs = this.now();
    this.topologies.set(callId, INITIAL_TOPOLOGY);
    for (const { participant, socketId } of members) {
      if (socketId !== null && this.isConnected(socketId)) {
        this.bind(participant.id, socketId, nowMs);
      }
    }
    const call = await this.requireActiveCall(callId);
    const participants = await this.repository.activeParticipants(callId);
    await this.advanceTopology(call, { type: 'participants', active: userIdsOf(participants), now: nowMs });
    if (!(await this.mayStillJoin(call, inviterId, actor.userId))) {
      await this.refuseJoined(callId, actor.userId, inviteId);
    }
    if (await this.repository.settleInvite(inviteId, 'accepted')) {
      this.endRing(callId, actor.userId, 'answered', actor.socketId);
      await this.announceInvite(callId, actor.userId, 'accepted');
    }
    await this.broadcastState(callId);
  }

  private async mayStillJoin(call: GroupCallRecord, inviterId: string, inviteeId: string): Promise<boolean> {
    const participants = await this.repository.activeParticipants(call.id);
    return (await this.invitableRoom(inviterId, inviteeId, userIdsOf(participants).filter((userId) => userId !== inviteeId))) !== null;
  }

  private async inviteContext(actor: CallActor, callId: string, device?: string): Promise<InviteContext> {
    const call = await this.repository.findById(callId);
    if (call) {
      if (call.origin !== 'private') {
        throw AppError.of('groupCall.notAllowed');
      }
      if (call.state !== 'active') {
        throw AppError.of('groupCall.invalidState');
      }
      const participants = await this.repository.activeParticipants(call.id);
      const inviter = participants.find((participant) => participant.userId === actor.userId);
      if (!inviter || this.bindings.get(inviter.id) !== actor.socketId || (device !== undefined && inviter.deviceToken !== device)) {
        throw AppError.of('groupCall.notParticipant');
      }
      const { topology } = await this.loadTopology(call);
      return { call, source: null, userIds: userIdsOf(participants), target: topology === 'direct' ? 'direct' : 'sfu' };
    }
    const source = await this.callService.handOverSource(callId);
    if (!source) {
      throw AppError.of('groupCall.notFound');
    }
    const inviter = source.participants.find((participant) => participant.userId === actor.userId);
    if (!inviter || inviter.socketId !== actor.socketId || (device !== undefined && inviter.device !== device)) {
      throw AppError.of('groupCall.notParticipant');
    }
    return { call: null, source, userIds: source.participants.map((participant) => participant.userId), target: 'direct' };
  }

  private async pendingUpgrade(actor: CallActor, source: HandOverSource | null): Promise<GroupCallRecord> {
    if (!source) {
      throw AppError.of('groupCall.notFound');
    }
    const pending = await this.repository.createPendingUpgrade({
      id: randomBytes(16).toString('base64url'),
      origin: 'private',
      roomId: null,
      sourceCallId: source.callId,
      kind: source.kind,
      createdBy: actor.userId,
      createdAt: this.nowIso(),
    });
    if (!pending) {
      throw AppError.of('groupCall.invalidState');
    }
    return pending;
  }

  private async ringInvitee(callId: string, actor: CallActor, input: { inviteeId: string; envelope: string; device: string }): Promise<void> {
    const current = await this.repository.findById(callId);
    if (!current || current.state === 'ended') {
      throw AppError.of('groupCall.invalidState');
    }
    const context = await this.inviteContext(actor, current.state === 'pending' && current.sourceCallId !== null ? current.sourceCallId : current.id, input.device);
    requireGroupCapable(context.source);
    const { inviteeId } = input;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    if (inviteeId === actor.userId || context.userIds.includes(inviteeId)) {
      throw AppError.of('groupCall.inviteRefused');
    }
    if (context.userIds.length + (await this.repository.pendingSeats(current.id, nowIso)) >= MAX_GROUP_CALL_PARTICIPANTS) {
      throw AppError.of('groupCall.full');
    }
    if (!(await this.invitableRoom(actor.userId, inviteeId, context.userIds))) {
      throw AppError.of('groupCall.inviteRefused');
    }
    if (await this.callService.isBusy(inviteeId)) {
      throw AppError.of('call.peerBusy');
    }
    const fresh: NewInvite = { id: randomUUID(), callId: current.id, inviterId: actor.userId, inviteeId, createdAt: nowIso, expiresAt: new Date(nowMs + RING_TIMEOUT_MS).toISOString() };
    if (!(await this.placeInvite(fresh, nowIso))) {
      throw AppError.of('groupCall.invalidState');
    }
    const ringExpiresAt = fresh.expiresAt;
    const ringExpiresAtMs = Date.parse(ringExpiresAt);
    const room = await this.invitableRoom(actor.userId, inviteeId, context.userIds);
    if (!room) {
      await this.repository.settleInvite(fresh.id, 'cancelled');
      throw AppError.of('groupCall.inviteRefused');
    }
    this.limiter.recordRing(current.id, actor.userId);
    const payload: GroupCallIncomingPayload = { callId: current.id, origin: 'private', roomId: null, kind: current.kind, invitedBy: actor.userId, envelope: input.envelope, ringExpiresAt };
    this.incoming.set(ringKey(current.id, inviteeId), payload);
    emitToUser(this.io, inviteeId).emit('group-call:incoming', payload);
    this.push?.incomingCall({ userId: inviteeId, callId: current.id, roomId: room.id, kind: current.kind, ringExpiresAtMs, group: true });
    this.emitInviteUpdate(context.userIds, { callId: current.id, inviteeId, outcome: 'ringing' });
  }

  private async placeInvite(fresh: NewInvite, nowIso: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if ((await this.repository.addInvites([fresh])) > 0) {
        return true;
      }
      const ringing = await this.repository.findRingingInvite(fresh.callId, fresh.inviteeId, nowIso);
      if (ringing) {
        await this.repository.settleInvite(ringing.id, 'cancelled');
      } else {
        await this.expireRingingInvites();
      }
    }
    return false;
  }

  private async invitableRoom(inviterId: string, inviteeId: string, userIds: string[]): Promise<RoomRecord | null> {
    const room = await this.roomService.findPrivateRoomBetween(inviterId, inviteeId);
    if (!room || !room.visibleTo.includes(inviterId) || privateCallPeer(this.roomService, room, inviterId) !== inviteeId) {
      return null;
    }
    return (await this.blockedWithAny(inviteeId, userIds.filter((userId) => userId !== inviterId))) ? null : room;
  }

  private async blockedWithAny(inviteeId: string, userIds: string[]): Promise<boolean> {
    for (const userId of userIds) {
      const room = await this.roomService.findPrivateRoomBetween(userId, inviteeId);
      if (room && this.roomService.isBlocked(room, userId)) {
        return true;
      }
    }
    return false;
  }

  private async announceInvite(callId: string, inviteeId: string, outcome: GroupCallInviteOutcome): Promise<void> {
    const call = await this.repository.findById(callId);
    if (!call || call.state === 'ended' || call.origin !== 'private') {
      return;
    }
    const source = call.state === 'pending' && call.sourceCallId !== null ? await this.callService.handOverSource(call.sourceCallId) : null;
    const userIds = call.state === 'pending' ? (source?.participants.map((participant) => participant.userId) ?? []) : userIdsOf(await this.repository.activeParticipants(callId));
    this.emitInviteUpdate(userIds, { callId, inviteeId, outcome });
  }

  private emitInviteUpdate(userIds: string[], payload: { callId: string; inviteeId: string; outcome: GroupCallInviteOutcome }): void {
    for (const userId of userIds) {
      emitToUser(this.io, userId).emit('group-call:invite-update', payload);
    }
  }

  private async redeliverInvites(actor: CallActor): Promise<void> {
    const nowIso = this.nowIso();
    for (const [key, payload] of this.incoming) {
      if (key !== ringKey(payload.callId, actor.userId)) {
        continue;
      }
      if (await this.repository.findRingingInvite(payload.callId, actor.userId, nowIso)) {
        this.io.to(actor.socketId).emit('group-call:incoming', payload);
      } else {
        this.incoming.delete(key);
      }
    }
  }

  private async cancelUpgrade(sourceCallId: string): Promise<void> {
    const pending = await this.repository.findLiveBySource(sourceCallId);
    if (!pending || pending.state !== 'pending') {
      return;
    }
    await this.queue.run(pending.id, async () => {
      const current = await this.repository.findById(pending.id);
      if (current?.state === 'pending') {
        await this.endCall(current.id, 'cancelled');
      }
    });
  }

  private async grantJoinLeases(
    call: GroupCallRecord,
    participants: GroupParticipantRecord[],
    joiner: { participantId: string; userId: string },
    count: number,
  ): Promise<ParticipantLease> {
    const media = this.requireMedia();
    const topology = await this.loadTopology(call);
    const holders = [
      ...participants.map((participant) => ({ participantId: participant.id, userId: participant.userId, lease: leaseOf(participant) })),
      { ...joiner, lease: null },
    ];
    const result = await media.grantLeases(call.id, holders, count, topology.topology === 'direct' ? 'open' : 'join');
    for (const participant of participants) {
      const granted = result.leases.get(participant.id);
      if (granted) {
        await this.repository.setLease(participant.id, granted);
      }
    }
    const lease = result.leases.get(joiner.participantId);
    if (!result.granted || !lease) {
      throw AppError.of('groupCall.unavailable');
    }
    return lease;
  }

  private async transfer(
    call: GroupCallRecord,
    participant: GroupParticipantRecord,
    participants: GroupParticipantRecord[],
    actor: CallActor,
    device: string,
    authSessionId: string,
  ): Promise<void> {
    const previous = this.bindings.get(participant.id);
    if (previous === actor.socketId && participant.deviceToken === device && participant.authSessionId === authSessionId) {
      await this.broadcastState(call.id);
      return;
    }
    const nowMs = this.now();
    if (!(await this.repository.rebindDevice(participant.id, device, authSessionId, nowMs))) {
      throw AppError.of('groupCall.notParticipant');
    }
    this.forgetRelays(call.id);
    this.bind(participant.id, actor.socketId, nowMs);
    this.limiter.allowNextIceServers(call.id, participant.userId, actor.socketId);
    this.mediaStates.delete(participant.id);
    await this.repository.bumpEpoch(call.id);
    if (previous !== undefined && previous !== actor.socketId) {
      this.io.to(previous).emit('group-call:transferred', { callId: call.id });
    }
    this.closeParticipantMedia(participant, true);
    await this.dropRelayCredentials([participant]);
    await this.advanceTopology(call, { type: 'participants', active: userIdsOf(participants), now: nowMs });
    await this.broadcastState(call.id);
  }

  private async removeParticipant(
    call: GroupCallRecord,
    participant: GroupParticipantRecord,
    reason: GroupCallLeftReason,
    options: MediaCloseOptions = { closeMedia: true },
  ): Promise<void> {
    const left = await this.repository.leave(participant.id, reason, this.nowIso());
    if (!left) {
      return;
    }
    this.forgetParticipant(left.id);
    this.forgetRelays(call.id);
    emitToUser(this.io, left.userId).emit('group-call:left', { callId: call.id, reason });
    if (options.closeMedia) {
      this.closeParticipantMedia(left, false);
    }
    await this.dropRelayCredentials([left]);
    const remaining = await this.repository.activeParticipants(call.id);
    if (remaining.length === 0) {
      await this.endCall(call.id, 'completed', options);
      return;
    }
    if (remaining.length === 1) {
      if ((await this.repository.ringingInvites(call.id, this.nowIso())).length === 0) {
        await this.endCall(call.id, 'alone', options);
        return;
      }
      this.aloneSince.set(call.id, this.now());
    }
    await this.advanceTopology(call, { type: 'participants', active: userIdsOf(remaining), now: this.now() });
    await this.broadcastState(call.id);
  }

  private async endCall(callId: string, reason: GroupCallEndReason, options: MediaCloseOptions = { closeMedia: true }): Promise<void> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const participants = await this.repository.activeParticipants(callId);
    const invites = await this.repository.ringingInvites(callId, nowIso);
    const ended = await this.repository.end(callId, reason, nowIso, nowMs);
    if (!ended) {
      return;
    }
    this.topologies.delete(callId);
    this.aloneSince.delete(callId);
    this.forgetRelays(callId);
    this.sfuSince.delete(callId);
    for (const participant of participants) {
      this.forgetParticipant(participant.id);
    }
    this.limiter.forgetCall(callId);
    if (options.closeMedia) {
      this.closeCallMedia(callId);
    }
    await this.dropRelayCredentials(participants);
    const payload = { callId, reason, endedAt: ended.endedAt ?? nowIso };
    for (const participant of participants) {
      emitToUser(this.io, participant.userId).emit('group-call:ended', payload);
    }
    for (const invite of invites) {
      this.endRing(callId, invite.inviteeId, 'cancelled');
    }
    this.announcedRosters.delete(callId);
    if (ended.origin === 'room' && ended.roomId !== null) {
      await this.announceRoomStatus(ended.roomId, null);
    }
    this.budget.invalidate();
  }

  private async advanceTopology(call: GroupCallRecord, event: TopologyEvent): Promise<boolean> {
    const current = await this.loadTopology(call);
    const step = stepTopology(current, event);
    const moved = step.state.topology !== current.topology;
    if (step.closeSfu) {
      await this.repository.returnToDirect(call.id, this.now());
    } else if (moved) {
      await this.repository.setTopology(call.id, step.state.topology);
    }
    this.topologies.set(call.id, step.state);
    if (moved) {
      await this.followTopology(call.id, step.state.topology, event.now);
    }
    if (step.closeSfu) {
      this.closeCallMedia(call.id);
    }
    return moved;
  }

  private async followTopology(callId: string, topology: GroupTopology, nowMs: number): Promise<void> {
    if (topology === 'sfu') {
      this.signalQueue.delete(callId);
      this.sfuSince.set(callId, nowMs);
      return;
    }
    if (topology === 'direct') {
      this.relayedKeys.delete(callId);
    }
    if (this.sfuSince.delete(callId)) {
      await this.dropRelayCredentials(await this.repository.activeParticipants(callId));
    }
  }

  private topologyOf(call: GroupCallRecord): TopologyState | null {
    return this.topologies.get(call.id) ?? (call.topology === 'direct' ? INITIAL_TOPOLOGY : null);
  }

  private async loadTopology(call: GroupCallRecord): Promise<TopologyState> {
    const topology = this.topologyOf(call);
    if (!topology) {
      await this.endCall(call.id, 'server-restart');
      throw AppError.of('groupCall.invalidState');
    }
    return topology;
  }

  private async broadcastState(callId: string): Promise<void> {
    const call = await this.repository.findById(callId);
    if (!call || call.state !== 'active') {
      return;
    }
    const participants = await this.repository.activeParticipants(callId);
    const payload = await this.statePayload(call, participants);
    for (const participant of participants) {
      emitToUser(this.io, participant.userId).emit('group-call:state', payload);
    }
    await this.announceRosterChange(call, participants);
  }

  private async announceRosterChange(call: GroupCallRecord, participants: GroupParticipantRecord[]): Promise<void> {
    if (call.origin !== 'room' || call.roomId === null) {
      return;
    }
    const roster = userIdsOf(participants).join(',');
    if (this.announcedRosters.get(call.id) === roster) {
      return;
    }
    if (await this.announceRoomStatus(call.roomId, roomCallOf(call, participants))) {
      this.announcedRosters.set(call.id, roster);
    }
  }

  private async announceRoomStatus(roomId: string, status: GroupCallRoomCall | null): Promise<boolean> {
    try {
      const room = await this.roomService.getRoomById(roomId);
      for (const memberId of room?.participants ?? []) {
        emitToUser(this.io, memberId).emit('group-call:room-status', { roomId, call: status });
      }
      return room !== null;
    } catch (err) {
      logger.error({ err, roomId }, 'Failed to announce the room call status');
      return false;
    }
  }

  private announceSources(callId: string): void {
    this.queue
      .run(callId, () => this.broadcastState(callId))
      .catch((err: unknown) => {
        logger.error({ err, callId }, 'Failed to broadcast group call sources');
      });
  }

  private async statePayload(call: GroupCallRecord, participants: GroupParticipantRecord[]): Promise<GroupCallStatePayload> {
    const { level } = await this.budget.snapshot();
    const sources = sourcesByUser(await this.repository.openSources(call.id));
    const profiles = await this.profilesOf(participants);
    return {
      callId: call.id,
      origin: call.origin,
      roomId: call.roomId,
      kind: call.kind,
      topology: call.topology,
      epoch: call.epoch,
      createdAt: call.createdAt,
      degrade: degradeFor(level),
      participants: participants.map((participant) => {
        const media = this.mediaStates.get(participant.id);
        const published = sources.get(participant.userId);
        const profile = profiles.get(participant.userId);
        return {
          userId: participant.userId,
          nickname: profile?.nickname ?? '',
          avatar: profile?.avatar ?? 0,
          joinedAt: participant.joinedAt,
          live: this.isConnected(this.bindings.get(participant.id)),
          ...(media ? { media: { ...media } } : {}),
          ...(published ? { sources: published } : {}),
        };
      }),
    };
  }

  private async profilesOf(participants: GroupParticipantRecord[]): Promise<Map<string, { nickname: string; avatar: number }>> {
    const profiles = new Map<string, { nickname: string; avatar: number }>();
    const missing: string[] = [];
    for (const { userId } of participants) {
      const cached = this.userService.getCachedProfile(userId);
      if (cached) {
        profiles.set(userId, cached);
      } else {
        missing.push(userId);
      }
    }
    if (missing.length > 0) {
      for (const [userId, user] of await this.userService.getUsersByIds(missing)) {
        profiles.set(userId, user);
      }
    }
    return profiles;
  }

  private async requireActiveCall(callId: string): Promise<GroupCallRecord> {
    const call = await this.repository.findById(callId);
    if (!call) {
      throw AppError.of('groupCall.notFound');
    }
    if (call.state !== 'active') {
      throw AppError.of('groupCall.invalidState');
    }
    return call;
  }

  private async requireMayJoin(call: GroupCallRecord, userId: string, participants: GroupParticipantRecord[]): Promise<void> {
    if (call.origin === 'room') {
      const room = call.roomId ? await this.roomService.getRoomById(call.roomId) : null;
      if (!room || !this.roomService.isParticipant(room, userId)) {
        throw AppError.of('groupCall.notAllowed');
      }
      return;
    }
    if (participants.some((participant) => participant.userId === userId)) {
      return;
    }
    const invite = await this.repository.findRingingInvite(call.id, userId, this.nowIso());
    if (!invite) {
      throw AppError.of('groupCall.notAllowed');
    }
    if (!(await this.invitableRoom(invite.inviterId, userId, userIdsOf(participants)))) {
      throw AppError.of('groupCall.inviteRefused');
    }
  }

  private async participantOf(callId: string, userId: string): Promise<GroupParticipantRecord | null> {
    const participants = await this.repository.activeParticipants(callId);
    return participants.find((participant) => participant.userId === userId) ?? null;
  }

  private async membersOf(call: GroupCallRecord, participants: GroupParticipantRecord[]): Promise<GroupParticipantRecord[]> {
    if (call.origin !== 'room') {
      return participants;
    }
    const room = call.roomId ? await this.roomService.getRoomById(call.roomId) : null;
    return participants.filter((participant) => room !== null && this.roomService.isParticipant(room, participant.userId));
  }

  private async requireRelayContext(actor: CallActor, callId: string): Promise<RelayContext> {
    const call = await this.requireActiveCall(callId);
    const participants = await this.repository.activeParticipants(callId);
    const members = await this.membersOf(call, participants);
    const sender = members.find((participant) => participant.userId === actor.userId);
    if (!sender || this.bindings.get(sender.id) !== actor.socketId) {
      throw AppError.of('groupCall.notParticipant');
    }
    return { call, sender, participants, peers: members.filter((participant) => participant !== sender) };
  }

  private async requireTopology(call: GroupCallRecord, allowed: GroupTopology[]): Promise<void> {
    if (!allowed.includes((await this.loadTopology(call)).topology)) {
      throw AppError.of('groupCall.invalidState');
    }
  }

  private async requireDirectPair(actor: CallActor, callId: string): Promise<RelayContext> {
    const context = await this.requireRelayContext(actor, callId);
    await this.requireTopology(context.call, DIRECT_ROUTES);
    if (context.peers.length !== 1) {
      throw AppError.of('groupCall.invalidState');
    }
    return context;
  }

  private async storeCredential(actor: CallActor, callId: string, provider: TurnProvider, credential: TurnCredential, expiresAtMs: number): Promise<void> {
    try {
      await this.queue.run(callId, async () => {
        const { sender } = await this.requireDirectPair(actor, callId);
        const previous = splitUsernames(sender.turnUsername);
        if (!(await this.repository.recordTurnIssued(sender.id, [credential.username, ...previous].join(','), this.nowIso()))) {
          throw AppError.of('groupCall.notParticipant');
        }
        this.budget.invalidate();
        const owner = { callId, participantId: sender.id };
        this.credentials.hold(owner, credential, expiresAtMs);
        this.credentials.retire(owner, previous, this.now());
      });
    } catch (err) {
      if ((await revokeUsernames(provider, [credential.username])).length > 0) {
        logger.error({ callId }, 'Failed to revoke an unused TURN credential of a group call');
      }
      this.budget.invalidate();
      throw err;
    }
  }

  private async resume(
    call: GroupCallRecord,
    participant: GroupParticipantRecord,
    actor: CallActor,
    device: string,
    { replaceLive }: { replaceLive: boolean },
  ): Promise<boolean> {
    if (participant.deviceToken !== device || participant.authSessionId !== this.sessionIdOf(actor) || this.superseded.get(participant.id)?.has(actor.socketId)) {
      return false;
    }
    const previous = this.bindings.get(participant.id);
    if (!replaceLive && this.isConnected(previous)) {
      return false;
    }
    this.bind(participant.id, actor.socketId, this.now());
    this.limiter.allowNextIceServers(call.id, participant.userId, actor.socketId);
    if (previous !== undefined && previous !== actor.socketId) {
      this.superseded.set(participant.id, (this.superseded.get(participant.id) ?? new Set<string>()).add(previous));
      this.io.to(previous).emit('group-call:transferred', { callId: call.id });
    }
    await this.replayRelays(call, participant, actor.socketId);
    return true;
  }

  private async replayRelays(call: GroupCallRecord, participant: GroupParticipantRecord, socketId: string): Promise<void> {
    const members = await this.membersOf(call, await this.repository.activeParticipants(call.id));
    if (!members.some((member) => member.id === participant.id)) {
      return;
    }
    const senders = new Set(userIdsOf(members));
    if (this.isConnected(socketId)) {
      for (const queued of this.signalQueue.take(call.id, participant.id, this.now())) {
        if (senders.has(queued.from)) {
          this.io.to(socketId).emit('group-call:signal', queued);
        }
      }
    }
    for (const key of this.relayedKeys.latestFor(call.id, participant.id, call.epoch)) {
      if (senders.has(key.from)) {
        this.io.to(socketId).emit('group-call:keys', key);
      }
    }
  }

  private forgetRelays(callId: string): void {
    this.signalQueue.delete(callId);
    this.relayedKeys.delete(callId);
  }

  private reachableSocket(participant: GroupParticipantRecord): string | null {
    const bound = this.bindings.get(participant.id);
    return bound !== undefined && isUserSocket(this.io, bound, participant.userId) ? bound : null;
  }

  private mayActFor(participant: GroupParticipantRecord, socketId: string): boolean {
    const bound = this.bindings.get(participant.id);
    return bound === socketId || !this.isConnected(bound);
  }

  private rememberMedia(participantId: string, media: GroupCallMediaState): boolean {
    const previous = this.mediaStates.get(participantId);
    const screen = media.screen === true;
    this.mediaStates.set(participantId, { muted: media.muted, camera: media.camera, ...(screen ? { screen } : {}) });
    return !previous || previous.muted !== media.muted || previous.camera !== media.camera || (previous.screen === true) !== screen;
  }

  private screenExclusive<T>(callId: string, task: () => Promise<T>): Promise<T> {
    return this.media ? this.media.screenExclusive(callId, task) : task();
  }

  private async claimScreen(callId: string, participant: GroupParticipantRecord, media: GroupCallMediaState): Promise<{ busy: boolean; changed: boolean }> {
    const busy = await this.screenTakenByOther(callId, participant);
    return { busy, changed: this.rememberMedia(participant.id, busy ? { ...media, screen: false } : media) };
  }

  private async screenTakenByOther(callId: string, participant: GroupParticipantRecord): Promise<boolean> {
    const owner = await this.repository.openScreenOwner(callId);
    if (owner !== null) {
      return owner !== participant.userId;
    }
    if (this.mediaStates.get(participant.id)?.screen === true) {
      return false;
    }
    return this.screenClaimedByOther(callId, participant.userId);
  }

  private async screenClaimedByOther(callId: string, userId: string): Promise<boolean> {
    const participants = await this.repository.activeParticipants(callId);
    return participants.some((participant) => participant.userId !== userId && this.mediaStates.get(participant.id)?.screen === true);
  }

  private bind(participantId: string, socketId: string, nowMs: number): void {
    this.bindings.set(participantId, socketId);
    this.beats.set(participantId, nowMs);
  }

  private forgetParticipant(participantId: string): void {
    this.unloadTimers.cancel(participantId);
    this.bindings.delete(participantId);
    this.superseded.delete(participantId);
    this.beats.delete(participantId);
    this.mediaStates.delete(participantId);
  }

  private lastBeatOf(participant: GroupParticipantRecord): number {
    return this.beats.get(participant.id) ?? Date.parse(participant.lastHeartbeatAt);
  }

  private isLive(participant: GroupParticipantRecord): boolean {
    return this.now() - this.lastBeatOf(participant) < GROUP_HEARTBEAT_LIVENESS_MS;
  }

  private endRing(callId: string, userId: string, reason: RingEndReason, exceptSocketId?: string): void {
    this.incoming.delete(ringKey(callId, userId));
    const target = this.io.in(userRoom(userId));
    (exceptSocketId === undefined ? target : target.except(exceptSocketId)).emit('group-call:ring-ended', { callId });
    this.push?.callEnded({ userId, callId, reason });
  }

  private closeParticipantMedia(participant: GroupParticipantRecord, tail: boolean): void {
    this.media?.closeParticipant(participant, { tail }).catch((err: unknown) => {
      logger.error({ err, callId: participant.callId }, 'Failed to close the media of a group call participant');
    });
  }

  private closeCallMedia(callId: string): void {
    this.media?.closeCall(callId).catch((err: unknown) => {
      logger.error({ err, callId }, 'Failed to close the media of a group call');
    });
  }

  private async followRelayRoute(participant: GroupParticipantRecord, relayed: boolean, nowIso: string): Promise<void> {
    const open = participant.relaySince !== null;
    if (relayed ? open || splitUsernames(participant.turnUsername).length === 0 : !open) {
      return;
    }
    await this.repository.setRelayWindow(participant.id, relayed, nowIso);
  }

  private async revokeRetiredCredentials(): Promise<void> {
    const provider = this.turnProvider;
    for (const { owner, usernames } of this.credentials.takeDue(this.now())) {
      if (!provider) {
        continue;
      }
      await this.guardedMaintenance(owner.callId, () =>
        this.queue.run(owner.callId, async () => {
          const participant = await this.repository.findParticipant(owner.participantId);
          if (!participant || participant.leftAt !== null || participant.turnUsername === null) {
            return;
          }
          const remaining = await revokeRetiredUsernames(provider, participant.turnUsername, usernames);
          if (remaining !== null) {
            await this.repository.closeRelayWindow(participant.id, this.nowIso(), participant.turnUsername, remaining.length > 0 ? remaining.join(',') : null);
          }
        }),
      );
    }
  }

  private async dropRelayCredentials(participants: GroupParticipantRecord[]): Promise<boolean> {
    for (const participant of participants) {
      this.credentials.forget({ callId: participant.callId, participantId: participant.id });
    }
    const provider = this.turnProvider;
    if (!provider) {
      return true;
    }
    let revoked = true;
    for (const participant of participants) {
      const stored = participant.turnUsername;
      if (stored === null) {
        continue;
      }
      const failed = await revokeUsernames(provider, splitUsernames(stored));
      if (failed.length > 0) {
        revoked = false;
        logger.error({ callId: participant.callId }, 'Failed to revoke the TURN credential of a group call participant');
      }
      await this.repository.closeRelayWindow(participant.id, this.nowIso(), stored, failed.length > 0 ? failed.join(',') : null);
      this.budget.invalidate();
    }
    return revoked;
  }

  private async sweepCredentials(): Promise<void> {
    for (const participant of await this.repository.findDepartedWithCredentials(REVOKE_SWEEP_BATCH)) {
      const expired = participant.leftAt !== null && this.now() - Date.parse(participant.leftAt) > TURN_TTL_SECONDS * 1000;
      if (participant.turnUsername !== null && (expired || !this.turnProvider)) {
        await this.repository.closeRelayWindow(participant.id, this.nowIso(), participant.turnUsername, null);
      } else {
        await this.dropRelayCredentials([participant]);
      }
    }
  }

  private isConnected(socketId: string | undefined): socketId is string {
    return socketId !== undefined && this.io.sockets.sockets.has(socketId);
  }

  private sessionIdOf(actor: CallActor): string | undefined {
    return this.io.sockets.sockets.get(actor.socketId)?.data.sessionId;
  }

  private authSessionOf(actor: CallActor): string {
    const sessionId = this.sessionIdOf(actor);
    if (!sessionId) {
      throw AppError.of('groupCall.notAllowed');
    }
    return sessionId;
  }

  private isEnabled(): boolean {
    return this.enabled && this.media !== null;
  }

  private requireEnabled(): void {
    if (!this.isEnabled()) {
      throw AppError.of('groupCall.disabled');
    }
  }

  private requireMedia(): GroupCallMediaControl {
    if (!this.media || !this.enabled) {
      throw AppError.of('groupCall.disabled');
    }
    return this.media;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }
}

function requireRecipient(peers: GroupParticipantRecord[], userId: string): GroupParticipantRecord {
  const recipient = peers.find((participant) => participant.userId === userId);
  if (!recipient) {
    throw AppError.of('groupCall.notParticipant');
  }
  return recipient;
}

function requireGroupCapable(source: HandOverSource | null): void {
  if (source && !source.participants.every((participant) => participant.groupCapable)) {
    throw AppError.of('groupCall.peerUnsupported');
  }
}

function upgradeMembers(participants: HandOverParticipant[]): UpgradeMember[] {
  return participants.map(({ userId, socketId, device, authSessionId, groupCapable }) => {
    if (!groupCapable || device === null || authSessionId === null) {
      throw AppError.of('groupCall.peerUnsupported');
    }
    return { participant: { id: randomUUID(), userId, deviceToken: device, authSessionId }, socketId };
  });
}

function roomCallOf(call: GroupCallRecord, participants: GroupParticipantRecord[]): GroupCallRoomCall {
  return { callId: call.id, kind: call.kind, participants: userIdsOf(participants), startedAt: call.createdAt };
}

function ringKey(callId: string, userId: string): string {
  return `${callId}:${userId}`;
}

function sourcesByUser(published: PublishedSource[]): Map<string, GroupCallSources> {
  const sources = new Map<string, GroupCallSources>();
  for (const { userId, kind, trackName } of published) {
    const current = sources.get(userId) ?? {};
    current[kind] = trackName;
    sources.set(userId, current);
  }
  return sources;
}

function userIdsOf(participants: GroupParticipantRecord[]): string[] {
  return participants.map((participant) => participant.userId);
}
