import { AppError } from '../../lib/app-error.js';
import { CAMERA_RIDS, MAX_SDP_LENGTH, type SessionDescription, type SfuTrackKind } from './group-call.types.js';

type SdpMedia = 'audio' | 'video';

interface MediaSection {
  media: string;
  formats: string[];
  mids: string[];
  directions: string[];
  codecs: Map<string, string>;
  simulcast: string[];
  rids: string[];
}

const SSRC_AUDIO_LEVEL = 'urn:ietf:params:rtp-hdrext:ssrc-audio-level';
const DIRECTIONS = new Set(['sendonly', 'sendrecv', 'recvonly', 'inactive']);
const SENDING_DIRECTIONS = new Set(['sendonly', 'sendrecv']);
const MEDIA_BY_KIND: Record<SfuTrackKind, SdpMedia> = { audio: 'audio', camera: 'video', screen: 'video' };
const PREFERRED_CODEC: Record<SdpMedia, string> = { audio: 'opus/48000', video: 'vp8/90000' };
const CAMERA_RID_SET = new Set(Object.values(CAMERA_RIDS));

function invalidSdp(): never {
  throw AppError.of('groupCall.invalidSdp');
}

export function assertSessionDescription(value: SessionDescription, type: 'offer' | 'answer'): void {
  if (value.type !== type || typeof value.sdp !== 'string' || value.sdp.length > MAX_SDP_LENGTH || !value.sdp.startsWith('v=0') || value.sdp.includes('\u0000')) {
    invalidSdp();
  }
}

function parseSections(lines: string[]): MediaSection[] {
  const sections: MediaSection[] = [];
  for (const line of lines) {
    if (line.startsWith('m=')) {
      const [media = '', , , ...formats] = line.slice(2).split(' ');
      sections.push({ media, formats, mids: [], directions: [], codecs: new Map(), simulcast: [], rids: [] });
      continue;
    }
    const section = sections.at(-1);
    if (section && line.startsWith('a=')) {
      readAttribute(section, line.slice(2));
    }
  }
  return sections;
}

function readAttribute(section: MediaSection, attribute: string): void {
  const separator = attribute.indexOf(':');
  const name = separator === -1 ? attribute : attribute.slice(0, separator);
  const value = separator === -1 ? '' : attribute.slice(separator + 1);
  if (separator === -1 && DIRECTIONS.has(name)) {
    section.directions.push(name);
  } else if (name === 'mid') {
    section.mids.push(value);
  } else if (name === 'rtpmap') {
    const [payloadType = '', codec = ''] = value.split(' ');
    section.codecs.set(payloadType, codec.toLowerCase());
  } else if (name === 'simulcast') {
    section.simulcast.push(value);
  } else if (name === 'rid') {
    section.rids.push(value);
  }
}

function sameSet(values: (string | undefined)[], expected: Set<string>): boolean {
  return values.length === expected.size && new Set(values).size === values.length && values.every((value) => value !== undefined && expected.has(value));
}

function assertCameraSimulcast(section: MediaSection): void {
  const [simulcast, ...others] = section.simulcast;
  const match = simulcast === undefined || others.length > 0 ? null : /^send (\S+)$/.exec(simulcast);
  if (!match?.[1]) {
    invalidSdp();
  }
  const layers = match[1].split(/[;,]/).map((rid) => rid.replace(/^~/, ''));
  const declared = section.rids.map((rid) => /^(\S+) send(?: |$)/.exec(rid)?.[1]);
  if (!sameSet(layers, CAMERA_RID_SET) || !sameSet(declared, CAMERA_RID_SET)) {
    invalidSdp();
  }
}

function assertTrackSection(section: MediaSection, kind: SfuTrackKind): void {
  const media = MEDIA_BY_KIND[kind];
  const [direction, ...otherDirections] = section.directions;
  if (section.media !== media || direction === undefined || otherDirections.length > 0 || !SENDING_DIRECTIONS.has(direction)) {
    invalidSdp();
  }
  if (!section.codecs.get(section.formats[0] ?? '')?.startsWith(PREFERRED_CODEC[media])) {
    invalidSdp();
  }
  if (kind === 'camera') {
    assertCameraSimulcast(section);
  } else if (section.simulcast.length > 0 || section.rids.length > 0) {
    invalidSdp();
  }
}

export function assertPublishOffer(offer: SessionDescription, tracks: { mid: string; kind: SfuTrackKind }[]): void {
  assertSessionDescription(offer, 'offer');
  const lines = offer.sdp.split(/\r?\n/);
  if (lines.some((line) => line.toLowerCase().startsWith('a=extmap') && line.toLowerCase().includes(SSRC_AUDIO_LEVEL))) {
    invalidSdp();
  }
  const sections = parseSections(lines);
  const declared = new Set<string>();
  for (const track of tracks) {
    if (declared.has(track.mid)) {
      invalidSdp();
    }
    declared.add(track.mid);
    const [section, ...duplicates] = sections.filter((candidate) => candidate.mids.includes(track.mid));
    if (!section || duplicates.length > 0 || section.mids.length !== 1) {
      invalidSdp();
    }
    assertTrackSection(section, track.kind);
  }
}
