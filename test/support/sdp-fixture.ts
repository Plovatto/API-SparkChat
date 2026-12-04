import { isAudioKind, type SessionDescription, type SfuTrackKind } from '@/modules/group-calls/group-call.types.js';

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
  const media = options.media ?? (isAudioKind(options.kind) ? 'audio' : 'video');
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

const CHROME_VIDEO_CODECS: [number, string, string | null][] = [
  [96, 'VP8/90000', null],
  [97, 'rtx/90000', 'apt=96'],
  [98, 'VP9/90000', 'profile-id=0'],
  [99, 'rtx/90000', 'apt=98'],
  [100, 'VP9/90000', 'profile-id=2'],
  [101, 'rtx/90000', 'apt=100'],
  [102, 'H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f'],
  [103, 'rtx/90000', 'apt=102'],
  [104, 'H264/90000', 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f'],
  [105, 'rtx/90000', 'apt=104'],
  [106, 'H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'],
  [107, 'rtx/90000', 'apt=106'],
  [108, 'H264/90000', 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f'],
  [109, 'rtx/90000', 'apt=108'],
  [127, 'H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f'],
  [125, 'rtx/90000', 'apt=127'],
  [39, 'H264/90000', 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=4d001f'],
  [40, 'rtx/90000', 'apt=39'],
  [45, 'AV1/90000', 'level-idx=5;profile=0;tier=0'],
  [46, 'rtx/90000', 'apt=45'],
  [112, 'H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f'],
  [113, 'rtx/90000', 'apt=112'],
  [116, 'red/90000', null],
  [117, 'rtx/90000', 'apt=116'],
  [118, 'ulpfec/90000', null],
];
const CHROME_AUDIO_CODECS: [number, string, string | null][] = [
  [111, 'opus/48000/2', 'minptime=10;useinbandfec=1'],
  [63, 'red/48000/2', '111/111'],
  [9, 'G722/8000', null],
  [0, 'PCMU/8000', null],
  [8, 'PCMA/8000', null],
  [13, 'CN/8000', null],
  [110, 'telephone-event/48000', null],
  [126, 'telephone-event/8000', null],
];
const CHROME_VIDEO_EXTMAPS = [
  'urn:ietf:params:rtp-hdrext:toffset',
  ABS_SEND_TIME,
  'urn:3gpp:video-orientation',
  'http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
  'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay',
  'http://www.webrtc.org/experiments/rtp-hdrext/video-content-type',
  'http://www.webrtc.org/experiments/rtp-hdrext/video-timing',
  'http://www.webrtc.org/experiments/rtp-hdrext/color-space',
  'urn:ietf:params:rtp-hdrext:sdes:mid',
  'urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id',
  'urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id',
];
const CHROME_AUDIO_EXTMAPS = [ABS_SEND_TIME, 'http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01', 'urn:ietf:params:rtp-hdrext:sdes:mid'];

const SAFARI_VIDEO_CODECS: [number, string, string | null][] = [
  [96, 'VP8/90000', null],
  [97, 'rtx/90000', 'apt=96'],
  [98, 'H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f'],
  [99, 'rtx/90000', 'apt=98'],
  [100, 'H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'],
  [101, 'rtx/90000', 'apt=100'],
  [102, 'H265/90000', null],
  [103, 'rtx/90000', 'apt=102'],
  [104, 'VP9/90000', 'profile-id=0'],
  [105, 'rtx/90000', 'apt=104'],
  [106, 'AV1/90000', 'level-idx=5;profile=0;tier=0'],
  [107, 'rtx/90000', 'apt=106'],
  [108, 'red/90000', null],
  [109, 'rtx/90000', 'apt=108'],
  [110, 'ulpfec/90000', null],
];
const SAFARI_AUDIO_CODECS: [number, string, string | null][] = [
  [111, 'opus/48000/2', 'minptime=10;useinbandfec=1'],
  [63, 'red/48000/2', '111/111'],
  [9, 'G722/8000', null],
  [0, 'PCMU/8000', null],
  [8, 'PCMA/8000', null],
  [13, 'CN/8000', null],
  [126, 'telephone-event/8000', null],
];

function isRepairCodec(codec: string): boolean {
  return codec.startsWith('rtx') || codec.startsWith('red') || codec.startsWith('ulpfec');
}

interface LibwebrtcCodecs {
  audio: [number, string, string | null][];
  video: [number, string, string | null][];
}

const CHROME_CODECS: LibwebrtcCodecs = { audio: CHROME_AUDIO_CODECS, video: CHROME_VIDEO_CODECS };
const SAFARI_CODECS: LibwebrtcCodecs = { audio: SAFARI_AUDIO_CODECS, video: SAFARI_VIDEO_CODECS };

function chromeSection(mid: number, media: 'audio' | 'video', direction: string, simulcast: boolean, browserCodecs: LibwebrtcCodecs = CHROME_CODECS): string[] {
  const codecs = browserCodecs[media];
  const feedback = media === 'audio' ? ['transport-cc'] : ['goog-remb', 'transport-cc', 'ccm fir', 'nack', 'nack pli'];
  const sending = direction !== 'recvonly';
  return [
    `m=${media} 9 UDP/TLS/RTP/SAVPF ${codecs.map(([payloadType]) => payloadType).join(' ')}`,
    'c=IN IP4 0.0.0.0',
    'a=rtcp:9 IN IP4 0.0.0.0',
    'a=ice-ufrag:Zx9q',
    'a=ice-pwd:Qm1u9VZ7XbEoE4BUdG1aDxPu',
    'a=ice-options:trickle',
    'a=fingerprint:sha-256 6B:8B:F0:65:5F:78:E2:51:3B:AC:6F:F3:3F:46:1B:35:DC:B8:5F:64:1A:24:C2:43:F0:A1:58:D0:A1:2C:19:08',
    'a=setup:actpass',
    `a=mid:${mid}`,
    ...(media === 'audio' ? CHROME_AUDIO_EXTMAPS : CHROME_VIDEO_EXTMAPS).map((uri, index) => `a=extmap:${index + 1} ${uri}`),
    `a=${direction}`,
    ...(sending ? [`a=msid:7d3c0c4e-4bb4-4a6a-9b39-5f1f4f0d6a${mid} 1f0e6c1e-9b55-4f0f-8e0a-3a2d4c5b6e${mid}`] : []),
    'a=rtcp-mux',
    ...(media === 'video' ? ['a=rtcp-rsize'] : []),
    ...codecs.flatMap(([payloadType, codec, fmtp]) => [
      `a=rtpmap:${payloadType} ${codec}`,
      ...(isRepairCodec(codec) ? [] : feedback.map((value) => `a=rtcp-fb:${payloadType} ${value}`)),
      ...(fmtp ? [`a=fmtp:${payloadType} ${fmtp}`] : []),
    ]),
    ...(simulcast ? ['a=rid:h send', 'a=rid:l send', 'a=simulcast:send h;l'] : []),
    ...(sending && !simulcast ? [`a=ssrc-group:FID 3735928559 ${3735928560 + mid}`, `a=ssrc:3735928559 cname:Sp4rkCh4tCn4me12`, `a=ssrc:${3735928560 + mid} cname:Sp4rkCh4tCn4me12`] : []),
  ];
}

function libwebrtcEightPersonOffer(browserCodecs: LibwebrtcCodecs): SessionDescription {
  const sections = [
    chromeSection(0, 'audio', 'sendonly', false, browserCodecs),
    chromeSection(1, 'video', 'sendonly', true, browserCodecs),
    chromeSection(2, 'video', 'sendonly', false, browserCodecs),
    ...Array.from({ length: 7 }, (_, index) => chromeSection(3 + index, 'audio', 'recvonly', false, browserCodecs)),
    ...Array.from({ length: 8 }, (_, index) => chromeSection(10 + index, 'video', 'recvonly', false, browserCodecs)),
  ];
  const header = [...HEADER.slice(0, 4), `a=group:BUNDLE ${Array.from({ length: 18 }, (_, index) => index).join(' ')}`, 'a=extmap-allow-mixed', 'a=msid-semantic: WMS 7d3c0c4e'];
  return { type: 'offer', sdp: `${[...header, ...sections.flat()].join('\r\n')}\r\n` };
}

export function chromeEightPersonOffer(): SessionDescription {
  return libwebrtcEightPersonOffer(CHROME_CODECS);
}

export function safariEightPersonOffer(): SessionDescription {
  return libwebrtcEightPersonOffer(SAFARI_CODECS);
}

const FIREFOX_VIDEO_CODECS: [number, string, string | null][] = [
  [120, 'VP8/90000', 'max-fs=12288;max-fr=60'],
  [124, 'rtx/90000', 'apt=120'],
  [121, 'VP9/90000', 'max-fs=12288;max-fr=60'],
  [125, 'rtx/90000', 'apt=121'],
  [126, 'H264/90000', 'profile-level-id=42e01f;level-asymmetry-allowed=1;packetization-mode=1'],
  [127, 'rtx/90000', 'apt=126'],
  [97, 'H264/90000', 'profile-level-id=42e01f;level-asymmetry-allowed=1'],
  [98, 'rtx/90000', 'apt=97'],
  [99, 'AV1/90000', null],
  [100, 'rtx/90000', 'apt=99'],
  [123, 'ulpfec/90000', null],
  [122, 'red/90000', null],
  [119, 'rtx/90000', 'apt=122'],
];
const FIREFOX_AUDIO_CODECS: [number, string, string | null][] = [
  [109, 'opus/48000/2', 'maxplaybackrate=48000;stereo=1;useinbandfec=1'],
  [9, 'G722/8000/1', null],
  [0, 'PCMU/8000', null],
  [8, 'PCMA/8000', null],
  [101, 'telephone-event/8000/1', '0-15'],
];
const FIREFOX_VIDEO_EXTMAPS = [
  'urn:ietf:params:rtp-hdrext:sdes:mid',
  ABS_SEND_TIME,
  'urn:ietf:params:rtp-hdrext:toffset',
  '/recvonly http://www.webrtc.org/experiments/rtp-hdrext/playout-delay',
  'http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
  'urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id',
  'urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id',
];
const FIREFOX_AUDIO_EXTMAPS = ['/recvonly urn:ietf:params:rtp-hdrext:csrc-audio-level', 'urn:ietf:params:rtp-hdrext:sdes:mid'];

function firefoxSection(mid: number, media: 'audio' | 'video', direction: string, simulcast: boolean): string[] {
  const codecs = media === 'audio' ? FIREFOX_AUDIO_CODECS : FIREFOX_VIDEO_CODECS;
  const feedback = media === 'audio' ? [] : ['nack', 'nack pli', 'ccm fir', 'goog-remb', 'transport-cc'];
  const sending = direction !== 'recvonly';
  return [
    `m=${media} 9 UDP/TLS/RTP/SAVPF ${codecs.map(([payloadType]) => payloadType).join(' ')}`,
    'c=IN IP4 0.0.0.0',
    `a=${direction}`,
    ...(media === 'audio' ? FIREFOX_AUDIO_EXTMAPS : FIREFOX_VIDEO_EXTMAPS).map((uri, index) => `a=extmap:${index + 1}${uri.startsWith('/') ? uri : ` ${uri}`}`),
    ...codecs.flatMap(([payloadType, , fmtp]) => (fmtp ? [`a=fmtp:${payloadType} ${fmtp}`] : [])),
    'a=ice-pwd:7b3c41f5c1e9d0a2b6e8f4d3c2b1a0f9',
    'a=ice-ufrag:5e2a9c7d',
    `a=mid:${mid}`,
    ...(sending ? [`a=msid:{6f1d2c3b-4a5e-4f60-8b7c-9d0e1f2a3b4c} {0a1b2c3d-4e5f-4061-8273-9485a6b7c8d${mid % 10}}`] : []),
    ...codecs.flatMap(([payloadType, codec]) => (isRepairCodec(codec) ? [] : feedback.map((value) => `a=rtcp-fb:${payloadType} ${value}`))),
    'a=rtcp-mux',
    ...(media === 'video' ? ['a=rtcp-rsize'] : []),
    ...codecs.map(([payloadType, codec]) => `a=rtpmap:${payloadType} ${codec}`),
    ...(simulcast ? ['a=rid:h send', 'a=rid:l send', 'a=simulcast:send h;l'] : []),
    'a=setup:actpass',
    ...(sending && !simulcast ? [`a=ssrc:${2864434397 + mid} cname:{9c8b7a6f-5e4d-4c3b-2a19-08f7e6d5c4b3}`] : []),
  ];
}

export function firefoxEightPersonOffer(): SessionDescription {
  const sections = [
    firefoxSection(0, 'audio', 'sendonly', false),
    firefoxSection(1, 'video', 'sendonly', true),
    firefoxSection(2, 'video', 'sendonly', false),
    ...Array.from({ length: 7 }, (_, index) => firefoxSection(3 + index, 'audio', 'recvonly', false)),
    ...Array.from({ length: 8 }, (_, index) => firefoxSection(10 + index, 'video', 'recvonly', false)),
  ];
  const header = [
    'v=0',
    'o=mozilla...THIS_IS_SDPARTA-133.0 6473447376346451247 0 IN IP4 0.0.0.0',
    's=-',
    't=0 0',
    'a=sendrecv',
    'a=fingerprint:sha-256 2E:4B:1F:0C:9A:77:D3:5E:B8:61:C4:02:FE:39:A7:15:6D:E0:83:2B:C9:44:71:AF:58:D6:0E:93:B2:1C:7F:E5',
    `a=group:BUNDLE ${Array.from({ length: 18 }, (_, index) => index).join(' ')}`,
    'a=ice-options:trickle',
    'a=msid-semantic:WMS *',
  ];
  return { type: 'offer', sdp: `${[...header, ...sections.flat()].join('\r\n')}\r\n` };
}

export function publishOf(kinds: SfuTrackKind[], firstMid = 0): { sessionDescription: SessionDescription; tracks: { mid: string; kind: SfuTrackKind }[] } {
  const tracks = kinds.map((kind, index) => ({ mid: String(firstMid + index), kind }));
  return { sessionDescription: offerOf(tracks), tracks };
}
