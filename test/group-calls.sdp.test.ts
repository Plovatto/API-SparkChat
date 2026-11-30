import { describe, expect, it } from 'vitest';
import { MAX_SDP_LENGTH, type SfuTrackKind } from '@/modules/group-calls/group-call.types.js';
import { assertPublishOffer, assertSessionDescription } from '@/modules/group-calls/sfu-sdp.js';
import { offerOf, SSRC_AUDIO_LEVEL, type SectionOptions } from './support/sdp-fixture.js';

const INVALID = { code: 'groupCall.invalidSdp' };

const audio = { mid: '0', kind: 'audio' as const };
const camera = { mid: '1', kind: 'camera' as const };
const screen = { mid: '2', kind: 'screen' as const };

function rejects(sections: SectionOptions[], tracks: { mid: string; kind: SfuTrackKind }[], extra: string[] = []): void {
  expect(() => assertPublishOffer(offerOf(sections, extra), tracks)).toThrow(expect.objectContaining(INVALID));
}

describe('sfu session descriptions', () => {
  it('accepts an offer or answer of the expected type', () => {
    expect(() => assertSessionDescription({ type: 'offer', sdp: 'v=0\r\n' }, 'offer')).not.toThrow();
    expect(() => assertSessionDescription({ type: 'answer', sdp: 'v=0\r\n' }, 'answer')).not.toThrow();
  });

  it('rejects another type, an oversized sdp, a missing version line and a NUL byte', () => {
    expect(() => assertSessionDescription({ type: 'answer', sdp: 'v=0' }, 'offer')).toThrow(expect.objectContaining(INVALID));
    expect(() => assertSessionDescription({ type: 'offer', sdp: 'v=0' + 'a'.repeat(MAX_SDP_LENGTH) }, 'offer')).toThrow(expect.objectContaining(INVALID));
    expect(() => assertSessionDescription({ type: 'offer', sdp: 'o=- 1 2 IN IP4 0.0.0.0\r\nv=0' }, 'offer')).toThrow(expect.objectContaining(INVALID));
    expect(() => assertSessionDescription({ type: 'offer', sdp: 'v=0\r\na=mid:0\u0000' }, 'offer')).toThrow(expect.objectContaining(INVALID));
  });

  it('accepts an sdp of exactly the maximum length', () => {
    expect(() => assertSessionDescription({ type: 'offer', sdp: 'v=0' + 'a'.repeat(MAX_SDP_LENGTH - 3) }, 'offer')).not.toThrow();
  });
});

describe('sfu publish offers', () => {
  it('accepts opus audio, simulcast vp8 camera and single layer vp8 screen', () => {
    expect(() => assertPublishOffer(offerOf([audio, camera, screen]), [audio, camera, screen])).not.toThrow();
  });

  it('accepts sendrecv, sections the request does not declare and a paused rid', () => {
    const sections = [{ ...audio, direction: 'sendrecv' }, { ...camera, simulcast: 'send h;~l' }, { mid: '7', kind: 'camera' as const, direction: 'recvonly', rids: null }];
    expect(() => assertPublishOffer(offerOf(sections), [audio, camera])).not.toThrow();
  });

  it('rejects ssrc-audio-level, non-VP8 video, unknown rids and oversized sdp', () => {
    rejects([{ ...audio, extmaps: [SSRC_AUDIO_LEVEL] }], [audio]);
    rejects([{ ...camera, codecs: ['H264/90000'] }], [camera]);
    rejects([{ ...camera, rids: ['h', 'x'] }], [camera]);
    expect(() => assertPublishOffer({ type: 'offer', sdp: offerOf([audio]).sdp + 'a'.repeat(MAX_SDP_LENGTH) }, [audio])).toThrow(expect.objectContaining(INVALID));
  });

  it('rejects ssrc-audio-level anywhere in the offer, in any case', () => {
    rejects([audio, { mid: '5', kind: 'camera', direction: 'recvonly', rids: null, extmaps: [SSRC_AUDIO_LEVEL.toUpperCase()] }], [audio]);
    rejects([audio], [audio], [`a=extmap:9 ${SSRC_AUDIO_LEVEL}`]);
  });

  it('rejects a codec other than VP8 or opus as the preferred one', () => {
    rejects([{ ...camera, codecs: ['VP9/90000', 'VP8/90000'] }], [camera]);
    rejects([{ ...audio, codecs: ['PCMU/8000'] }], [audio]);
    rejects([{ ...audio, codecs: ['G722/8000', 'opus/48000/2'] }], [audio]);
  });

  it('rejects a missing, duplicated or repeated mid', () => {
    rejects([audio], [{ mid: '9', kind: 'audio' }]);
    rejects([audio, { ...audio, kind: 'audio' }], [audio]);
    rejects([audio, { ...camera, mid: '0' }], [audio]);
    rejects([audio, camera], [audio, { mid: '0', kind: 'camera' }]);
  });

  it('rejects a media line that does not match the kind', () => {
    rejects([{ ...audio, media: 'video', codecs: ['VP8/90000'] }], [audio]);
    rejects([{ ...camera, media: 'audio', codecs: ['opus/48000/2'] }], [camera]);
    rejects([{ ...screen, media: 'application' }], [screen]);
  });

  it('rejects directions that do not send', () => {
    rejects([{ ...audio, direction: 'recvonly' }], [audio]);
    rejects([{ ...audio, direction: 'inactive' }], [audio]);
    rejects([{ ...audio, direction: 'bogus' }], [audio]);
  });

  it('requires the camera to simulcast exactly the h and l layers', () => {
    rejects([{ ...camera, rids: null }], [camera]);
    rejects([{ ...camera, rids: ['h'] }], [camera]);
    rejects([{ ...camera, rids: ['h', 'l', 'l'] }], [camera]);
    rejects([{ ...camera, simulcast: 'send h;l recv x' }], [camera]);
    rejects([{ ...camera, simulcast: 'recv h;l' }], [camera]);
    rejects([{ ...camera, simulcast: 'send h,x;l' }], [camera]);
  });

  it('rejects simulcast on a screen share or on audio', () => {
    rejects([{ ...screen, rids: ['h', 'l'] }], [screen]);
    rejects([{ ...screen, rids: null, simulcast: 'send h' }], [screen]);
    rejects([{ ...audio, rids: ['h', 'l'] }], [audio]);
  });

  it('rejects an answer used as a publish offer', () => {
    expect(() => assertPublishOffer({ ...offerOf([audio]), type: 'answer' }, [audio])).toThrow(expect.objectContaining(INVALID));
  });
});
