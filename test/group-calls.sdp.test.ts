import { describe, expect, it } from 'vitest';
import { MAX_SDP_LENGTH, type SfuTrackKind } from '@/modules/group-calls/group-call.types.js';
import { assertAnswer, assertOffer, assertPublishOffer, assertSessionDescription } from '@/modules/group-calls/sfu-sdp.js';
import { chromeEightPersonOffer, firefoxEightPersonOffer, offerOf, safariEightPersonOffer, SSRC_AUDIO_LEVEL, type SectionOptions } from './support/sdp-fixture.js';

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

  it.each([
    ['a non-ASCII letter', 'v=0\r\ns=café\r\n'],
    ['a tab', 'v=0\r\ns=-\r\na=mid:0\t\r\n'],
    ['a vertical tab', 'v=0\r\na=mid:\u000b0\r\n'],
    ['a DEL character', 'v=0\r\na=mid:0\u007f\r\n'],
    ['an emoji', 'v=0\r\ns=😀\r\n'],
    ['a trailing space', 'v=0\r\na=mid:0 \r\n'],
    ['a leading space', 'v=0\r\n a=mid:0\r\n'],
    ['a trailing space on the last line', 'v=0\r\na=mid:0 '],
    ['a trailing space before a bare line feed', 'v=0 \na=mid:0\n'],
    ['a leading space after a bare line feed', 'v=0\n a=mid:0\n'],
  ])('rejects %s', (_label, sdp) => {
    expect(() => assertSessionDescription({ type: 'offer', sdp }, 'offer')).toThrow(expect.objectContaining(INVALID));
    expect(() => assertAnswer({ type: 'answer', sdp })).toThrow(expect.objectContaining(INVALID));
  });

  it('keeps spaces inside a line and bare line feeds', () => {
    expect(() => assertSessionDescription({ type: 'offer', sdp: 'v=0\na=msid-semantic: WMS stream\na=group:BUNDLE 0 1\n' }, 'offer')).not.toThrow();
  });

  it('accepts an sdp of exactly the maximum length', () => {
    expect(() => assertSessionDescription({ type: 'offer', sdp: 'v=0' + 'a'.repeat(MAX_SDP_LENGTH - 3) }, 'offer')).not.toThrow();
  });
});

describe('sfu publish offers', () => {
  it('accepts opus audio, simulcast vp8 camera and single layer vp8 screen', () => {
    expect(() => assertPublishOffer(offerOf([audio, camera, screen]), [audio, camera, screen])).not.toThrow();
  });

  it('accepts screen audio only as an opus audio section without layers', () => {
    const screenAudio = { mid: '3', kind: 'screenAudio' as const };
    expect(() => assertPublishOffer(offerOf([screen, screenAudio]), [screen, screenAudio])).not.toThrow();
    rejects([{ ...screenAudio, media: 'video' }], [screenAudio]);
    rejects([{ ...screenAudio, codecs: ['PCMU/8000'] }], [screenAudio]);
    rejects([{ ...screenAudio, rids: ['h', 'l'] }], [screenAudio]);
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

  it('applies the offer rules to sections the request does not declare', () => {
    rejects([audio, { mid: '5', kind: 'camera', codecs: ['H264/90000', 'VP8/90000'], rids: null }], [audio]);
    rejects([audio, { mid: '5', kind: 'audio', media: 'application' }], [audio]);
    rejects([audio, { mid: '5', kind: 'camera', rids: ['h', 'm'] }], [audio]);
  });

  it('accepts the realistic offer of an 8-person call from a browser', () => {
    const offer = chromeEightPersonOffer();
    expect(offer.sdp.length).toBeGreaterThan(32 * 1024);
    expect(offer.sdp.length).toBeLessThanOrEqual(MAX_SDP_LENGTH);
    expect(() => assertPublishOffer(offer, [audio, camera, screen])).not.toThrow();
  });

  it.each([
    ['Safari', safariEightPersonOffer],
    ['Firefox', firefoxEightPersonOffer],
  ])('accepts the realistic offer of an 8-person call from %s', (_browser, offerFor) => {
    const offer = offerFor();
    expect(offer.sdp.length).toBeLessThanOrEqual(MAX_SDP_LENGTH);
    expect(() => assertPublishOffer(offer, [audio, camera, screen])).not.toThrow();
  });
});

describe('sfu offers sent outside a publish', () => {
  const pass = (sections: SectionOptions[], extra: string[] = []) => expect(() => assertOffer(offerOf(sections, extra))).not.toThrow();
  const fail = (sections: SectionOptions[], extra: string[] = []) => expect(() => assertOffer(offerOf(sections, extra))).toThrow(expect.objectContaining(INVALID));

  it('accepts sending VP8 and opus sections and receive-only sections with any codec', () => {
    pass([audio, camera, screen, { mid: '3', kind: 'camera', direction: 'recvonly', rids: null, codecs: ['H264/90000'] }, { mid: '4', kind: 'audio', direction: 'inactive', codecs: ['PCMU/8000'] }]);
    pass([{ ...audio, codecs: ['opus/48000'] }]);
  });

  it('refuses ssrc-audio-level anywhere, even in a receive-only section', () => {
    fail([{ mid: '3', kind: 'audio', direction: 'recvonly', extmaps: [SSRC_AUDIO_LEVEL] }]);
    fail([audio], [`a=extmap:4 ${SSRC_AUDIO_LEVEL}`]);
  });

  it('refuses a sending section whose first codec is not exactly VP8 or opus', () => {
    fail([{ mid: '0', kind: 'camera', codecs: ['H264/90000', 'VP8/90000'], rids: null }]);
    fail([{ mid: '0', kind: 'camera', codecs: ['VP8/900000'], rids: null }]);
    fail([{ mid: '0', kind: 'camera', codecs: ['VP8X/90000'], rids: null }]);
    fail([{ mid: '0', kind: 'audio', codecs: ['opus/48000/3'] }]);
    fail([{ mid: '0', kind: 'audio', codecs: ['opus/480000/2'] }]);
    fail([{ mid: '0', kind: 'audio', direction: 'sendrecv', codecs: ['PCMU/8000'] }]);
  });

  it('treats a section without a direction as sending and refuses several directions', () => {
    fail([{ mid: '0', kind: 'camera', direction: 'mid-less', codecs: ['H264/90000'], rids: null }]);
    pass([{ mid: '0', kind: 'camera', direction: 'mid-less', rids: null }]);
    fail([{ mid: '0', kind: 'audio', direction: 'recvonly\r\na=sendonly', codecs: ['PCMU/8000'] }]);
  });

  it('refuses simulcast outside video and rids other than h and l', () => {
    fail([{ mid: '0', kind: 'audio', rids: ['h', 'l'] }]);
    fail([{ mid: '0', kind: 'camera', rids: ['h', 'x'] }]);
    fail([{ mid: '0', kind: 'camera', rids: ['h', 'h'] }]);
    fail([{ mid: '0', kind: 'camera', rids: ['h', 'l'], simulcast: 'send h;l recv l' }]);
    pass([{ mid: '0', kind: 'screen', rids: ['h'] }]);
  });

  it('refuses media other than audio and video', () => {
    fail([audio, { mid: '9', kind: 'audio', media: 'application', direction: 'recvonly' }]);
  });

  it('refuses repeated payload types and bare carriage returns', () => {
    const repeated = offerOf([{ ...audio, codecs: ['opus/48000/2', 'opus/48000/2'] }]).sdp.replace('a=rtpmap:97 opus/48000/2', 'a=rtpmap:96 PCMU/8000');
    expect(() => assertOffer({ type: 'offer', sdp: repeated })).toThrow(expect.objectContaining(INVALID));
    expect(() => assertOffer({ type: 'offer', sdp: offerOf([audio]).sdp.replace('a=mid:0\r\n', 'a=mid:0\ra=extmap:9 x\r\n') })).toThrow(expect.objectContaining(INVALID));
    expect(() => assertSessionDescription({ type: 'answer', sdp: 'v=0\rs=-' }, 'answer')).toThrow(expect.objectContaining(INVALID));
  });

  it('checks answers for type, size and ssrc-audio-level', () => {
    expect(() => assertAnswer({ type: 'answer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' })).not.toThrow();
    expect(() => assertAnswer({ type: 'answer', sdp: `v=0\r\na=extmap:1 ${SSRC_AUDIO_LEVEL}\r\n` })).toThrow(expect.objectContaining(INVALID));
    expect(() => assertAnswer({ type: 'offer', sdp: 'v=0\r\n' })).toThrow(expect.objectContaining(INVALID));
  });
});
