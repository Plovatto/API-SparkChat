import { AppError } from '../../lib/app-error.js';
import { CAMERA_RIDS, MAX_SDP_LENGTH, type SessionDescription, type SfuTrackKind } from './group-call.types.js';

type SdpMedia = 'audio' | 'video';

interface MediaSection {
  media: string;
  formats: string[];
  mids: string[];
  directions: string[];
  codecs: Map<string, string>;
  repeatedPayloadType: boolean;
  simulcast: string[];
  rids: string[];
}

const SSRC_AUDIO_LEVEL = 'urn:ietf:params:rtp-hdrext:ssrc-audio-level';
const DIRECTIONS = new Set(['sendonly', 'sendrecv', 'recvonly', 'inactive']);
const SENDING_DIRECTIONS = new Set(['sendonly', 'sendrecv']);
const DEFAULT_DIRECTION = 'sendrecv';
const MEDIA_BY_KIND: Record<SfuTrackKind, SdpMedia> = { audio: 'audio', camera: 'video', screen: 'video', screenAudio: 'audio' };
const PREFERRED_CODECS: Record<SdpMedia, Set<string>> = { audio: new Set(['opus/48000', 'opus/48000/2']), video: new Set(['vp8/90000']) };
const CAMERA_RID_SET = new Set(Object.values(CAMERA_RIDS));

function invalidSdp(): never {
  throw AppError.of('groupCall.invalidSdp');
}

function isSdpMedia(media: string): media is SdpMedia {
  return media === 'audio' || media === 'video';
}

export function assertSessionDescription(value: SessionDescription, type: 'offer' | 'answer'): void {
  if (
    value.type !== type ||
    typeof value.sdp !== 'string' ||
    value.sdp.length > MAX_SDP_LENGTH ||
    !value.sdp.startsWith('v=0') ||
    /[^\x20-\x7e\r\n]/.test(value.sdp) ||
    /\r(?!\n)/.test(value.sdp) ||
    /(?:^|\n) | (?:\r?\n|$)/.test(value.sdp)
  ) {
    invalidSdp();
  }
}

function sdpLines(value: SessionDescription, type: 'offer' | 'answer'): string[] {
  assertSessionDescription(value, type);
  const lines = value.sdp.split(/\r?\n/);
  if (lines.some((line) => line.toLowerCase().startsWith('a=extmap') && line.toLowerCase().includes(SSRC_AUDIO_LEVEL))) {
    invalidSdp();
  }
  return lines;
}

function parseSections(lines: string[]): MediaSection[] {
  const sections: MediaSection[] = [];
  for (const line of lines) {
    if (line.startsWith('m=')) {
      const [media = '', , , ...formats] = line.slice(2).split(' ');
      sections.push({ media, formats, mids: [], directions: [], codecs: new Map(), repeatedPayloadType: false, simulcast: [], rids: [] });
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
    section.repeatedPayloadType ||= section.codecs.has(payloadType);
    section.codecs.set(payloadType, codec.toLowerCase());
  } else if (name === 'simulcast') {
    section.simulcast.push(value);
  } else if (name === 'rid') {
    section.rids.push(value);
  }
}

function distinctLayers(values: (string | undefined)[]): boolean {
  return new Set(values).size === values.length && values.every((value) => value !== undefined && CAMERA_RID_SET.has(value));
}

function simulcastLayers(section: MediaSection): string[] {
  const [simulcast, ...others] = section.simulcast;
  if (simulcast === undefined) {
    return [];
  }
  const match = others.length > 0 ? null : /^send (\S+)$/.exec(simulcast);
  if (!match?.[1]) {
    invalidSdp();
  }
  return match[1].split(/[;,]/).map((rid) => rid.replace(/^~/, ''));
}

function declaredRids(section: MediaSection): (string | undefined)[] {
  return section.rids.map((rid) => /^(\S+) send(?: |$)/.exec(rid)?.[1]);
}

function assertSection(section: MediaSection): void {
  if (!isSdpMedia(section.media) || section.repeatedPayloadType || section.directions.length > 1) {
    invalidSdp();
  }
  const layers = simulcastLayers(section);
  const rids = declaredRids(section);
  if ((layers.length > 0 || rids.length > 0) && (section.media !== 'video' || !distinctLayers(layers) || !distinctLayers(rids))) {
    invalidSdp();
  }
  const direction = section.directions[0] ?? DEFAULT_DIRECTION;
  if (SENDING_DIRECTIONS.has(direction) && !PREFERRED_CODECS[section.media].has(section.codecs.get(section.formats[0] ?? '') ?? '')) {
    invalidSdp();
  }
}

function sameLayers(values: (string | undefined)[]): boolean {
  return values.length === CAMERA_RID_SET.size && distinctLayers(values);
}

function assertTrackSection(section: MediaSection, kind: SfuTrackKind): void {
  const [direction, ...otherDirections] = section.directions;
  if (section.media !== MEDIA_BY_KIND[kind] || direction === undefined || otherDirections.length > 0 || !SENDING_DIRECTIONS.has(direction)) {
    invalidSdp();
  }
  if (kind === 'camera' ? !sameLayers(simulcastLayers(section)) || !sameLayers(declaredRids(section)) : section.simulcast.length > 0 || section.rids.length > 0) {
    invalidSdp();
  }
}

function offerSections(offer: SessionDescription): MediaSection[] {
  const sections = parseSections(sdpLines(offer, 'offer'));
  sections.forEach(assertSection);
  return sections;
}

export function assertOffer(offer: SessionDescription): void {
  offerSections(offer);
}

export function assertAnswer(answer: SessionDescription): void {
  sdpLines(answer, 'answer');
}

export function assertPublishOffer(offer: SessionDescription, tracks: { mid: string; kind: SfuTrackKind }[]): void {
  const sections = offerSections(offer);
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
