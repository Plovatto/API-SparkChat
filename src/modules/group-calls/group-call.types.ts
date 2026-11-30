export type SfuTrackKind = 'audio' | 'camera' | 'screen';

export type SimulcastLayer = 'high' | 'low';

export type GroupDegrade = 'none' | 'video-low' | 'audio-only';

export const CAMERA_RIDS: Record<SimulcastLayer, string> = { high: 'h', low: 'l' };

export type SessionDescription = { type: 'offer' | 'answer'; sdp: string };
