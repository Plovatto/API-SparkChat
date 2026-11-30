import type { SessionDescription, SfuTrackKind } from '@/modules/group-calls/group-call.types.js';

export const SSRC_AUDIO_LEVEL = 'urn:ietf:params:rtp-hdrext:ssrc-audio-level';
export const ABS_SEND_TIME = 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time';

export interface SectionOptions {
  mid: string;
  kind: SfuTrackKind;
  direction?: string;
  codecs?: string[];
  rids?: string[] | null;
  simulcast?: string | null;
  extmaps?: string[];
  media?: 'audio' | 'video' | 'application';
}

const HEADER = ['v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=msid-semantic: WMS'];
const DEFAULT_CODECS: Record<'audio' | 'video', string[]> = { audio: ['opus/48000/2'], video: ['VP8/90000', 'rtx/90000'] };
const FIRST_PAYLOAD_TYPE = 96;

function sectionLines(options: SectionOptions): string[] {
  const media = options.media ?? (options.kind === 'audio' ? 'audio' : 'video');
  const codecs = options.codecs ?? DEFAULT_CODECS[media === 'audio' ? 'audio' : 'video'];
  const payloadTypes = codecs.map((_codec, index) => FIRST_PAYLOAD_TYPE + index);
  const rids = options.rids === undefined ? (options.kind === 'camera' ? ['h', 'l'] : null) : options.rids;
  const simulcast = options.simulcast === undefined ? (rids ? `send ${rids.join(';')}` : null) : options.simulcast;
  return [
    `m=${media} 9 UDP/TLS/RTP/SAVPF ${payloadTypes.join(' ')}`,
    'c=IN IP4 0.0.0.0',
    `a=mid:${options.mid}`,
    `a=${options.direction ?? 'sendonly'}`,
    ...codecs.map((codec, index) => `a=rtpmap:${payloadTypes[index]} ${codec}`),
    ...(options.extmaps ?? [ABS_SEND_TIME]).map((uri, index) => `a=extmap:${index + 1} ${uri}`),
    ...(rids ?? []).map((rid) => `a=rid:${rid} send`),
    ...(simulcast === null ? [] : [`a=simulcast:${simulcast}`]),
  ];
}

export function offerOf(sections: SectionOptions[], extra: string[] = []): SessionDescription {
  return { type: 'offer', sdp: `${[...HEADER, ...extra, ...sections.flatMap(sectionLines)].join('\r\n')}\r\n` };
}

export function publishOf(kinds: SfuTrackKind[]): { sessionDescription: SessionDescription; tracks: { mid: string; kind: SfuTrackKind }[] } {
  const tracks = kinds.map((kind, index) => ({ mid: String(index), kind }));
  return { sessionDescription: offerOf(tracks), tracks };
}
