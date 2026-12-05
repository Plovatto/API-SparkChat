import { logger } from '../../config/logger.js';
import { ANALYTICS_LAG_MS, exceedsUserLimits, RELAY_PEAK_BYTES_PER_SECOND, userLimitWindows, type CallBudget } from '../calls/index.js';
import type { QuotaLevel, RealtimeQuota } from '../realtime-quota/index.js';
import type { GroupDegrade, ParticipantLease } from './group-call.types.js';

export const SFU_LEASE_MS = 300_000;
export const SFU_RENEW_BEFORE_EXPIRY_MS = 60_000;
export const SFU_CLOSE_GRACE_MS = 120_000;
export const SFU_CLOSE_BLOCK_MS = 15 * 60_000;
export const AUDIO_PULL_PEAK_BYTES_PER_SECOND = 80_000;
export const VIDEO_PULL_PEAK_BYTES_PER_SECOND = RELAY_PEAK_BYTES_PER_SECOND;

export interface LeaseCoverage {
  audio: number;
  video: number;
}

export interface LeaseWindow {
  coverage: LeaseCoverage;
  coveredUntil: number;
}

export type LeasePurpose = 'open' | 'join' | 'renew' | 'top-up';

export type AdmissionPurpose = Extract<LeasePurpose, 'open' | 'join'>;

export interface LeaseRequest {
  userId: string;
  previous: LeaseWindow | null;
  next: LeaseWindow;
  purpose: LeasePurpose;
}

export interface SfuUsageSource {
  sfuSecondsForUser(userId: string, fromIso: string, toIso: string): Promise<number>;
  hasOverdueCloses(beforeMs: number, sinceMs?: number): Promise<boolean>;
}

const DEGRADE_BY_LEVEL: Record<QuotaLevel, GroupDegrade> = {
  normal: 'none',
  'low-video': 'video-low',
  'high-usage': 'video-low',
  'no-new-calls': 'video-low',
  exhausted: 'video-low',
};

const NO_COVERAGE: LeaseCoverage = { audio: 0, video: 0 };

export function degradeFor(level: QuotaLevel): GroupDegrade {
  return DEGRADE_BY_LEVEL[level];
}

export function videoAllowed(level: QuotaLevel): boolean {
  return level !== 'exhausted';
}

export function coverageFor(activeParticipants: number, level: QuotaLevel): LeaseCoverage {
  const others = Math.max(0, activeParticipants - 1);
  const screenAudio = others > 0 && videoAllowed(level) ? 1 : 0;
  return { audio: others + screenAudio, video: videoAllowed(level) ? others + 1 : 0 };
}

export function leaseBytes(coverage: LeaseCoverage, durationMs: number): number {
  const bytesPerSecond = coverage.audio * AUDIO_PULL_PEAK_BYTES_PER_SECOND + coverage.video * VIDEO_PULL_PEAK_BYTES_PER_SECOND;
  return Math.ceil((bytesPerSecond * durationMs) / 1000);
}

export function nextLeaseWindow(coverage: LeaseCoverage, nowMs: number): LeaseWindow {
  return { coverage, coveredUntil: nowMs + SFU_LEASE_MS + SFU_CLOSE_GRACE_MS };
}

export function commitmentBytes(previous: LeaseWindow | null, next: LeaseWindow, nowMs: number): number {
  const covered = previous ?? { coverage: NO_COVERAGE, coveredUntil: nowMs };
  const added = {
    audio: Math.max(0, next.coverage.audio - covered.coverage.audio),
    video: Math.max(0, next.coverage.video - covered.coverage.video),
  };
  return leaseBytes(added, covered.coveredUntil - nowMs) + leaseBytes(next.coverage, next.coveredUntil - covered.coveredUntil);
}

export interface LeasePlan {
  request: Omit<LeaseRequest, 'userId'>;
  lease: ParticipantLease;
}

export function planLease(current: ParticipantLease | null, coverage: LeaseCoverage, purpose: AdmissionPurpose, nowMs: number): LeasePlan | null {
  if (!current || current.expiresAtMs <= nowMs) {
    const next = nextLeaseWindow(coverage, nowMs);
    return { request: { previous: null, next, purpose }, lease: { window: next, expiresAtMs: nowMs + SFU_LEASE_MS } };
  }
  const previous = current.window;
  const grown = { audio: Math.max(previous.coverage.audio, coverage.audio), video: Math.max(previous.coverage.video, coverage.video) };
  if (grown.audio === previous.coverage.audio && grown.video === previous.coverage.video) {
    return null;
  }
  const next = { coverage: grown, coveredUntil: previous.coveredUntil };
  return { request: { previous, next, purpose: 'top-up' }, lease: { window: next, expiresAtMs: current.expiresAtMs } };
}

function extendsPrevious(previous: LeaseWindow | null, next: LeaseWindow, purpose: LeasePurpose): boolean {
  if (purpose === 'open' || purpose === 'join') {
    return true;
  }
  if (previous === null) {
    return false;
  }
  return purpose === 'top-up' ? next.coveredUntil === previous.coveredUntil : next.coveredUntil >= previous.coveredUntil;
}

type LeaseRefusal = 'not-an-extension' | 'user-limit' | 'budget-unhealthy' | 'budget-level' | 'overdue-closes' | 'quota';

export class SfuLeases {
  constructor(
    private readonly quota: RealtimeQuota,
    private readonly budget: CallBudget,
    private readonly usage: SfuUsageSource,
    private readonly now: () => number = Date.now,
  ) {}

  async grant(request: LeaseRequest): Promise<boolean> {
    const refusal = await this.refusalOf(request);
    if (refusal !== null) {
      logger.warn({ reason: refusal, purpose: request.purpose }, 'SFU lease refused');
    }
    return refusal === null;
  }

  private async refusalOf({ userId, previous, next, purpose }: LeaseRequest): Promise<LeaseRefusal | null> {
    if (!extendsPrevious(previous, next, purpose)) {
      return 'not-an-extension';
    }
    const current = this.now();
    if (await this.userLimitReached(userId, current)) {
      return 'user-limit';
    }
    if (purpose === 'open' || purpose === 'join') {
      const admission = await this.admission(purpose, current);
      if (admission !== null) {
        return admission;
      }
    }
    const ttlMs = next.coveredUntil - current + ANALYTICS_LAG_MS;
    const committed = await this.quota.commit(userId, commitmentBytes(previous, next, current), ttlMs, 'sfu', { renewal: purpose === 'renew' });
    return committed === null ? 'quota' : null;
  }

  recordTail(userId: string, coverage: LeaseCoverage): Promise<void> {
    return this.recordUnclosed(userId, coverage, SFU_CLOSE_GRACE_MS);
  }

  recordOverrun(userId: string, coverage: LeaseCoverage): Promise<void> {
    return this.recordUnclosed(userId, coverage, SFU_LEASE_MS);
  }

  private async userLimitReached(userId: string, current: number): Promise<boolean> {
    const { monthStartIso, dayStartIso, nowIso } = userLimitWindows(current);
    const monthSeconds = await this.usage.sfuSecondsForUser(userId, monthStartIso, nowIso);
    const daySeconds = await this.usage.sfuSecondsForUser(userId, dayStartIso, nowIso);
    return exceedsUserLimits(monthSeconds, daySeconds);
  }

  private async admission(purpose: AdmissionPurpose, current: number): Promise<LeaseRefusal | null> {
    const { healthy, exhausted, level } = await this.budget.snapshot();
    if (!healthy) {
      return 'budget-unhealthy';
    }
    if (exhausted || (purpose === 'open' && level === 'no-new-calls')) {
      return 'budget-level';
    }
    return (await this.usage.hasOverdueCloses(current - SFU_CLOSE_GRACE_MS, current - SFU_CLOSE_BLOCK_MS)) ? 'overdue-closes' : null;
  }

  private async recordUnclosed(userId: string, coverage: LeaseCoverage, durationMs: number): Promise<void> {
    await this.quota.record(userId, leaseBytes(coverage, durationMs), durationMs + ANALYTICS_LAG_MS, 'sfu');
    this.budget.invalidate();
  }
}
