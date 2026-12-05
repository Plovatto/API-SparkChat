import { describe, expect, it, vi } from 'vitest';
import { ANALYTICS_LAG_MS, CallBudget, userLimitWindows } from '@/modules/calls/index.js';
import {
  AUDIO_PULL_PEAK_BYTES_PER_SECOND,
  commitmentBytes,
  coverageFor,
  degradeFor,
  leaseBytes,
  nextLeaseWindow,
  planLease,
  SFU_CLOSE_BLOCK_MS,
  SFU_CLOSE_GRACE_MS,
  SFU_LEASE_MS,
  SFU_RENEW_BEFORE_EXPIRY_MS,
  SfuLeases,
  VIDEO_PULL_PEAK_BYTES_PER_SECOND,
  videoAllowed,
  type LeasePurpose,
  type LeaseWindow,
  type SfuUsageSource,
} from '@/modules/group-calls/sfu-lease.js';
import { RealtimeCommitmentRepository, RealtimeQuota, type QuotaLevel } from '@/modules/realtime-quota/index.js';
import { createTestDb } from './support/create-test-db.js';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const GB = 1_000_000_000;
const USER = 'user-a';
const RENEW_AFTER_MS = SFU_LEASE_MS - SFU_RENEW_BEFORE_EXPIRY_MS;

async function harness() {
  const clock = { now: NOW };
  const meter = { bytes: 0, down: false };
  const sfu = { monthSeconds: 0, daySeconds: 0, overdue: false };
  const repository = new RealtimeCommitmentRepository(await createTestDb());
  const quota = new RealtimeQuota(repository, {
    now: () => clock.now,
    meter: { measuredBytes: () => (meter.down ? Promise.reject(new Error('down')) : Promise.resolve(meter.bytes)) },
  });
  const budget = new CallBudget(quota, () => clock.now);
  const usage = {
    sfuSecondsForUser: vi.fn<SfuUsageSource['sfuSecondsForUser']>((_userId, fromIso) =>
      Promise.resolve(fromIso === userLimitWindows(clock.now).monthStartIso ? sfu.monthSeconds : sfu.daySeconds),
    ),
    hasOverdueCloses: vi.fn<SfuUsageSource['hasOverdueCloses']>(() => Promise.resolve(sfu.overdue)),
  };
  const leases = new SfuLeases(quota, budget, usage, () => clock.now);

  function meterAt(bytes: number): void {
    meter.bytes = bytes;
    meter.down = false;
    clock.now += MINUTE_MS;
  }

  function staleMeter(): void {
    meter.down = true;
    clock.now += 11 * MINUTE_MS;
  }

  function firstLease(purpose: LeasePurpose) {
    return { userId: USER, previous: null, next: nextLeaseWindow(coverageFor(3, 'normal'), clock.now), purpose };
  }

  function renewal() {
    const previous = nextLeaseWindow(coverageFor(3, 'normal'), clock.now - RENEW_AFTER_MS);
    return { userId: USER, previous, next: nextLeaseWindow(previous.coverage, clock.now), purpose: 'renew' as const };
  }

  function topUp() {
    const previous = nextLeaseWindow(coverageFor(3, 'normal'), clock.now - MINUTE_MS);
    const next = { coverage: coverageFor(4, 'normal'), coveredUntil: previous.coveredUntil };
    return { userId: USER, previous, next, purpose: 'top-up' as const };
  }

  return { clock, meter, sfu, repository, quota, budget, usage, leases, meterAt, staleMeter, firstLease, renewal, topUp };
}

async function simulateCall(plan: { hours: number; joinsInFirstMinutes: number; transfersAt: number[] }) {
  const h = await harness();
  const members: { userId: string; window: LeaseWindow; renewAt: number }[] = [];
  const result = { refused: 0, maxLive: 0, participants: 0 };

  async function track(userId: string): Promise<void> {
    result.maxLive = Math.max(result.maxLive, await h.repository.liveCount(userId, h.clock.now, 'sfu'));
  }

  async function grant(userId: string, previous: LeaseWindow | null, next: LeaseWindow, purpose: LeasePurpose): Promise<void> {
    if (!(await h.leases.grant({ userId, previous, next, purpose }))) {
      result.refused += 1;
    }
    await track(userId);
  }

  async function enter(userId: string, activeCount: number, purpose: LeasePurpose) {
    const window = nextLeaseWindow(coverageFor(activeCount, 'normal'), h.clock.now);
    await grant(userId, null, window, purpose);
    return { userId, window, renewAt: h.clock.now + RENEW_AFTER_MS };
  }

  for (let elapsed = 0; elapsed <= plan.hours * HOUR_MS; elapsed += MINUTE_MS) {
    h.clock.now = NOW + elapsed;
    h.sfu.daySeconds = elapsed / 1000;
    h.sfu.monthSeconds = elapsed / 1000;

    for (const member of members.filter(({ renewAt }) => h.clock.now >= renewAt)) {
      const next = nextLeaseWindow(coverageFor(members.length, 'normal'), h.clock.now);
      await grant(member.userId, member.window, next, 'renew');
      member.window = next;
      member.renewAt = h.clock.now + RENEW_AFTER_MS;
    }

    if (members.length <= plan.joinsInFirstMinutes) {
      const joiner = await enter(`user-${members.length}`, members.length + 1, members.length === 0 ? 'open' : 'join');
      for (const member of members) {
        const next = { coverage: joiner.window.coverage, coveredUntil: member.window.coveredUntil };
        await grant(member.userId, member.window, next, 'top-up');
        member.window = next;
      }
      members.push(joiner);
    }

    const transferred = members[0];
    if (transferred && plan.transfersAt.includes(elapsed)) {
      await h.leases.recordTail(transferred.userId, transferred.window.coverage);
      await track(transferred.userId);
      members[0] = await enter(transferred.userId, members.length, 'join');
    }
  }

  result.participants = members.length;
  return result;
}

describe('sfu lease sizing', () => {
  it('uses the agreed lease times and pull peaks', () => {
    expect([SFU_LEASE_MS, SFU_RENEW_BEFORE_EXPIRY_MS, SFU_CLOSE_GRACE_MS]).toEqual([300_000, 60_000, 120_000]);
    expect([AUDIO_PULL_PEAK_BYTES_PER_SECOND, VIDEO_PULL_PEAK_BYTES_PER_SECOND]).toEqual([80_000, 1_000_000]);
  });

  it('reserves an audio pull above the opus maximum sent in 10 ms packets with IPv6, UDP, RTP, extension and SRTP headers', () => {
    const opusMaxBytesPerSecond = 510_000 / 8;
    const headerBytesPerSecond = 100 * (40 + 8 + 12 + 16 + 10);
    expect(opusMaxBytesPerSecond + headerBytesPerSecond).toBeLessThanOrEqual(AUDIO_PULL_PEAK_BYTES_PER_SECOND);
  });

  it('sizes an 8-person video lease honestly', () => {
    const c = coverageFor(8, 'normal');
    expect(c).toEqual({ audio: 8, video: 8 });
    expect(commitmentBytes(null, nextLeaseWindow(c, 0), 0)).toBe(3_628_800_000);
  });

  it('reserves one audio pull for the screen share audio next to the screen video, only with someone to pull from', () => {
    expect(coverageFor(2, 'normal')).toEqual({ audio: 2, video: 2 });
    expect(coverageFor(1, 'normal')).toEqual({ audio: 0, video: 1 });
  });

  it('covers the lease and the close grace', () => {
    expect(nextLeaseWindow({ audio: 1, video: 2 }, 1_000)).toEqual({ coverage: { audio: 1, video: 2 }, coveredUntil: 421_000 });
  });

  it('rounds partial bytes up', () => {
    expect(leaseBytes({ audio: 1, video: 0 }, 0.001)).toBe(1);
  });

  it('charges a renewal only for the extension', () => {
    const first = nextLeaseWindow(coverageFor(8, 'normal'), 0);
    expect(commitmentBytes(first, nextLeaseWindow(first.coverage, 240_000), 240_000)).toBe(2_073_600_000);
  });

  it('charges a top-up for the added coverage until the current window ends', () => {
    const first = nextLeaseWindow(coverageFor(3, 'normal'), 0);
    expect(commitmentBytes(first, { coverage: coverageFor(4, 'normal'), coveredUntil: first.coveredUntil }, 60_000)).toBe(Math.ceil(1_080_000 * 360));
  });

  it('never credits coverage that shrinks', () => {
    const first = nextLeaseWindow(coverageFor(8, 'normal'), 0);
    const next = nextLeaseWindow(coverageFor(3, 'high-usage'), 240_000);
    expect(commitmentBytes(first, next, 240_000)).toBe(leaseBytes(next.coverage, 240_000));
  });

  it.each<[QuotaLevel]>([['high-usage'], ['no-new-calls']])('keeps video in the coverage at %s', (level) => {
    expect(coverageFor(8, level)).toEqual({ audio: 8, video: 8 });
  });

  it('covers no video and no screen audio once exhausted', () => {
    expect(coverageFor(8, 'exhausted')).toEqual({ audio: 7, video: 0 });
  });

  it('never goes below zero pulls', () => {
    expect(coverageFor(0, 'normal')).toEqual({ audio: 0, video: 1 });
    expect(coverageFor(0, 'exhausted')).toEqual({ audio: 0, video: 0 });
  });

  it.each<[QuotaLevel, boolean, string]>([
    ['normal', true, 'none'],
    ['low-video', true, 'video-low'],
    ['high-usage', true, 'video-low'],
    ['no-new-calls', true, 'video-low'],
    ['exhausted', false, 'video-low'],
  ])('at %s allows video: %s and degrades to %s', (level, video, degrade) => {
    expect(videoAllowed(level)).toBe(video);
    expect(degradeFor(level)).toBe(degrade);
  });
});

describe('lease plans', () => {
  const window = nextLeaseWindow({ audio: 2, video: 3 }, NOW);
  const current = { window, expiresAtMs: NOW + SFU_LEASE_MS };

  it('opens a fresh window for a participant without a live lease', () => {
    const fresh = { request: { previous: null, next: nextLeaseWindow({ audio: 2, video: 3 }, NOW), purpose: 'open' }, lease: { window, expiresAtMs: NOW + SFU_LEASE_MS } };
    expect(planLease(null, { audio: 2, video: 3 }, 'open', NOW)).toEqual(fresh);
    const later = NOW + SFU_LEASE_MS;
    expect(planLease(current, { audio: 2, video: 3 }, 'join', later)).toEqual({
      request: { previous: null, next: nextLeaseWindow({ audio: 2, video: 3 }, later), purpose: 'join' },
      lease: { window: nextLeaseWindow({ audio: 2, video: 3 }, later), expiresAtMs: later + SFU_LEASE_MS },
    });
  });

  it('tops up only the grown coverage and keeps the window end and expiry', () => {
    const grown = { coverage: { audio: 3, video: 3 }, coveredUntil: window.coveredUntil };
    expect(planLease(current, { audio: 3, video: 0 }, 'join', NOW + MINUTE_MS)).toEqual({
      request: { previous: window, next: grown, purpose: 'top-up' },
      lease: { window: grown, expiresAtMs: current.expiresAtMs },
    });
  });

  it('plans nothing when the coverage does not grow', () => {
    expect(planLease(current, { audio: 2, video: 3 }, 'join', NOW + MINUTE_MS)).toBeNull();
    expect(planLease(current, { audio: 1, video: 0 }, 'join', NOW + MINUTE_MS)).toBeNull();
  });
});

describe('sfu leases', () => {
  it('commits the sized bytes to the participant until the analytics could have seen them', async () => {
    const { leases, quota, firstLease } = await harness();
    const commit = vi.spyOn(quota, 'commit');
    const request = firstLease('open');
    expect(await leases.grant(request)).toBe(true);
    expect(commit).toHaveBeenCalledExactlyOnceWith(USER, commitmentBytes(null, request.next, NOW), SFU_LEASE_MS + SFU_CLOSE_GRACE_MS + ANALYTICS_LAG_MS, 'sfu', { renewal: false });
  });

  it('refuses a join on a stale meter or an overdue close, with open refused at 85%, but still renews', async () => {
    const { leases, sfu, usage, clock, meterAt, staleMeter, firstLease, renewal, topUp } = await harness();
    staleMeter();
    expect(await leases.grant(firstLease('join'))).toBe(false);
    meterAt(860 * GB);
    expect(await leases.grant(firstLease('open'))).toBe(false);
    expect(await leases.grant(firstLease('join'))).toBe(true);
    expect(await leases.grant(renewal())).toBe(true);
    sfu.overdue = true;
    meterAt(0);
    expect(await leases.grant(firstLease('join'))).toBe(false);
    expect(usage.hasOverdueCloses).toHaveBeenLastCalledWith(clock.now - SFU_CLOSE_GRACE_MS, clock.now - SFU_CLOSE_BLOCK_MS);
    expect(await leases.grant(firstLease('open'))).toBe(false);
    expect(await leases.grant(renewal())).toBe(true);
    expect(await leases.grant(topUp())).toBe(true);
  });

  it('refuses everything once the meter reaches the hard stop, committing nothing', async () => {
    const { leases, quota, meterAt, firstLease, renewal, topUp } = await harness();
    meterAt(900 * GB);
    for (const request of [firstLease('open'), firstLease('join'), renewal(), topUp()]) {
      expect(await leases.grant(request)).toBe(false);
    }
    expect((await quota.snapshot()).committedBytes).toBe(0);
  });

  it('refuses a renewal that the meter can no longer vouch for', async () => {
    const { leases, quota, staleMeter, renewal } = await harness();
    staleMeter();
    expect(await leases.grant(renewal())).toBe(false);
    expect((await quota.snapshot()).committedBytes).toBe(0);
  });

  it('keeps renewing live sfu leases through thirty minutes of meter outage but admits nobody new', async () => {
    const { leases, quota, clock, meter, meterAt, firstLease, renewal, topUp } = await harness();
    meterAt(0);
    await quota.snapshot();
    const measuredAt = clock.now;
    meter.down = true;
    clock.now = measuredAt + 30 * MINUTE_MS;
    expect(await leases.grant(firstLease('join'))).toBe(false);
    expect(await leases.grant(topUp())).toBe(false);
    expect(await leases.grant(renewal())).toBe(true);
    clock.now += 1;
    expect(await leases.grant(renewal())).toBe(false);
  });

  it('refuses a top-up of a window that already ended', async () => {
    const { leases, quota, clock, topUp } = await harness();
    const request = topUp();
    clock.now = request.next.coveredUntil + 1;
    expect(await leases.grant(request)).toBe(false);
    expect((await quota.snapshot()).committedBytes).toBe(0);
  });

  it('refuses a renewal or top-up without a previous window, a top-up that moves the window end and a renewal that shortens it', async () => {
    const { leases, quota, renewal, topUp } = await harness();
    const renew = renewal();
    const grow = topUp();
    const malformed = [
      { ...renew, previous: null },
      { ...grow, previous: null },
      { ...grow, next: { ...grow.next, coveredUntil: grow.next.coveredUntil + 1 } },
      { ...grow, next: { ...grow.next, coveredUntil: grow.next.coveredUntil - 1 } },
      { ...renew, next: { ...renew.next, coveredUntil: renew.previous.coveredUntil - 1 } },
    ];
    for (const request of malformed) {
      expect(await leases.grant(request)).toBe(false);
    }
    expect((await quota.snapshot()).committedBytes).toBe(0);
    expect(await leases.grant({ ...renew, next: { ...renew.next, coveredUntil: renew.previous.coveredUntil } })).toBe(false);
    expect(await leases.grant(grow)).toBe(true);
  });

  it.each([
    ['6 h of sfu in a day', 0, 6 * 3600],
    ['20 h of sfu in a month', 20 * 3600, 0],
  ])('refuses after %s', async (_label, monthSeconds, daySeconds) => {
    const { leases, quota, sfu, firstLease, renewal, topUp } = await harness();
    sfu.monthSeconds = monthSeconds;
    sfu.daySeconds = daySeconds;
    for (const request of [firstLease('open'), firstLease('join'), renewal(), topUp()]) {
      expect(await leases.grant(request)).toBe(false);
    }
    expect((await quota.snapshot()).committedBytes).toBe(0);
  });

  it('asks for the sfu time of the participant in the calendar month and the last 24 hours', async () => {
    const { leases, usage, sfu, renewal } = await harness();
    sfu.monthSeconds = 20 * 3600 - 1;
    sfu.daySeconds = 6 * 3600 - 1;
    expect(await leases.grant(renewal())).toBe(true);
    const { monthStartIso, dayStartIso, nowIso } = userLimitWindows(NOW);
    expect(usage.sfuSecondsForUser.mock.calls).toEqual([
      [USER, monthStartIso, nowIso],
      [USER, dayStartIso, nowIso],
    ]);
  });

  it.each([
    ['recordTail', SFU_CLOSE_GRACE_MS],
    ['recordOverrun', SFU_LEASE_MS],
  ] as const)('%s records the coverage even past the hard stop', async (method, durationMs) => {
    const { leases, quota, meterAt } = await harness();
    meterAt(900 * GB);
    const record = vi.spyOn(quota, 'record');
    const coverage = coverageFor(8, 'normal');
    await leases[method](USER, coverage);
    expect(record).toHaveBeenCalledExactlyOnceWith(USER, leaseBytes(coverage, durationMs), durationMs + ANALYTICS_LAG_MS, 'sfu');
    expect((await quota.snapshot()).committedBytes).toBe(leaseBytes(coverage, durationMs));
  });

  it.each(['recordTail', 'recordOverrun'] as const)('%s drops the cached budget snapshot', async (method) => {
    const { leases, budget, quota, clock, meter } = await harness();
    await quota.snapshot();
    clock.now += 45_000;
    expect(await budget.snapshot()).toMatchObject({ level: 'normal' });
    meter.bytes = 860 * GB;
    clock.now += 20_000;
    expect(await budget.snapshot()).toMatchObject({ level: 'normal' });
    await leases[method](USER, coverageFor(3, 'normal'));
    expect(await budget.snapshot()).toMatchObject({ level: 'no-new-calls' });
  });

  it('never exceeds the sfu cap in a 4 h 8-person call with 7 early joins and a transfer', async () => {
    const result = await simulateCall({ hours: 4, joinsInFirstMinutes: 7, transfersAt: [3_600_000] });
    expect(result.participants).toBe(8);
    expect(result.refused).toBe(0);
    expect(result.maxLive).toBeGreaterThan(6);
    expect(result.maxLive).toBeLessThanOrEqual(16);
  });

  it('never releases an sfu commitment', () => {
    expect(Object.getOwnPropertyNames(SfuLeases.prototype)).not.toContain('release');
  });
});
