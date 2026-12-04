import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '@/modules/calls/turn-credentials.js';
import { CAMERA_RIDS, type SessionDescription } from '@/modules/group-calls/group-call.types.js';
import { createCloudflareSfuProvider, MAINTENANCE_REQUEST_TIMEOUT_MS, SFU_MAX_TRACKS_PER_REQUEST, SfuHttpError } from '@/modules/group-calls/sfu-client.js';

const BASE = 'https://rtc.live.cloudflare.com/v1';
const APP = '0123456789abcdef0123456789abcdef';
const SECRET = 'super-secret-app-token';
const OFFER: SessionDescription = { type: 'offer', sdp: 'v=0 offer' };
const ANSWER: SessionDescription = { type: 'answer', sdp: 'v=0 answer' };
const OK_TRACKS = { tracks: [], requiresImmediateRenegotiation: false };

interface Call {
  url: string;
  method: string | undefined;
  auth: string | undefined;
  contentType: string | undefined;
  body: string | undefined;
  signal: AbortSignal | null | undefined;
}

function setup(fallback: unknown = OK_TRACKS) {
  const calls: Call[] = [];
  const queued: { body: unknown; status: number }[] = [];
  const running = new Map<string, number>();
  const peaks = new Map<string, number>();
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = init.headers as Record<string, string>;
    calls.push({
      url,
      method: init.method,
      auth: headers.Authorization,
      contentType: headers['Content-Type'],
      body: init.body as string | undefined,
      signal: init.signal,
    });
    const session = /\/sessions\/([^/]+)/.exec(url)?.[1] ?? '';
    const active = (running.get(session) ?? 0) + 1;
    running.set(session, active);
    peaks.set(session, Math.max(peaks.get(session) ?? 0, active));
    await new Promise((done) => setImmediate(done));
    running.set(session, active - 1);
    const next = queued.shift() ?? { body: fallback, status: 200 };
    return new Response(JSON.stringify(next.body), { status: next.status });
  };
  return {
    sfu: createCloudflareSfuProvider({ appId: APP, appSecret: SECRET, fetchImpl }),
    calls,
    respond: (body: unknown, status = 200) => queued.push({ body, status }),
    maxConcurrentFor: (session: string) => peaks.get(session) ?? 0,
    sent: (index = 0) => JSON.parse(calls[index]?.body ?? 'null') as Record<string, unknown>,
  };
}

const range = (length: number) => Array.from({ length }, (_, index) => String(index));

describe('cloudflare sfu provider', () => {
  it('creates a session with an empty body and the app secret as bearer', async () => {
    const { sfu, calls } = setup({ sessionId: 's1' });
    expect(await sfu.newSession()).toBe('s1');
    expect(calls[0]).toMatchObject({ url: `${BASE}/apps/${APP}/sessions/new`, method: 'POST', auth: `Bearer ${SECRET}` });
    expect(calls[0]?.body).toBeUndefined();
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('publishes with local location and only the typed fields', async () => {
    const { sfu, calls, sent, respond } = setup();
    respond({ sessionDescription: ANSWER, requiresImmediateRenegotiation: false, tracks: [{ mid: '0', trackName: 't1' }] });
    const offer = { ...OFFER, autoDiscover: true };
    const track = { mid: '0', trackName: 't1', location: 'remote', bidirectionalMediaStream: true };
    expect(await sfu.addLocalTracks('s1', offer, [track])).toEqual({
      sessionDescription: ANSWER,
      requiresImmediateRenegotiation: false,
      tracks: [{ mid: '0', trackName: 't1' }],
    });
    expect(calls[0]).toMatchObject({
      url: `${BASE}/apps/${APP}/sessions/s1/tracks/new`,
      method: 'POST',
      contentType: 'application/json',
    });
    expect(sent()).toEqual({ sessionDescription: OFFER, tracks: [{ location: 'local', mid: '0', trackName: 't1' }] });
  });

  it('pulls with remote location, publisher session, track name and preferred rid only', async () => {
    const { sfu, sent } = setup();
    const track = { sessionId: 's1', trackName: 't1', preferredRid: CAMERA_RIDS.low, correlationId: 'x', thirdparty: true };
    await sfu.addRemoteTracks('s2', [track]);
    expect(sent()).toEqual({ tracks: [{ location: 'remote', sessionId: 's1', trackName: 't1', simulcast: { preferredRid: 'l' } }] });
  });

  it('omits simulcast when no rid is given', async () => {
    const { sfu, sent } = setup();
    await sfu.addRemoteTracks('s2', [{ sessionId: 's1', trackName: 't1' }]);
    expect(sent()).toEqual({ tracks: [{ location: 'remote', sessionId: 's1', trackName: 't1' }] });
  });

  it('keeps a failed pull that has no mid next to the successful ones', async () => {
    const { sfu } = setup({
      requiresImmediateRenegotiation: true,
      tracks: [{ mid: '1', trackName: 'a' }, { trackName: 'b', errorCode: 'not_found' }],
    });
    expect((await sfu.addRemoteTracks('s2', [])).tracks).toEqual([
      { mid: '1', trackName: 'a' },
      { mid: '', trackName: 'b', errorCode: 'not_found' },
    ]);
  });

  it('renegotiates with the answer', async () => {
    const { sfu, calls, sent } = setup({});
    await sfu.renegotiate('s1', ANSWER);
    expect(calls[0]).toMatchObject({ url: `${BASE}/apps/${APP}/sessions/s1/renegotiate`, method: 'PUT' });
    expect(sent()).toEqual({ sessionDescription: ANSWER });
  });

  it('updates the preferred rid of remote tracks with the publisher session and track name', async () => {
    const { sfu, calls, sent, respond } = setup();
    respond({ tracks: [{ mid: '2' }] });
    const track = { mid: '2', sessionId: 'publisher', trackName: 'camera-1', preferredRid: 'l', location: 'local', bidirectionalMediaStream: true };
    expect(await sfu.updateRids('s1', [track])).toEqual([{ mid: '2' }]);
    expect(calls[0]).toMatchObject({ url: `${BASE}/apps/${APP}/sessions/s1/tracks/update`, method: 'PUT' });
    expect(sent()).toEqual({ tracks: [{ location: 'remote', mid: '2', sessionId: 'publisher', trackName: 'camera-1', simulcast: { preferredRid: 'l' } }] });
  });

  it('refuses more than 64 tracks in one publish, pull or layer update without sending', async () => {
    const { sfu, calls } = setup();
    const many = range(65);
    await expect(sfu.addRemoteTracks('s1', many.map((name) => ({ sessionId: 'p', trackName: name })))).rejects.toThrow();
    await expect(sfu.addLocalTracks('s1', OFFER, many.map((mid) => ({ mid, trackName: mid })))).rejects.toThrow();
    await expect(sfu.updateRids('s1', many.map((mid) => ({ mid, sessionId: 'p', trackName: mid, preferredRid: 'l' })))).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('refuses an offer with nothing to close', async () => {
    const { sfu, calls } = setup();
    await expect(sfu.closeTracks('s1', [], OFFER)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('closes the mids given at call time even if the caller changes its array', async () => {
    const { sfu, sent } = setup();
    const mids = ['0', '1'];
    const closing = sfu.closeTracks('s1', mids);
    mids.push('2');
    mids[0] = 'x';
    await closing;
    expect(sent().tracks).toEqual([{ mid: '0' }, { mid: '1' }]);
  });

  it('force closes without sdp and in chunks of 64', async () => {
    const { sfu, calls, sent } = setup();
    await sfu.closeTracks('s1', range(70));
    expect(SFU_MAX_TRACKS_PER_REQUEST).toBe(64);
    expect(calls.map((_, index) => (sent(index).tracks as unknown[]).length)).toEqual([64, 6]);
    expect(sent(0).force).toBe(true);
    expect(sent(1).force).toBe(true);
    expect(sent(0)).not.toHaveProperty('sessionDescription');
    expect(calls[0]).toMatchObject({ url: `${BASE}/apps/${APP}/sessions/s1/tracks/close`, method: 'PUT' });
  });

  it('merges the results of every close chunk', async () => {
    const { sfu, respond } = setup();
    respond({ tracks: [{ mid: '0' }], requiresImmediateRenegotiation: true });
    respond({ tracks: [{ mid: '64', errorCode: 'x' }] });
    expect(await sfu.closeTracks('s1', range(65))).toEqual({
      requiresImmediateRenegotiation: true,
      tracks: [{ mid: '0' }, { mid: '64', errorCode: 'x' }],
    });
  });

  it('closes with an offer without forcing', async () => {
    const { sfu, sent, respond } = setup();
    respond({ sessionDescription: ANSWER, tracks: [{ mid: '0' }], requiresImmediateRenegotiation: false });
    expect((await sfu.closeTracks('s1', ['0'], OFFER)).sessionDescription).toEqual(ANSWER);
    expect(sent()).toEqual({ tracks: [{ mid: '0' }], force: false, sessionDescription: OFFER });
  });

  it('refuses to split one offer across several requests', async () => {
    const { sfu, calls } = setup();
    await expect(sfu.closeTracks('s1', range(65), OFFER)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('sends nothing when there is nothing to close', async () => {
    const { sfu, calls } = setup();
    expect(await sfu.closeTracks('s1', [])).toEqual({ requiresImmediateRenegotiation: false, tracks: [] });
    expect(calls).toHaveLength(0);
  });

  it('waits longer for session reads and forced closes than for live negotiation, since cloudflare answers a disconnected session slowly', async () => {
    const timeouts: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      timeouts.push(ms);
      return timeout(ms);
    });
    try {
      const { sfu, respond } = setup();
      respond({ tracks: [] });
      await sfu.getSession('s1');
      await sfu.closeTracks('s1', ['0']);
      respond({ sessionDescription: ANSWER, requiresImmediateRenegotiation: false, tracks: [] });
      await sfu.closeTracks('s1', ['0'], OFFER);
      expect(timeouts).toEqual([MAINTENANCE_REQUEST_TIMEOUT_MS, MAINTENANCE_REQUEST_TIMEOUT_MS, 5000]);
      expect(MAINTENANCE_REQUEST_TIMEOUT_MS).toBeGreaterThan(10_000);
    } finally {
      spy.mockRestore();
    }
  });

  it('reads the tracks of a session', async () => {
    const { sfu, calls } = setup({ tracks: [{ mid: '0', status: 'active', location: 'local', trackName: 't1' }] });
    expect(await sfu.getSession('s1')).toEqual([{ mid: '0', status: 'active', location: 'local' }]);
    expect(calls[0]).toMatchObject({ url: `${BASE}/apps/${APP}/sessions/s1`, method: 'GET' });
    expect(calls[0]?.body).toBeUndefined();
  });

  it('reads a closed or empty session as nothing active and refuses an active track without mid', async () => {
    const { sfu, respond } = setup();
    respond({ tracks: [], dataChannels: [] });
    expect(await sfu.getSession('s1')).toEqual([]);
    respond({ tracks: [{ status: 'inactive', trackName: 't1' }, { mid: '1', status: 'inactive', location: 'remote' }] });
    expect(await sfu.getSession('s1')).toEqual([
      { mid: '', status: 'inactive' },
      { mid: '1', status: 'inactive', location: 'remote' },
    ]);
    respond({ tracks: [{ status: 'active', location: 'local' }] });
    await expect(sfu.getSession('s1')).rejects.toThrow();
    respond({ tracks: [{ mid: '0', status: 'initializing' }] });
    await expect(sfu.getSession('s1')).rejects.toThrow();
  });

  it('returns per-track error codes and throws on a top-level error', async () => {
    const { sfu, respond } = setup();
    respond({ tracks: [{ mid: '0', errorCode: 'x' }], requiresImmediateRenegotiation: false });
    expect((await sfu.closeTracks('s1', ['0'])).tracks[0]?.errorCode).toBe('x');
    respond({ errorCode: 'bad' });
    await expect(sfu.newSession()).rejects.toThrow('bad');
    respond({ errorCode: 'bad', tracks: [] });
    await expect(sfu.closeTracks('s1', ['0'])).rejects.toThrow('bad');
    respond({ errorCode: 'bad' });
    await expect(sfu.renegotiate('s1', ANSWER)).rejects.toThrow('bad');
  });

  it('rejects responses with an unexpected shape', async () => {
    const { sfu, respond } = setup();
    respond({});
    await expect(sfu.newSession()).rejects.toThrow();
    respond({});
    await expect(sfu.closeTracks('s1', ['0'])).rejects.toThrow();
    respond({});
    await expect(sfu.getSession('s1')).rejects.toThrow();
    respond({ tracks: [{ trackName: 'a' }] });
    await expect(sfu.addRemoteTracks('s1', [])).rejects.toThrow();
  });

  it('surfaces the http status of a failed request in a typed error without the secret', async () => {
    const { sfu, respond } = setup();
    for (const status of [404, 410, 500]) {
      respond({ errorDescription: 'gone' }, status);
      const failure = await sfu.getSession('s1').catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SfuHttpError);
      expect((failure as SfuHttpError).status).toBe(status);
      expect(String(failure)).not.toContain(SECRET);
    }
  });

  it('fails on an http error without exposing the secret', async () => {
    const { sfu, respond } = setup();
    respond({ errorDescription: 'nope' }, 401);
    const failure = await sfu.newSession().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain('401');
    expect(String(failure)).not.toContain(SECRET);
  });

  it('never runs two mutations of the same session at once', async () => {
    const { sfu, maxConcurrentFor } = setup();
    await Promise.all([
      sfu.addLocalTracks('s1', OFFER, []),
      sfu.addRemoteTracks('s1', []),
      sfu.closeTracks('s1', ['0']),
      sfu.updateRids('s1', []),
      sfu.renegotiate('s1', ANSWER),
      sfu.getSession('s1'),
    ]);
    expect(maxConcurrentFor('s1')).toBe(1);
  });

  it('keeps the chunks of one close together', async () => {
    const { sfu, calls } = setup();
    await Promise.all([sfu.closeTracks('s1', range(70)), sfu.renegotiate('s1', ANSWER)]);
    expect(calls.map((call) => call.url.split('/s1/')[1])).toEqual(['tracks/close', 'tracks/close', 'renegotiate']);
  });
});

describe('sfu environment', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function loadEnv(values: Record<string, string>) {
    vi.resetModules();
    for (const [name, value] of Object.entries(values)) {
      vi.stubEnv(name, value);
    }
    return (await import('@/config/env.js')).env;
  }

  it('keeps group calls off and the sfu unset by default', async () => {
    const env = await loadEnv({ GROUP_CALLS_ENABLED: '', CLOUDFLARE_SFU_APP_ID: '', CLOUDFLARE_SFU_APP_SECRET: '' });
    expect(env.GROUP_CALLS_ENABLED).toBe(false);
    expect(env.CLOUDFLARE_SFU_APP_ID).toBeUndefined();
    expect(env.CLOUDFLARE_SFU_APP_SECRET).toBeUndefined();
  });

  it('reads the flag and the sfu credentials', async () => {
    const values = { CLOUDFLARE_SFU_APP_ID: APP, CLOUDFLARE_SFU_APP_SECRET: SECRET };
    const env = await loadEnv({ GROUP_CALLS_ENABLED: 'true', ...values });
    expect(env).toMatchObject({ GROUP_CALLS_ENABLED: true, ...values });
  });

  it.each([
    { CLOUDFLARE_SFU_APP_ID: APP, CLOUDFLARE_SFU_APP_SECRET: '' },
    { CLOUDFLARE_SFU_APP_ID: '', CLOUDFLARE_SFU_APP_SECRET: SECRET },
    { CLOUDFLARE_SFU_APP_ID: 'not-an-app-id', CLOUDFLARE_SFU_APP_SECRET: SECRET },
    { CLOUDFLARE_SFU_APP_ID: APP, CLOUDFLARE_SFU_APP_SECRET: 'secret with space' },
    { CLOUDFLARE_SFU_APP_ID: APP, CLOUDFLARE_SFU_APP_SECRET: 'secret\nwith-newline' },
    { CLOUDFLARE_SFU_APP_ID: APP, CLOUDFLARE_SFU_APP_SECRET: 'segredo-é' },
  ])('rejects incomplete or malformed sfu credentials', async (values) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(loadEnv(values)).rejects.toThrow('Invalid environment variables');
  });
});
