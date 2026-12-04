import { describe, expect, it, vi } from 'vitest';
import {
  createCloudflareUsageMeter,
  FREE_ALLOWANCE_BYTES,
  HARD_STOP_BYTES,
  MAX_LIVE_COMMITMENTS,
  MAX_LIVE_COMMITMENTS_PER_USER,
  quotaLevel,
  RealtimeCommitmentRepository,
  RealtimeQuota,
  RENEWAL_METER_MAX_AGE_MS,
  type UsageMeter,
} from '@/modules/realtime-quota/index.js';
import { createTestDb } from './support/create-test-db.js';
import { measuring } from './support/usage-meter.js';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const HOUR_MS = 3_600_000;
const GB = 1_000_000_000;
const USER = 'user-a';

const broken: UsageMeter = { measuredBytes: () => Promise.reject(new Error('down')) };

async function setup(options: { meter?: UsageMeter; now?: () => number } = { meter: measuring(0) }) {
  const db = await createTestDb();
  const now = options.now ?? (() => NOW);
  const build = () => new RealtimeQuota(new RealtimeCommitmentRepository(db), { now, meter: options.meter });
  return { quota: build(), restart: build };
}

describe('quota level', () => {
  it('keeps the free allowance at 1000 GB and stops at 900 GB', () => {
    expect(FREE_ALLOWANCE_BYTES).toBe(1000 * GB);
    expect(HARD_STOP_BYTES).toBe(900 * GB);
  });

  it.each([
    [0, 'normal'],
    [600 * GB - 1, 'normal'],
    [600 * GB, 'low-video'],
    [750 * GB, 'high-usage'],
    [850 * GB, 'no-new-calls'],
    [900 * GB, 'exhausted'],
    [2000 * GB, 'exhausted'],
  ])('%i bytes is %s', (bytes, level) => {
    expect(quotaLevel(bytes)).toBe(level);
  });
});

describe('commitments', () => {
  it('never lets measured usage plus commitments cross the hard stop', async () => {
    const { quota } = await setup({ meter: measuring(890 * GB) });
    expect(await quota.commit(USER, 10 * GB + 1, HOUR_MS)).toBeNull();
    expect(await quota.commit(USER, 10 * GB, HOUR_MS)).not.toBeNull();
    expect(await quota.commit(USER, 1, HOUR_MS)).toBeNull();
    expect(await quota.snapshot()).toMatchObject({ usedBytes: 890 * GB, committedBytes: 10 * GB });
  });

  it('grants only one of two concurrent commitments that fit once', async () => {
    const { quota } = await setup({ meter: measuring(890 * GB) });
    const results = await Promise.all([quota.commit(USER, 8 * GB, HOUR_MS), quota.commit(USER, 8 * GB, HOUR_MS)]);
    expect(results.filter((id) => id !== null)).toHaveLength(1);
  });

  it('counts a commitment until it expires', async () => {
    let current = NOW;
    const { quota } = await setup({ meter: measuring(0), now: () => current });
    await quota.commit(USER, 5 * GB, HOUR_MS);
    current += HOUR_MS - 1;
    expect((await quota.snapshot()).committedBytes).toBe(5 * GB);
    current += 60_001;
    expect((await quota.snapshot()).committedBytes).toBe(0);
  });

  it('keeps an expired commitment until a measurement taken after its expiry exists', async () => {
    let current = NOW;
    const measuredBytes = vi.fn<UsageMeter['measuredBytes']>().mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('down')).mockResolvedValue(0);
    const { quota } = await setup({ meter: { measuredBytes }, now: () => current });
    await quota.commit(USER, 5 * GB, HOUR_MS);
    current = NOW + HOUR_MS - 60_000;
    await quota.snapshot();
    current = NOW + HOUR_MS + 60_000;
    expect(await quota.snapshot()).toMatchObject({ healthy: true, committedBytes: 5 * GB });
    await quota.commit(USER, GB, HOUR_MS);
    expect((await quota.snapshot()).committedBytes).toBe(6 * GB);
    current += 60_000;
    expect((await quota.snapshot()).committedBytes).toBe(GB);
  });

  it('limits the live commitments of one user without affecting the others', async () => {
    let current = NOW;
    const { quota } = await setup({ meter: measuring(0), now: () => current });
    for (let index = 0; index < MAX_LIVE_COMMITMENTS_PER_USER; index += 1) {
      expect(await quota.commit(USER, GB, HOUR_MS)).not.toBeNull();
    }
    expect(await quota.commit(USER, GB, HOUR_MS)).toBeNull();
    expect(await quota.commit('user-b', GB, HOUR_MS)).not.toBeNull();
    current += HOUR_MS;
    expect(await quota.commit(USER, GB, HOUR_MS)).not.toBeNull();
  });

  it('caps sfu commitments separately from turn', async () => {
    const { quota } = await setup();
    expect(MAX_LIVE_COMMITMENTS).toEqual({ turn: 6, sfu: 16 });
    for (let index = 0; index < 6; index += 1) {
      expect(await quota.commit(USER, GB, HOUR_MS)).not.toBeNull();
    }
    expect(await quota.commit(USER, GB, HOUR_MS)).toBeNull();
    for (let index = 0; index < 16; index += 1) {
      expect(await quota.commit(USER, GB, HOUR_MS, 'sfu')).not.toBeNull();
    }
    expect(await quota.commit(USER, GB, HOUR_MS, 'sfu')).toBeNull();
  });

  it('frees a released commitment', async () => {
    const { quota } = await setup();
    const id = await quota.commit(USER, 5 * GB, HOUR_MS);
    await quota.release(id ?? '');
    expect((await quota.snapshot()).committedBytes).toBe(0);
  });

  it('keeps commitments after a restart', async () => {
    const { quota, restart } = await setup();
    await quota.commit(USER, 7 * GB, HOUR_MS);
    expect((await restart().snapshot()).committedBytes).toBe(7 * GB);
  });

  it.each([Number.NaN, -1, 0, 1.5, Number.POSITIVE_INFINITY])('refuses an invalid commitment of %s', async (bytes) => {
    const { quota } = await setup();
    expect(await quota.commit(USER, bytes, HOUR_MS)).toBeNull();
  });

  it('keeps working after a storage failure', async () => {
    const repository = new RealtimeCommitmentRepository(await createTestDb());
    vi.spyOn(repository, 'add').mockRejectedValueOnce(new Error('boom'));
    const quota = new RealtimeQuota(repository, { now: () => NOW, meter: measuring(0) });
    await expect(quota.commit(USER, GB, HOUR_MS)).rejects.toThrow('boom');
    expect(await quota.commit(USER, GB, HOUR_MS)).not.toBeNull();
  });
});

describe('recorded overrun', () => {
  it('records overrun bytes even past the hard stop and counts them', async () => {
    const { quota } = await setup({ meter: measuring(899 * GB) });
    await quota.record(USER, 5 * GB, HOUR_MS, 'sfu');
    expect((await quota.snapshot()).committedBytes).toBe(5 * GB);
    expect(await quota.commit(USER, 1, HOUR_MS, 'sfu')).toBeNull();
  });

  it('records past the live cap and without a working meter', async () => {
    const { quota } = await setup({ meter: broken });
    for (let index = 0; index <= MAX_LIVE_COMMITMENTS.sfu; index += 1) {
      await quota.record(USER, GB, HOUR_MS, 'sfu');
    }
    expect((await quota.snapshot()).committedBytes).toBe((MAX_LIVE_COMMITMENTS.sfu + 1) * GB);
  });

  it('is seen by a commitment requested at the same time', async () => {
    const { quota } = await setup({ meter: measuring(890 * GB) });
    const [, committed] = await Promise.all([quota.record(USER, 8 * GB, HOUR_MS, 'sfu'), quota.commit(USER, 8 * GB, HOUR_MS, 'sfu')]);
    expect(committed).toBeNull();
  });

  it.each([Number.NaN, -1, 0, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])('throws on an invalid record of %s', async (bytes) => {
    const { quota } = await setup();
    await expect(quota.record(USER, bytes, HOUR_MS, 'sfu')).rejects.toThrow('Invalid');
    expect((await quota.snapshot()).committedBytes).toBe(0);
  });

  it.each([Number.NaN, -1, 0, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])('throws on an invalid record ttl of %s', async (ttlMs) => {
    const { quota } = await setup();
    await expect(quota.record(USER, GB, ttlMs, 'sfu')).rejects.toThrow('Invalid realtime commitment ttl');
    expect((await quota.snapshot()).committedBytes).toBe(0);
  });

  it('keeps working after a storage failure', async () => {
    const repository = new RealtimeCommitmentRepository(await createTestDb());
    vi.spyOn(repository, 'add').mockRejectedValueOnce(new Error('boom'));
    const quota = new RealtimeQuota(repository, { now: () => NOW, meter: measuring(0) });
    await expect(quota.record(USER, GB, HOUR_MS, 'sfu')).rejects.toThrow('boom');
    await quota.record(USER, GB, HOUR_MS, 'sfu');
    expect((await quota.snapshot()).committedBytes).toBe(GB);
  });
});

describe('measured usage', () => {
  it('denies everything without a meter', async () => {
    const { quota } = await setup({});
    expect(await quota.snapshot()).toMatchObject({ healthy: false });
    expect(await quota.commit(USER, 1, HOUR_MS)).toBeNull();
  });

  it('denies everything when the meter never answered', async () => {
    const { quota } = await setup({ meter: broken });
    expect(await quota.snapshot()).toMatchObject({ healthy: false });
    expect(await quota.commit(USER, 1, HOUR_MS)).toBeNull();
  });

  it('trusts the last measurement for ten minutes only', async () => {
    let current = NOW;
    const measuredBytes = vi.fn<UsageMeter['measuredBytes']>().mockResolvedValueOnce(GB).mockRejectedValue(new Error('down'));
    const { quota } = await setup({ meter: { measuredBytes }, now: () => current });
    expect((await quota.snapshot()).healthy).toBe(true);
    current += 9 * 60_000;
    expect(await quota.snapshot()).toMatchObject({ healthy: true, usedBytes: GB });
    current += 2 * 60_000;
    expect((await quota.snapshot()).healthy).toBe(false);
  });

  it('lets renewals of admitted calls commit for thirty minutes of meter outage under the same hard stop', async () => {
    let current = NOW;
    const measuredBytes = vi.fn<UsageMeter['measuredBytes']>().mockResolvedValueOnce(890 * GB).mockRejectedValue(new Error('down'));
    const { quota } = await setup({ meter: { measuredBytes }, now: () => current });
    await quota.snapshot();
    current += RENEWAL_METER_MAX_AGE_MS;
    expect(await quota.snapshot()).toMatchObject({ healthy: false, renewable: true });
    expect(await quota.commit(USER, GB, HOUR_MS)).toBeNull();
    expect(await quota.commit(USER, 10 * GB + 1, HOUR_MS, 'turn', { renewal: true })).toBeNull();
    expect(await quota.commit(USER, 10 * GB, HOUR_MS, 'turn', { renewal: true })).not.toBeNull();
    expect(await quota.commit(USER, 1, HOUR_MS, 'sfu', { renewal: true })).toBeNull();
    current += 60_000;
    expect(await quota.snapshot()).toMatchObject({ renewable: false });
    expect(await quota.commit('user-b', 1, HOUR_MS, 'turn', { renewal: true })).toBeNull();
  });

  it('asks the meter for the last 31 calendar days at most once a minute', async () => {
    const measuredBytes = vi.fn<UsageMeter['measuredBytes']>().mockResolvedValue(0);
    const { quota } = await setup({ meter: { measuredBytes } });
    await quota.snapshot();
    await quota.commit(USER, 1, HOUR_MS);
    expect(measuredBytes).toHaveBeenCalledTimes(1);
    expect(measuredBytes).toHaveBeenCalledWith('2026-10-31', '2026-11-30');
  });
});

describe('Cloudflare usage meter', () => {
  const respond = (body: unknown, status = 200) => vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status })));
  const accountId = 'a'.repeat(32);
  const answer = (turn: unknown[], sfu: unknown[] = []) => ({
    data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: turn, callsUsageAdaptiveGroups: sfu }] } },
    errors: null,
  });

  function meterWith(fetchImpl: ReturnType<typeof respond>) {
    return createCloudflareUsageMeter({ accountId, apiToken: 'token', fetchImpl });
  }

  it('adds the TURN and SFU totals of the window, which share one allowance', async () => {
    const fetchImpl = respond(answer([{ sum: { egressBytes: 12 } }], [{ sum: { egressBytes: 30 } }]));
    expect(await meterWith(fetchImpl).measuredBytes('2026-10-31', '2026-11-30')).toBe(42);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.cloudflare.com/client/v4/graphql');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer token' });
    expect(init.body).toContain('2026-10-31');
    expect(init.body).toContain('callsTurnUsageAdaptiveGroups');
    expect(init.body).toContain('callsUsageAdaptiveGroups');
    expect(init.body).not.toContain('dimensions');
  });

  it('reads an empty result as zero', async () => {
    expect(await meterWith(respond(answer([]))).measuredBytes('2026-10-31', '2026-11-30')).toBe(0);
  });

  it.each([
    ['an error status', {}, 500],
    ['a GraphQL error', { data: null, errors: [{ message: 'nope' }] }, 200],
    ['no account', { data: { viewer: { accounts: [] } }, errors: null }, 200],
    ['an unexpected shape', { data: {} }, 200],
    ['a missing SFU total', { data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: [] }] } }, errors: null }, 200],
  ])('rejects on %s', async (_label, body, status) => {
    await expect(meterWith(respond(body, status)).measuredBytes('2026-10-31', '2026-11-30')).rejects.toThrow();
  });

  it('refuses a malformed account id', () => {
    expect(() => createCloudflareUsageMeter({ accountId: 'x") {', apiToken: 'token' })).toThrow();
  });
});
