import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';
import { buildCanonicalRequest, EMPTY_BODY_SHA256, sha256Base64Url } from '@/modules/users/user.session-signature.js';
import type { buildTestApp } from './build-test-app.js';

export type TestApp = Awaited<ReturnType<typeof buildTestApp>>;

export interface DeviceKey {
  publicKey: string;
  privateKey: KeyObject;
}

export function createDeviceKey(): DeviceKey {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), privateKey: pair.privateKey };
}

export function signProof(device: DeviceKey, userId: string, method: string, path: string, bodyHash: string, timestamp = Date.now()) {
  const nonce = randomBytes(16).toString('base64url');
  const canonical = buildCanonicalRequest(userId, { method, path, bodyHash }, { timestamp, nonce });
  const signature = sign('sha256', Buffer.from(canonical), { key: device.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return { timestamp, nonce, signature };
}

export function signedHeaders(device: DeviceKey, userId: string, method: string, path: string, body?: string, timestamp?: number) {
  const proof = signProof(device, userId, method, path, body === undefined ? EMPTY_BODY_SHA256 : sha256Base64Url(body), timestamp);
  return { 'x-spark-timestamp': String(proof.timestamp), 'x-spark-nonce': proof.nonce, 'x-spark-signature': proof.signature };
}

export async function login(testApp: TestApp, nickname: string, password: string, devicePublicKey?: string) {
  const response = await request(testApp.app)
    .post('/api/users/login')
    .send({ nickname, password, ...(devicePublicKey ? { devicePublicKey } : {}) });
  expect(response.status).toBe(200);
  const body = response.body as { user: { id: string }; sessionToken: string; deviceKeyBound: boolean };
  return { userId: body.user.id, sessionToken: body.sessionToken, bearer: `Bearer ${body.user.id}:${body.sessionToken}`, deviceKeyBound: body.deviceKeyBound };
}

export async function loginWith(testApp: TestApp, nickname: string, devicePublicKey?: string) {
  const authKey = randomBytes(32).toString('base64url');
  await testApp.userService.registerAccount({
    nickname,
    avatar: 0,
    password: authKey,
    authSalt: randomBytes(16).toString('base64url'),
    recoveryVerifier: randomBytes(32).toString('base64url'),
  });
  return { ...(await login(testApp, nickname, authKey, devicePublicKey)), authKey };
}
