import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { CallBudget } from '@/modules/calls/index.js';
import { GroupCallMedia } from '@/modules/group-calls/group-call.media.js';
import { GroupCallRepository } from '@/modules/group-calls/group-call.repository.js';
import type { GroupCallMediaRoutes } from '@/modules/group-calls/group-call.types.js';
import { coverageFor, nextLeaseWindow, SFU_LEASE_MS, SfuLeases } from '@/modules/group-calls/sfu-lease.js';
import { RealtimeCommitmentRepository, RealtimeQuota } from '@/modules/realtime-quota/index.js';
import { AppError } from '@/lib/app-error.js';
import type { ErrorCode } from '@/lib/error-catalog.js';
import { buildTestApp } from './support/build-test-app.js';
import { FakeSfu } from './support/fake-sfu.js';
import { chromeEightPersonOffer, publishOf } from './support/sdp-fixture.js';
import { createDeviceKey, login, loginWith, signedHeaders, type DeviceKey, type TestApp } from './support/signed-session.js';
import { measuring } from './support/usage-meter.js';
import { TEST_V2_SIGNUP } from './support/test-constants.js';

const CALL = 'AAAAAAAAAAAAAAAAAAAAAA';
const DEVICE = 'tab-device-token-0123456789';
const sessionPath = `/api/group-calls/${CALL}/sfu/session`;

interface Session {
  userId: string;
  bearer: string;
  key: DeviceKey;
}

function signedPost(app: TestApp['app'], path: string, session: Session, body: unknown) {
  const json = JSON.stringify(body);
  return request(app)
    .post(path)
    .set('Authorization', session.bearer)
    .set('Content-Type', 'application/json')
    .set(signedHeaders(session.key, session.userId, 'POST', path, json))
    .send(json);
}

async function setupWithMedia() {
  const sfu = new FakeSfu();
  const built: { repository?: GroupCallRepository } = {};
  const testApp = await buildTestApp({
    groupCallMedia: (db) => {
      const repository = new GroupCallRepository(db);
      const quota = new RealtimeQuota(new RealtimeCommitmentRepository(db), { meter: measuring(0) });
      const budget = new CallBudget(quota);
      built.repository = repository;
      return new GroupCallMedia(repository, sfu, new SfuLeases(quota, budget, repository), budget);
    },
  });
  const repository = built.repository!;
  const firstKey = createDeviceKey();
  const first = await loginWith(testApp, 'Alice', firstKey.publicKey);
  const secondKey = createDeviceKey();
  const second = await login(testApp, 'Alice', first.authKey, secondKey.publicKey);
  const authSessionId = (await testApp.userService.authenticateSession(first.userId, first.sessionToken))!.sessionId;
  const now = Date.now();
  await repository.createRoomCall(
    { id: CALL, origin: 'room', roomId: 'room-1', sourceCallId: null, kind: 'video', createdBy: first.userId, createdAt: new Date(now).toISOString() },
    { id: 'p-alice', userId: first.userId, deviceToken: DEVICE, authSessionId, joinedAt: new Date(now).toISOString() },
  );
  await repository.setTopology(CALL, 'sfu');
  await repository.setLease('p-alice', { window: nextLeaseWindow(coverageFor(3, 'normal'), now), expiresAtMs: now + SFU_LEASE_MS });
  return {
    ...testApp,
    sfu,
    repository,
    alice: { userId: first.userId, bearer: first.bearer, key: firstKey },
    aliceElsewhere: { userId: second.userId, bearer: second.bearer, key: secondKey },
  };
}

function stubMedia(): { [K in keyof GroupCallMediaRoutes]: ReturnType<typeof vi.fn<GroupCallMediaRoutes[K]>> } {
  return {
    openSession: vi.fn<GroupCallMediaRoutes['openSession']>(() => Promise.resolve({ sessionId: 'sfu-session' })),
    publish: vi.fn<GroupCallMediaRoutes['publish']>(() => Promise.resolve({ requiresImmediateRenegotiation: false, tracks: [] })),
    pull: vi.fn<GroupCallMediaRoutes['pull']>(() => Promise.resolve({ requiresImmediateRenegotiation: true, tracks: [] })),
    renegotiate: vi.fn<GroupCallMediaRoutes['renegotiate']>(() => Promise.resolve()),
    close: vi.fn<GroupCallMediaRoutes['close']>(() => Promise.resolve({ requiresImmediateRenegotiation: false })),
    setLayers: vi.fn<GroupCallMediaRoutes['setLayers']>(() => Promise.resolve()),
  };
}

async function setupWithStub() {
  const media = stubMedia();
  const testApp = await buildTestApp({ groupCallMedia: () => media });
  const { user, sessionToken, sessionId } = await testApp.userService.registerAccount({ nickname: 'Bob', avatar: 0, password: 'correct-horse-battery-staple-0123456789abcd', ...TEST_V2_SIGNUP });
  const post = (path: string, body: unknown) => request(testApp.app).post(`/api/group-calls/${CALL}/sfu/${path}`).set('Authorization', `Bearer ${user.id}:${sessionToken}`).send(body as object);
  return { ...testApp, media, post, userId: user.id, sessionId };
}

describe('group call sfu routes with real authorisation', () => {
  it('requires a signature', async () => {
    const { app, alice } = await setupWithMedia();
    const response = await request(app).post(sessionPath).set('Authorization', alice.bearer).send({ device: DEVICE });
    expect(response.status).toBe(401);
  });

  it('opens a session for the participant on the device and the auth session of the call', async () => {
    const { app, alice, sfu } = await setupWithMedia();
    const response = await signedPost(app, sessionPath, alice, { device: DEVICE });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ sessionId: 'sfu-session-1' });
    expect(sfu.count('newSession')).toBe(1);
  });

  it('answers 403 with another device token', async () => {
    const { app, alice, sfu } = await setupWithMedia();
    const response = await signedPost(app, sessionPath, alice, { device: 'another-device-token-0123' });
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'groupCall.notParticipant' });
    expect(sfu.count('newSession')).toBe(0);
  });

  it('answers 403 with the right device but another auth session of the same user', async () => {
    const { app, aliceElsewhere, sfu } = await setupWithMedia();
    const response = await signedPost(app, sessionPath, aliceElsewhere, { device: DEVICE });
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'groupCall.notParticipant' });
    expect(sfu.count('newSession')).toBe(0);
  });

  it('answers 403 to a participant who left', async () => {
    const { app, alice, repository } = await setupWithMedia();
    await repository.leave('p-alice', 'removed', new Date().toISOString());
    const response = await signedPost(app, sessionPath, alice, { device: DEVICE });
    expect(response.status).toBe(403);
  });

  it('answers 400 on an unknown body key and never reaches the sfu', async () => {
    const { app, alice, sfu } = await setupWithMedia();
    await signedPost(app, sessionPath, alice, { device: DEVICE });
    const path = `/api/group-calls/${CALL}/sfu/publish`;
    const offer = publishOf(['audio']);
    const extraTop = await signedPost(app, path, alice, { device: DEVICE, ...offer, autoDiscover: true });
    const extraTrack = await signedPost(app, path, alice, { device: DEVICE, ...offer, tracks: [{ mid: '0', kind: 'audio', trackName: 'x' }] });
    const extraDescription = await signedPost(app, path, alice, { device: DEVICE, ...offer, sessionDescription: { ...offer.sessionDescription, bidirectionalMediaStream: true } });
    const pull = await signedPost(app, `/api/group-calls/${CALL}/sfu/pull`, alice, { device: DEVICE, tracks: [{ userId: 'x', kind: 'audio', sessionId: 's', trackName: 't' }] });
    for (const response of [extraTop, extraTrack, extraDescription, pull]) {
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'validation.invalidPayload' });
    }
    expect(sfu.count('addLocalTracks')).toBe(0);
    expect(sfu.count('addRemoteTracks')).toBe(0);
  });

  it('answers 400 on a bad call id', async () => {
    const { app, alice } = await setupWithMedia();
    const path = '/api/group-calls/not-a-call-id/sfu/session';
    const response = await signedPost(app, path, alice, { device: DEVICE });
    expect(response.status).toBe(400);
  });
});

describe('group call sfu routes', () => {
  it('is not mounted without media', async () => {
    const { app } = await buildTestApp();
    const response = await request(app).post(sessionPath).send({ device: DEVICE });
    expect(response.status).toBe(404);
  });

  it.each([
    ['groupCall.notParticipant', 403],
    ['groupCall.notAllowed', 403],
    ['groupCall.notFound', 404],
    ['groupCall.invalidState', 409],
    ['groupCall.leaseUnavailable', 409],
    ['groupCall.screenBusy', 409],
    ['groupCall.invalidSdp', 400],
    ['validation.invalidPayload', 400],
    ['groupCall.disabled', 503],
    ['groupCall.sfuFailed', 502],
    ['rateLimit.api', 429],
  ] as [ErrorCode, number][])('maps %s to %i', async (code, status) => {
    const { post, media } = await setupWithStub();
    media.openSession.mockRejectedValueOnce(AppError.of(code as 'groupCall.notFound'));
    const response = await post('session', { device: DEVICE });
    expect(response.status).toBe(status);
    expect(response.body).toMatchObject({ code });
  });

  it('answers 500 on an unexpected error', async () => {
    const { post, media } = await setupWithStub();
    media.openSession.mockRejectedValueOnce(new Error('boom'));
    const response = await post('session', { device: DEVICE });
    expect(response.status).toBe(500);
  });

  it('passes the actor and only the parsed fields to each operation', async () => {
    const { post, media, userId, sessionId } = await setupWithStub();
    const actor = { userId, authSessionId: sessionId, callId: CALL, device: DEVICE };
    const offer = publishOf(['audio', 'camera']);
    const answer = { type: 'answer', sdp: 'v=0\r\n' };

    expect((await post('session', { device: DEVICE })).body).toEqual({ sessionId: 'sfu-session' });
    expect((await post('publish', { device: DEVICE, ...offer })).status).toBe(200);
    expect((await post('pull', { device: DEVICE, tracks: [{ userId: 'u2', kind: 'camera', layer: 'low' }] })).body).toEqual({ requiresImmediateRenegotiation: true, tracks: [] });
    expect((await post('renegotiate', { device: DEVICE, sessionDescription: answer })).status).toBe(204);
    expect((await post('close', { device: DEVICE, mids: ['0'] })).body).toEqual({ requiresImmediateRenegotiation: false });
    expect((await post('layers', { device: DEVICE, tracks: [{ mid: '100', layer: 'high' }] })).status).toBe(204);

    expect((await post('session', { device: DEVICE, restart: true })).status).toBe(200);
    expect(media.openSession).toHaveBeenNthCalledWith(1, actor);
    expect(media.openSession).toHaveBeenNthCalledWith(2, actor, { restart: true });
    expect(media.publish).toHaveBeenCalledWith(actor, offer);
    expect(media.pull).toHaveBeenCalledWith(actor, { tracks: [{ userId: 'u2', kind: 'camera', layer: 'low' }] });
    expect(media.renegotiate).toHaveBeenCalledWith(actor, { sessionDescription: answer });
    expect(media.close).toHaveBeenCalledWith(actor, { mids: ['0'] });
    expect(media.setLayers).toHaveBeenCalledWith(actor, { tracks: [{ mid: '100', layer: 'high' }] });
  });

  it('rejects malformed bodies before the media', async () => {
    const { post, media } = await setupWithStub();
    const tooMany = Array.from({ length: 17 }, () => ({ userId: 'u2', kind: 'audio' }));
    const responses = await Promise.all([
      post('session', {}),
      post('session', { device: 'short' }),
      post('session', { device: DEVICE, restart: false }),
      post('publish', { device: DEVICE, ...publishOf(['audio']), tracks: [] }),
      post('publish', { device: DEVICE, sessionDescription: { type: 'offer', sdp: 'v=0' }, tracks: [{ mid: '0', kind: 'microphone' }] }),
      post('pull', { device: DEVICE, tracks: tooMany }),
      post('close', { device: DEVICE, mids: [] }),
      post('close', { device: DEVICE, mids: Array.from({ length: 65 }, (_, index) => String(index)) }),
      post('layers', { device: DEVICE, tracks: [{ mid: '1', layer: 'medium' }] }),
      post('renegotiate', { device: DEVICE, sessionDescription: { type: 'answer', sdp: 'v=0', extra: 1 } }),
    ]);
    expect(responses.map((response) => response.status)).toEqual(Array.from({ length: 10 }, () => 400));
    expect(Object.values(media).every((operation) => operation.mock.calls.length === 0)).toBe(true);
  });

  it('accepts the realistic publish offer of an 8-person browser call', async () => {
    const { post, media } = await setupWithStub();
    const tracks = [
      { mid: '0', kind: 'audio' },
      { mid: '1', kind: 'camera' },
      { mid: '2', kind: 'screen' },
    ];
    const response = await post('publish', { device: DEVICE, sessionDescription: chromeEightPersonOffer(), tracks });
    expect(response.status).toBe(200);
    expect(media.publish.mock.calls[0]?.[1].sessionDescription.sdp).toBe(chromeEightPersonOffer().sdp);
  });

  it('accepts screen audio in publish and pull, with at most 4 published tracks', async () => {
    const { post, media } = await setupWithStub();
    const kinds = ['audio', 'camera', 'screen', 'screenAudio'] as const;
    const published = await post('publish', { device: DEVICE, ...publishOf([...kinds]) });
    expect(published.status).toBe(200);
    expect(media.publish.mock.calls[0]?.[1].tracks.map((track) => track.kind)).toEqual(kinds);
    const pulled = await post('pull', { device: DEVICE, tracks: [{ userId: 'u2', kind: 'screenAudio' }] });
    expect(pulled.status).toBe(200);
    expect(media.pull.mock.calls[0]?.[1]).toEqual({ tracks: [{ userId: 'u2', kind: 'screenAudio' }] });
    const tooMany = await post('publish', { device: DEVICE, ...publishOf([...kinds, 'audio']) });
    expect(tooMany.status).toBe(400);
    expect(media.publish).toHaveBeenCalledTimes(1);
  });

  it('lists every sfu route in the OpenAPI document under Group calls', async () => {
    const { app } = await buildTestApp();
    const response = await request(app).get('/docs/openapi.json');
    const paths = (response.body as { paths: Record<string, Record<string, { tags?: string[] }>> }).paths;
    for (const operation of ['session', 'publish', 'pull', 'renegotiate', 'close', 'layers']) {
      expect(paths[`/api/group-calls/{callId}/sfu/${operation}`]?.post?.tags).toEqual(['Group calls']);
    }
  });
});
