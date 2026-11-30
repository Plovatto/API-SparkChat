import type { CallKind, CallMediaState } from '../calls/index.js';
import type { GroupCallEndReason, GroupCallOrigin, GroupDegrade, GroupTopology, ParticipantLeaveReason } from './group-call.types.js';

export interface GroupCallParticipantView {
  userId: string;
  joinedAt: string;
  live: boolean;
  media?: CallMediaState;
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

export type GroupCallLeftReason = Exclude<ParticipantLeaveReason, 'call-ended'>;

export interface GroupCallClientToServerEvents {
  'group-call:start': (payload: { callId: string; roomId: string; kind: CallKind; device: string }) => void;
  'group-call:join': (payload: { callId: string; device: string }) => void;
  'group-call:decline': (payload: { callId: string }) => void;
  'group-call:leave': (payload: { callId: string }) => void;
  'group-call:heartbeat': (payload: { callId: string; device: string; relayed?: boolean; media?: CallMediaState }) => void;
  'group-call:sync': (payload?: { device?: string }) => void;
}

export interface GroupCallServerToClientEvents {
  'group-call:incoming': (payload: GroupCallIncomingPayload) => void;
  'group-call:state': (payload: GroupCallStatePayload | null) => void;
  'group-call:ended': (payload: { callId: string; reason: GroupCallEndReason; endedAt: string }) => void;
  'group-call:left': (payload: { callId: string; reason: GroupCallLeftReason }) => void;
  'group-call:transferred': (payload: { callId: string }) => void;
  'group-call:ring-ended': (payload: { callId: string }) => void;
}
