import type { CallKind, CallMediaState, IceServer } from '../calls/index.js';
import type { GroupCallEndReason, GroupCallOrigin, GroupDegrade, GroupTopology, ParticipantLeaveReason, SfuTrackKind } from './group-call.types.js';

export interface GroupCallMediaState extends CallMediaState {
  screen?: boolean;
}

export type GroupCallSources = Partial<Record<SfuTrackKind, string>>;

export interface GroupCallParticipantView {
  userId: string;
  nickname: string;
  avatar: number;
  joinedAt: string;
  live: boolean;
  media?: GroupCallMediaState;
  sources?: GroupCallSources;
}

export interface GroupCallStatePayload {
  callId: string;
  origin: GroupCallOrigin;
  roomId: string | null;
  kind: CallKind;
  topology: GroupTopology;
  epoch: number;
  createdAt: string;
  degrade: GroupDegrade;
  participants: GroupCallParticipantView[];
  resumable?: true;
}

export interface GroupCallIncomingPayload {
  callId: string;
  origin: GroupCallOrigin;
  roomId: string | null;
  kind: CallKind;
  invitedBy: string;
  envelope?: string;
  ringExpiresAt: string;
}

export interface GroupCallRoomCall {
  callId: string;
  kind: CallKind;
  participants: string[];
  startedAt: string;
}

export interface GroupCallRoomStatusPayload {
  roomId: string;
  call: GroupCallRoomCall | null;
}

export interface GroupCallRoomCallEntry extends GroupCallRoomCall {
  roomId: string;
}

export type GroupCallLeftReason = Exclude<ParticipantLeaveReason, 'call-ended'>;

export type GroupCallReadyTopology = Exclude<GroupTopology, 'to-direct'>;

export interface GroupCallKeyEnvelope {
  to: string;
  envelope: string;
}

export interface GroupCallKeyPayload {
  callId: string;
  epoch: number;
  from: string;
  envelope: string;
}

export interface GroupCallIceServersPayload {
  callId: string;
  iceServers: IceServer[];
  expiresAt: string;
  degrade: GroupDegrade;
}

export type GroupCallInviteOutcome = 'ringing' | 'accepted' | 'declined' | 'expired';

export interface GroupCallClientToServerEvents {
  'group-call:start': (payload: { callId: string; roomId: string; kind: CallKind; device: string }) => void;
  'group-call:join': (payload: { callId: string; device: string }) => void;
  'group-call:decline': (payload: { callId: string }) => void;
  'group-call:leave': (payload: { callId: string; force?: boolean }) => void;
  'group-call:unload': (payload: { callId: string }) => void;
  'group-call:heartbeat': (payload: { callId: string; device: string; relayed?: boolean; media?: GroupCallMediaState }) => void;
  'group-call:availability': () => void;
  'group-call:room-calls': () => void;
  'group-call:sync': (payload?: { device?: string }) => void;
  'group-call:signal': (payload: { callId: string; to: string; envelope: string }) => void;
  'group-call:keys': (payload: { callId: string; epoch: number; envelopes: GroupCallKeyEnvelope[] }) => void;
  'group-call:topology-ready': (payload: { callId: string; topology: GroupCallReadyTopology }) => void;
  'group-call:ice-servers': (payload: { callId: string }) => void;
  'group-call:invite': (payload: { callId: string; inviteeId: string; envelope: string; device: string; clientTempId?: string }) => void;
  'group-call:candidates': (payload: { callId: string }) => void;
}

export interface GroupCallServerToClientEvents {
  'group-call:incoming': (payload: GroupCallIncomingPayload) => void;
  'group-call:state': (payload: GroupCallStatePayload | null) => void;
  'group-call:ended': (payload: { callId: string; reason: GroupCallEndReason; endedAt: string }) => void;
  'group-call:left': (payload: { callId: string; reason: GroupCallLeftReason }) => void;
  'group-call:transferred': (payload: { callId: string }) => void;
  'group-call:ring-ended': (payload: { callId: string }) => void;
  'group-call:signal': (payload: { callId: string; from: string; envelope: string }) => void;
  'group-call:keys': (payload: GroupCallKeyPayload) => void;
  'group-call:ice-servers-result': (payload: GroupCallIceServersPayload) => void;
  'group-call:candidates-result': (payload: { callId: string; userIds: string[] }) => void;
  'group-call:invite-update': (payload: { callId: string; inviteeId: string; outcome: GroupCallInviteOutcome }) => void;
  'group-call:upgraded': (payload: { fromCallId: string; callId: string }) => void;
  'group-call:availability': (payload: { available: boolean }) => void;
  'group-call:room-status': (payload: GroupCallRoomStatusPayload) => void;
  'group-call:room-calls-result': (payload: { calls: GroupCallRoomCallEntry[] }) => void;
}
