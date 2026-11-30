import type { groupCallInvites, groupCallParticipants, groupCalls, groupCallSfuSessions, groupCallTracks } from '../../database/schema.js';
import { HEARTBEAT_TIMEOUT_MS, type CallKind } from '../calls/index.js';
import type { AdmissionPurpose, LeaseWindow } from './sfu-lease.js';

export type SfuTrackKind = 'audio' | 'camera' | 'screen';

export type SimulcastLayer = 'high' | 'low';

export type GroupDegrade = 'none' | 'video-low' | 'audio-only';

export const CAMERA_RIDS: Record<SimulcastLayer, string> = { high: 'h', low: 'l' };

export type SessionDescription = { type: 'offer' | 'answer'; sdp: string };

export const MAX_GROUP_CALL_PARTICIPANTS = 8;
export const MAX_RINGING_ROOM_MEMBERS = 8;
export const ALONE_TIMEOUT_MS = 300_000;
export const DIRECT_RETURN_DELAY_MS = 30_000;
export const MIGRATION_TIMEOUT_MS = 45_000;
export const DIRECT_RETRY_MS = 120_000;
export const GROUP_HEARTBEAT_LIVENESS_MS = HEARTBEAT_TIMEOUT_MS;
export const MAX_KEY_ENVELOPE_LENGTH = 2048;
export const MAX_SDP_LENGTH = 32 * 1024;

export type GroupCallOrigin = 'room' | 'private';

export type GroupCallState = 'pending' | 'active' | 'ended';

export type GroupTopology = 'direct' | 'sfu' | 'to-direct';

export type GroupCallEndReason = 'completed' | 'alone' | 'max-duration' | 'server-restart' | 'quota-exhausted' | 'cancelled';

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

export interface GroupCallMediaControl {
  grantLeases(callId: string, holders: LeaseHolder[], activeCount: number, purpose: AdmissionPurpose): Promise<LeaseGrantResult>;
  closeParticipant(participant: GroupParticipantRecord, options: { tail: boolean }): Promise<void>;
  closeCall(callId: string): Promise<void>;
}
