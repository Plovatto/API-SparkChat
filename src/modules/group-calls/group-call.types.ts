import type { groupCallInvites, groupCallParticipants, groupCalls, groupCallSfuSessions, groupCallTracks } from '../../database/schema.js';
import { HEARTBEAT_TIMEOUT_MS, type CallKind } from '../calls/index.js';
import type { AdmissionPurpose, LeaseWindow } from './sfu-lease.js';

export type SfuTrackKind = 'audio' | 'camera' | 'screen' | 'screenAudio';

const AUDIO_TRACK_KINDS: ReadonlySet<string> = new Set<SfuTrackKind>(['audio', 'screenAudio']);

export function isAudioKind(kind: string): boolean {
  return AUDIO_TRACK_KINDS.has(kind);
}

export type SimulcastLayer = 'high' | 'low';

export type GroupDegrade = 'none' | 'video-low';

export const CAMERA_RIDS: Record<SimulcastLayer, string> = { high: 'h', low: 'l' };

export type SessionDescription = { type: 'offer' | 'answer'; sdp: string };

export const MAX_GROUP_CALL_PARTICIPANTS = 8;
export const MAX_RINGING_ROOM_MEMBERS = 8;
export const ALONE_TIMEOUT_MS = 300_000;
export const DIRECT_RETURN_DELAY_MS = 10_000;
export const MIGRATION_TIMEOUT_MS = 45_000;
export const DIRECT_RETRY_MS = 120_000;
export const GROUP_HEARTBEAT_LIVENESS_MS = HEARTBEAT_TIMEOUT_MS;
export const UNLOAD_LEAVE_GRACE_SFU_MS = 30_000;
export const MAX_KEY_ENVELOPE_LENGTH = 2048;
export const MAX_SDP_LENGTH = 64 * 1024;
export const MAX_PULLS_PER_REQUEST = 16;
export const MAX_LAYER_UPDATES_PER_REQUEST = 16;
export const SFU_RESTART_COOLDOWN_MS = 3000;
export const GROUP_CALL_AVAILABILITY_CACHE_MS = 5000;

export type GroupCallOrigin = 'room' | 'private';

export type GroupCallState = 'pending' | 'active' | 'ended';

export const LIVE_GROUP_CALL_STATES: GroupCallState[] = ['pending', 'active'];

export type GroupTopology = 'direct' | 'sfu' | 'to-direct';

export const SFU_TOPOLOGIES: ReadonlySet<GroupTopology> = new Set<GroupTopology>(['sfu', 'to-direct']);

export type GroupCallEndReason = 'completed' | 'alone' | 'server-restart' | 'quota-exhausted' | 'cancelled';

export type ParticipantLeaveReason = 'left' | 'removed' | 'connection-lost' | 'lease-expired' | 'blocked' | 'call-ended';

export type GroupInviteState = 'ringing' | 'accepted' | 'declined' | 'expired' | 'cancelled';

export type SfuTrackDirection = 'publish' | 'pull';

export type GroupCallRecord = Omit<typeof groupCalls.$inferSelect, 'origin' | 'kind' | 'state' | 'topology' | 'endReason'> & {
  origin: GroupCallOrigin;
  kind: CallKind;
  state: GroupCallState;
  topology: GroupTopology;
  endReason: GroupCallEndReason | null;
};

export type GroupParticipantRecord = Omit<typeof groupCallParticipants.$inferSelect, 'leaveReason'> & {
  leaveReason: ParticipantLeaveReason | null;
};

export type GroupInviteRecord = Omit<typeof groupCallInvites.$inferSelect, 'state'> & { state: GroupInviteState };

export type SfuSessionRecord = typeof groupCallSfuSessions.$inferSelect;

export type SfuTrackRecord = Omit<typeof groupCallTracks.$inferSelect, 'direction' | 'kind'> & {
  direction: SfuTrackDirection;
  kind: SfuTrackKind;
};

export type NewGroupCall = Pick<GroupCallRecord, 'id' | 'origin' | 'roomId' | 'sourceCallId' | 'kind' | 'createdBy' | 'createdAt'>;

export interface ParticipantLease {
  window: LeaseWindow;
  expiresAtMs: number;
}

export type NewParticipant = Pick<GroupParticipantRecord, 'id' | 'userId' | 'deviceToken' | 'authSessionId' | 'joinedAt'> & {
  lease?: ParticipantLease;
};

export type NewInvite = Omit<GroupInviteRecord, 'state'>;

export interface LeaseHolder {
  participantId: string;
  userId: string;
  lease: ParticipantLease | null;
}

export interface LeaseGrantResult {
  granted: boolean;
  leases: Map<string, ParticipantLease>;
}

export type NewSfuSession = Pick<SfuSessionRecord, 'id' | 'callId' | 'participantId' | 'userId' | 'createdAt'>;

export type NewSfuTrack = Pick<SfuTrackRecord, 'id' | 'sessionId' | 'callId' | 'direction' | 'kind' | 'mid' | 'trackName' | 'sourceTrackId' | 'rid' | 'createdAt'>;

export interface SfuPull {
  track: SfuTrackRecord;
  publisherSessionId: string;
  publisherTrackName: string;
}

export interface PublishedSource {
  userId: string;
  kind: SfuTrackKind;
  trackName: string;
}

export type SourcesListener = (callId: string) => void;

export type ScreenClaims = (callId: string, userId: string) => Promise<boolean>;

export interface CountedPull {
  track: SfuTrackRecord;
  sourceClosing: boolean;
}

export interface MaintainedCall {
  call: GroupCallRecord;
  live: (participant: GroupParticipantRecord) => boolean;
}

export interface MediaMaintenanceResult {
  expired: string[];
  endCalls: { callId: string; reason: GroupCallEndReason }[];
}

export type CallSerializer = <T>(callId: string, task: () => Promise<T>) => Promise<T>;

export interface SfuActor {
  userId: string;
  authSessionId: string;
  callId: string;
  device: string;
}

export interface SfuPublishTrack {
  mid: string;
  kind: SfuTrackKind;
}

export interface SfuPullRequest {
  userId: string;
  kind: SfuTrackKind;
  layer?: SimulcastLayer;
}

export interface SfuNegotiation {
  sessionDescription?: SessionDescription;
  requiresImmediateRenegotiation: boolean;
}

export interface GroupCallMediaRoutes {
  openSession(actor: SfuActor, input?: { restart?: boolean }): Promise<{ sessionId: string }>;
  publish(
    actor: SfuActor,
    input: { sessionDescription: SessionDescription; tracks: SfuPublishTrack[] },
  ): Promise<SfuNegotiation & { tracks: (SfuPublishTrack & { ok: boolean })[] }>;
  pull(actor: SfuActor, input: { tracks: SfuPullRequest[] }): Promise<SfuNegotiation & { tracks: { userId: string; kind: SfuTrackKind; mid: string | null }[] }>;
  renegotiate(actor: SfuActor, input: { sessionDescription: SessionDescription }): Promise<void>;
  close(actor: SfuActor, input: { mids: string[]; sessionDescription?: SessionDescription }): Promise<SfuNegotiation>;
  setLayers(actor: SfuActor, input: { tracks: { mid: string; layer: SimulcastLayer }[] }): Promise<void>;
}

export interface GroupCallMediaControl {
  grantLeases(callId: string, holders: LeaseHolder[], activeCount: number, purpose: AdmissionPurpose): Promise<LeaseGrantResult>;
  closeParticipant(participant: GroupParticipantRecord, options: { tail: boolean }): Promise<void>;
  closeCall(callId: string): Promise<void>;
  runMaintenance(liveCalls: MaintainedCall[], options?: { serialize?: CallSerializer }): Promise<MediaMaintenanceResult>;
  closeLeftovers(): Promise<void>;
  maintainLeftovers(): Promise<void>;
  onSourcesChanged(listener: SourcesListener): void;
  useScreenClaims(claims: ScreenClaims): void;
  screenExclusive<T>(callId: string, task: () => Promise<T>): Promise<T>;
}
