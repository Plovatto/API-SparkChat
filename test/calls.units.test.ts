import { describe, expect, it, vi } from 'vitest';
import {
  CallBudget,
  DAILY_MEDIA_SECONDS_PER_USER,
  exceedsUserLimits,
  MONTHLY_MEDIA_SECONDS_PER_USER,
  relaySecondsOf,
  userLimitWindows,
} from '@/modules/calls/call-budget.js';
import { CallRateLimiter } from '@/modules/calls/call.rate-limiter.js';
import { transition, type CallEvent } from '@/modules/calls/call.state.js';
import { TURN_TTL_SECONDS } from '@/modules/calls/call.types.js';
import type { CallRecord, CallState } from '@/modules/calls/call.types.js';
import { CREDENTIAL_REUSE_MIN_REMAINING_MS, RETIRED_CREDENTIAL_GRACE_MS, TurnCredentialStore } from '@/modules/calls/turn-credential-store.js';
import { createCloudflareTurnProvider, revokeRetiredUsernames, stripPort53 } from '@/modules/calls/turn-credentials.js';
import { RealtimeCommitmentRepository, RealtimeQuota, type UsageMeter } from '@/modules/realtime-quota/index.js';
import { createTestDb } from './support/create-test-db.js';
import { measuring } from './support/usage-meter.js';

describe('call state transitions', () => {
  const events: CallEvent[] = [
    { type: 'accept' },
    { type: 'decline' },
    { type: 'hangup', by: 'caller' },
    { type: 'hangup', by: 'callee' },
    { type: 'media-up' },
    { type: 'ring-timeout' },
    { type: 'heartbeat-timeout' },
    { type: 'busy' },
  ];

  function label(event: CallEvent): string {
    return event.type === 'hangup' ? `hangup:${event.by}` : event.type;
  }

  const expected: Record<CallState, Record<string, string | null>> = {
    ringing: {
      accept: 'accepted',
      decline: 'ended:declined',
      'hangup:caller': 'ended:cancelled',
      'hangup:callee': 'ended:declined',
      'media-up': null,
      'ring-timeout': 'ended:missed',
      'heartbeat-timeout': null,
      busy: 'ended:busy',
    },
    accepted: {
      accept: null,
      decline: null,
      'hangup:caller': 'ended:completed',
      'hangup:callee': 'ended:completed',
      'media-up': 'active',
      'ring-timeout': null,
      'heartbeat-timeout': 'ended:connection-lost',
      busy: null,
    },
    active: {
      accept: null,
      decline: null,
      'hangup:caller': 'ended:completed',
      'hangup:callee': 'ended:completed',
      'media-up': null,
      'ring-timeout': null,
      'heartbeat-timeout': 'ended:connection-lost',
      busy: null,
    },
    ended: Object.fromEntries(events.map((event) => [label(event), null])),
  };

  for (const state of Object.keys(expected) as CallState[]) {
    for (const event of events) {
      it(`${state} + ${label(event)}`, () => {
        const result = transition(state, event);
        const text = result ? (result.endReason ? `ended:${result.endReason}` : result.state) : null;
        expect(text).toBe(expected[state][label(event)]);
      });
    }
  }
});

describe('call rate limiter', () => {
  it('limits rings per caller and recovers after a minute', () => {
    let now = 1_000_000;
    const limiter = new CallRateLimiter(() => now);
    for (let i = 0; i < 8; i += 1) {
      expect(limiter.canStart('a', `peer-${i}`)).toBe(true);
      limiter.recordRing(`call-${i}`, 'a');
    }
    expect(limiter.canStart('a', 'b')).toBe(false);
    expect(limiter.canStart('x', 'b')).toBe(true);
    now += 61_000;
    expect(limiter.canStart('a', 'b')).toBe(true);
  });

  it('does not consume a slot for a start that never rang', () => {
    const limiter = new CallRateLimiter(() => 1_000_000);
    for (let i = 0; i < 20; i += 1) {
      expect(limiter.canStart('a', 'b')).toBe(true);
    }
  });

  it('counts only connected calls toward the pair limit', () => {
    let now = 1_000_000;
    const limiter = new CallRateLimiter(() => now);
    for (let i = 0; i < 6; i += 1) {
      limiter.recordRing(`ring-${i}`, 'a');
      now += 10_000;
    }
    expect(limiter.canStart('a', 'b')).toBe(true);
    now += 61_000;
    for (let i = 0; i < 6; i += 1) {
      limiter.recordRing(`call-${i}`, i % 2 === 0 ? 'a' : 'b');
      limiter.recordConnected(`call-${i}`, i % 2 === 0 ? 'a' : 'b', i % 2 === 0 ? 'b' : 'a');
    }
    expect(limiter.canStart('a', 'b')).toBe(false);
    expect(limiter.canStart('b', 'a')).toBe(false);
    expect(limiter.canStart('a', 'c')).toBe(true);
    now += 61_000;
    expect(limiter.canStart('a', 'b')).toBe(true);
  });

  it('refunds a ring the caller cancels within five seconds', () => {
    let now = 1_000_000;
    const limiter = new CallRateLimiter(() => now);
    for (let i = 0; i < 8; i += 1) {
      limiter.recordRing(`quick-${i}`, 'a');
      now += 1_000;
      limiter.refundQuickCancel(`quick-${i}`);
    }
    expect(limiter.canStart('a', 'b')).toBe(true);
    for (let i = 0; i < 8; i += 1) {
      limiter.recordRing(`slow-${i}`, 'a');
    }
    now += 6_000;
    for (let i = 0; i < 8; i += 1) {
      limiter.refundQuickCancel(`slow-${i}`);
    }
    expect(limiter.canStart('a', 'b')).toBe(false);
  });

  it('caps connected calls per pair at one hundred a day', () => {
    let now = 0;
    const limiter = new CallRateLimiter(() => now);
    for (let i = 0; i < 100; i += 1) {
      expect(limiter.canStart('a', 'b')).toBe(true);
      limiter.recordConnected(`call-${i}`, 'a', 'b');
      now += 11_000;
    }
    expect(limiter.canStart('a', 'b')).toBe(false);
    now += 24 * 3_600_000;
    expect(limiter.canStart('a', 'b')).toBe(true);
  });

  it('limits signals to 60 per second per call', () => {
    let now = 5000;
    const limiter = new CallRateLimiter(() => now);
    for (let i = 0; i < 60; i += 1) {
      expect(limiter.trySignal('call-1')).toBe(true);
    }
    expect(limiter.trySignal('call-1')).toBe(false);
    expect(limiter.trySignal('call-2')).toBe(true);
    now += 1000;
    expect(limiter.trySignal('call-1')).toBe(true);
  });

  it('spaces ice server requests by two seconds and allows a burst of four per user and call, refilled once a minute', () => {
    let now = 0;
    const limiter = new CallRateLimiter(() => now);
    expect(limiter.tryIceServers('c', 'u')).toBe(true);
    expect(limiter.tryIceServers('c', 'u')).toBe(false);
    expect(limiter.tryIceServers('c', 'v')).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      now += 2_000;
      expect(limiter.tryIceServers('c', 'u')).toBe(true);
    }
    now += 2_000;
    expect(limiter.tryIceServers('c', 'u')).toBe(false);
    now = 60_000;
    expect(limiter.tryIceServers('c', 'u')).toBe(true);
    now += 2_000;
    expect(limiter.tryIceServers('c', 'u')).toBe(false);
    limiter.forgetCall('c');
    expect(limiter.tryIceServers('c', 'u')).toBe(false);
    expect(limiter.trySignal('c')).toBe(false);
    now += 61_000;
    limiter.purge();
    expect(limiter.size()).toBe(0);
  });
});

describe('relay seconds per participant', () => {
  const answeredAt = '2026-11-20T10:00:00.000Z';
  const base: CallRecord = {
    id: 'c', roomId: 'r', callerId: 'a', calleeId: 'b', kind: 'video', state: 'active', createdAt: answeredAt, answeredAt, endedAt: null, endReason: null,
    lastHeartbeatAt: null, acceptedDeviceId: null, relayUsed: 2, turnUsername: 'tu-a', calleeTurnUsername: 'tu-b', turnRevokedAt: null,
    callerRelayMs: 0, calleeRelayMs: 0, callerRelaySince: null, calleeRelaySince: null,
  };
  const threeHoursLater = Date.parse(answeredAt) + 3 * 3_600_000;

  it('counts nothing once the relay credentials of both devices were dropped', () => {
    const call = { ...base, turnUsername: null, calleeTurnUsername: null, callerRelayMs: 3_000, calleeRelayMs: 2_000 };
    expect(relaySecondsOf(call, 'caller', threeHoursLater)).toBe(3);
    expect(relaySecondsOf(call, 'callee', threeHoursLater)).toBe(2);
  });

  it('adds closed windows and the window still open up to now', () => {
    const call = { ...base, callerRelayMs: 600_000, callerRelaySince: '2026-11-20T12:50:00.000Z' };
    expect(relaySecondsOf(call, 'caller', threeHoursLater)).toBe(1200);
  });

  it('closes the open window at the end of the call', () => {
    const call = { ...base, state: 'ended' as const, endedAt: '2026-11-20T12:55:00.000Z', callerRelaySince: '2026-11-20T12:50:00.000Z' };
    expect(relaySecondsOf(call, 'caller', threeHoursLater)).toBe(300);
  });

  it('keeps counting the whole call while the credentials stay live, as for clients that never report', () => {
    expect(relaySecondsOf({ ...base, calleeRelaySince: answeredAt }, 'callee', threeHoursLater)).toBe(3 * 3600);
  });

  it('only counts the part of a long call that falls inside the limit window', () => {
    const windowStart = threeHoursLater - 3_600_000;
    expect(relaySecondsOf({ ...base, callerRelaySince: answeredAt }, 'caller', threeHoursLater, windowStart)).toBe(3600);
    expect(relaySecondsOf({ ...base, callerRelayMs: 2 * 3_600_000 }, 'caller', threeHoursLater, windowStart)).toBe(3600);
  });

  it('never goes negative when the window starts after the end', () => {
    const call = { ...base, endedAt: '2026-11-20T10:00:00.000Z', callerRelaySince: '2026-11-20T11:00:00.000Z' };
    expect(relaySecondsOf(call, 'caller', threeHoursLater)).toBe(0);
  });
});

describe('call budget snapshot', () => {
  it('exposes level and health', async () => {
    const quota = new RealtimeQuota(new RealtimeCommitmentRepository(await createTestDb()), { meter: measuring(610_000_000_000) });
    expect(await new CallBudget(quota).snapshot()).toMatchObject({ level: 'low-video', healthy: true, degrade: 'video-360' });
  });

  it('reports a missing meter as unhealthy and keeps the relay unavailable', async () => {
    const quota = new RealtimeQuota(new RealtimeCommitmentRepository(await createTestDb()));
    expect(await new CallBudget(quota).snapshot()).toMatchObject({ level: 'normal', healthy: false, relayAvailable: false, renewalAvailable: false });
  });

  it('keeps renewals for admitted calls available for thirty minutes of meter outage while refusing new relay', async () => {
    let now = 0;
    const measuredBytes = vi.fn<UsageMeter['measuredBytes']>().mockResolvedValueOnce(0).mockRejectedValue(new Error('down'));
    const quota = new RealtimeQuota(new RealtimeCommitmentRepository(await createTestDb()), { now: () => now, meter: { measuredBytes } });
    const budget = new CallBudget(quota, () => now);
    expect(await budget.snapshot()).toMatchObject({ relayAvailable: true, renewalAvailable: true });
    now = 20 * 60_000;
    expect(await budget.snapshot()).toMatchObject({ healthy: false, relayAvailable: false, renewalAvailable: true });
    expect(await budget.commitRelay('u')).toBeNull();
    expect(await budget.commitRelay('u', { renewal: true })).not.toBeNull();
    now = 31 * 60_000;
    budget.invalidate();
    expect(await budget.snapshot()).toMatchObject({ relayAvailable: false, renewalAvailable: false });
    expect(await budget.commitRelay('u', { renewal: true })).toBeNull();
  });
});

describe('per user media limits', () => {
  it('allows 20 hours a month and 6 hours a day', () => {
    expect(MONTHLY_MEDIA_SECONDS_PER_USER).toBe(20 * 3600);
    expect(DAILY_MEDIA_SECONDS_PER_USER).toBe(6 * 3600);
  });

  it('opens the calendar month window and the last 24 hours', () => {
    expect(userLimitWindows(Date.parse('2026-11-01T03:00:00.000Z'))).toEqual({
      monthStartIso: '2026-11-01T00:00:00.000Z',
      dayStartIso: '2026-10-31T03:00:00.000Z',
      nowIso: '2026-11-01T03:00:00.000Z',
    });
  });

  it.each([
    [0, 0, false],
    [20 * 3600 - 1, 6 * 3600 - 1, false],
    [20 * 3600, 0, true],
    [0, 6 * 3600, true],
  ])('with %i seconds in the month and %i in the day is %s', (monthSeconds, daySeconds, exceeded) => {
    expect(exceedsUserLimits(monthSeconds, daySeconds)).toBe(exceeded);
  });
});

describe('cloudflare turn provider', () => {
  const generated = {
    iceServers: [
      {
        urls: [
          'stun:stun.cloudflare.com:3478',
          'stun:stun.cloudflare.com:53',
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turn:turn.cloudflare.com:53?transport=udp',
          'turn:turn.cloudflare.com:443?transport=tcp',
          'turns:turn.cloudflare.com:5349?transport=tcp',
          'turns:turn.cloudflare.com:53?transport=tcp',
        ],
        username: 'cf-user',
        credential: 'cf-secret',
      },
    ],
  };

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  it('requests credentials with the bearer token and ttl and drops port 53', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(generated));
    const provider = createCloudflareTurnProvider({ keyId: 'key id', apiToken: 'api-token', fetchImpl });

    const credential = await provider.generate(3_600);

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://rtc.live.cloudflare.com/v1/turn/keys/key%20id/credentials/generate-ice-servers');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer api-token');
    expect(JSON.parse(init.body as string)).toEqual({ ttl: 3_600 });
    expect(credential.username).toBe('cf-user');
    expect(credential.iceServers[0]?.urls).toEqual([
      'stun:stun.cloudflare.com:3478',
      'turn:turn.cloudflare.com:3478?transport=udp',
      'turn:turn.cloudflare.com:443?transport=tcp',
      'turns:turn.cloudflare.com:5349?transport=tcp',
    ]);
  });

  it('accepts a single object response and rejects responses without credentials', async () => {
    const single = vi.fn().mockResolvedValue(jsonResponse({ iceServers: generated.iceServers[0] }));
    expect((await createCloudflareTurnProvider({ keyId: 'k', apiToken: 't', fetchImpl: single }).generate(60)).username).toBe('cf-user');

    const bare = vi.fn().mockResolvedValue(jsonResponse({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] }));
    await expect(createCloudflareTurnProvider({ keyId: 'k', apiToken: 't', fetchImpl: bare }).generate(60)).rejects.toThrow();
  });

  it('fails on http errors without leaking the token', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ error: 'nope' }, 500));
    const provider = createCloudflareTurnProvider({ keyId: 'k', apiToken: 'super-secret-token', fetchImpl });

    const error = await provider.generate(60).catch((err: unknown) => err as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('super-secret-token');
  });

  it('revokes a username on the revoke endpoint', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({}));
    const provider = createCloudflareTurnProvider({ keyId: 'k', apiToken: 't', fetchImpl });

    await provider.revoke('user/1');

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://rtc.live.cloudflare.com/v1/turn/keys/k/credentials/user%2F1/revoke');
    expect(init.method).toBe('POST');

    fetchImpl.mockResolvedValue(jsonResponse({}, 502));
    await expect(provider.revoke('x')).rejects.toThrow();
  });

  it('treats a credential Cloudflare no longer knows as already revoked', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({}, 404));
    const provider = createCloudflareTurnProvider({ keyId: 'k', apiToken: 't', fetchImpl });

    await expect(provider.revoke('expired-user')).resolves.toBeUndefined();
  });

  it('keeps servers on other ports and drops empty entries', () => {
    expect(stripPort53([{ urls: ['turn:a:53'] }, { urls: ['turn:a:5349', 'turn:a:53?transport=udp'], username: 'u', credential: 'c' }])).toEqual([
      { urls: ['turn:a:5349'], username: 'u', credential: 'c' },
    ]);
    expect(stripPort53([{ urls: ['turn:a:530'] }, { urls: ['turn:a:153?transport=tcp'] }])).toHaveLength(2);
  });
});

describe('turn credential abuse limits', () => {
  it('caps how many relay credentials one user can obtain per day across many calls', () => {
    let now = 0;
    const limiter = new CallRateLimiter(() => now);
    let granted = 0;
    for (let call = 0; call < 200; call += 1) {
      now += 1_000;
      if (limiter.tryIceServers(`c${call}`, 'u')) {
        granted += 1;
      }
    }
    expect(granted).toBe(100);
    expect(limiter.tryIceServers('fresh', 'other')).toBe(true);
    now += 24 * 60 * 60 * 1000;
    expect(limiter.tryIceServers('later', 'u')).toBe(true);
  });
});

describe('turn credentials for long healthy calls', () => {
  it('keeps refreshing credentials on a call far longer than the old cap while still capping bursts', () => {
    let now = 0;
    const limiter = new CallRateLimiter(() => now);
    for (let i = 0; i < 30; i += 1) {
      expect(limiter.tryIceServers('c', 'u')).toBe(true);
      now += 40 * 60 * 1000;
    }

    const burst = new CallRateLimiter(() => now);
    let granted = 0;
    for (let i = 0; i < 20; i += 1) {
      now += 2_000;
      if (burst.tryIceServers('d', 'u')) {
        granted += 1;
      }
    }
    expect(granted).toBe(4);
  });
});

describe('turn credential lifetime', () => {
  it('lasts one hour and the refresh cap covers a call that lasts the whole day', () => {
    expect(TURN_TTL_SECONDS).toBe(3_600);
    const refreshes = Math.floor((24 * 60 * 60 * 1000) / (40 * 60 * 1000));
    let now = 0;
    const limiter = new CallRateLimiter(() => now);
    expect(limiter.tryIceServers('c', 'u')).toBe(true);
    for (let i = 0; i < refreshes; i += 1) {
      now += 40 * 60 * 1000;
      expect(limiter.tryIceServers('c', 'u')).toBe(true);
    }
  });
});

describe('ice servers bypass after a transfer', () => {
  it('lets only the device that received the call skip the cooldown once', () => {
    const limiter = new CallRateLimiter(() => 1_000);
    expect(limiter.tryIceServers('c', 'u', 'old')).toBe(true);
    expect(limiter.tryIceServers('c', 'u', 'new')).toBe(false);
    limiter.allowNextIceServers('c', 'u', 'new');
    expect(limiter.tryIceServers('c', 'u', 'old')).toBe(false);
    expect(limiter.tryIceServers('c', 'u', 'new')).toBe(true);
    expect(limiter.tryIceServers('c', 'u', 'new')).toBe(false);
  });

  it('lets a takeover skip an empty bucket but never the daily cap', () => {
    let now = 0;
    const limiter = new CallRateLimiter(() => now);
    for (let i = 0; i < 4; i += 1) {
      expect(limiter.tryIceServers('c', 'u', 'old')).toBe(true);
      now += 2_000;
    }
    expect(limiter.tryIceServers('c', 'u', 'old')).toBe(false);
    limiter.allowNextIceServers('c', 'u', 'new');
    expect(limiter.tryIceServers('c', 'u', 'new')).toBe(true);

    for (let call = 0; call < 200; call += 1) {
      now += 1_000;
      limiter.tryIceServers(`d${call}`, 'u');
    }
    limiter.allowNextIceServers('c', 'u', 'newest');
    expect(limiter.tryIceServers('c', 'u', 'newest')).toBe(false);
  });
});

describe('held turn credentials', () => {
  const credential = (username: string) => ({ username, iceServers: [{ urls: ['turn:turn.cloudflare.com:3478'], username, credential: 'secret' }] });

  it('offers a held credential again only while it outlives the next client refresh', () => {
    const store = new TurnCredentialStore<string>((owner) => owner);
    const expiresAtMs = TURN_TTL_SECONDS * 1000;
    store.hold('a', credential('u1'), expiresAtMs);
    expect(store.reusable('a', 0)?.credential.username).toBe('u1');
    expect(store.reusable('a', expiresAtMs - CREDENTIAL_REUSE_MIN_REMAINING_MS)?.expiresAtMs).toBe(expiresAtMs);
    expect(store.reusable('a', expiresAtMs - CREDENTIAL_REUSE_MIN_REMAINING_MS + 1)).toBeNull();
    expect(store.reusable('b', 0)).toBeNull();
    store.forget('a');
    expect(store.reusable('a', 0)).toBeNull();
  });

  it('hands retired usernames back only after the grace period and drops them when the owner is forgotten', () => {
    const store = new TurnCredentialStore<{ id: string }>((owner) => owner.id);
    store.retire({ id: 'a' }, ['old-a'], 0);
    store.retire({ id: 'b' }, ['old-b'], 0);
    store.retire({ id: 'c' }, [], 0);
    expect(store.takeDue(RETIRED_CREDENTIAL_GRACE_MS - 1)).toEqual([]);
    store.forget({ id: 'b' });
    expect(store.takeDue(RETIRED_CREDENTIAL_GRACE_MS)).toEqual([{ owner: { id: 'a' }, usernames: ['old-a'] }]);
    expect(store.takeDue(RETIRED_CREDENTIAL_GRACE_MS * 2)).toEqual([]);
  });

  it('revokes only retired usernames still stored and keeps the ones whose revocation failed', async () => {
    const revoke = vi.fn((username: string) => (username === 'stuck' ? Promise.reject(new Error('down')) : Promise.resolve()));
    const provider = { generate: vi.fn(), revoke };
    expect(await revokeRetiredUsernames(provider, 'new,old,stuck', ['old', 'stuck', 'gone'])).toEqual(['new', 'stuck']);
    expect(revoke.mock.calls.map(([username]) => username)).toEqual(['old', 'stuck']);
    expect(await revokeRetiredUsernames(provider, 'new', ['old'])).toBeNull();
  });
});
