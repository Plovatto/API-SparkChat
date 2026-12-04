import { logger } from '../../config/logger.js';
import { dayKey, HARD_STOP_BYTES, quotaLevel, windowStartDay, type CommitmentKind, type QuotaLevel } from './quota.policy.js';
import type { RealtimeCommitmentRepository } from './quota.repository.js';

const METER_INTERVAL_MS = 60_000;
const METER_MAX_AGE_MS = 10 * 60_000;
export const RENEWAL_METER_MAX_AGE_MS = 30 * 60_000;
export const MAX_LIVE_COMMITMENTS: Record<CommitmentKind, number> = { turn: 6, sfu: 16 };
export const MAX_LIVE_COMMITMENTS_PER_USER = MAX_LIVE_COMMITMENTS.turn;

export interface UsageMeter {
  measuredBytes(fromDay: string, toDay: string): Promise<number>;
}

export interface QuotaSnapshot {
  usedBytes: number;
  committedBytes: number;
  level: QuotaLevel;
  healthy: boolean;
  renewable: boolean;
}

export interface CommitOptions {
  renewal?: boolean;
}

export interface RealtimeQuotaOptions {
  now?: () => number;
  meter?: UsageMeter | undefined;
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export class RealtimeQuota {
  private readonly now: () => number;
  private readonly meter: UsageMeter | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private lastAttemptAt: number | null = null;
  private measurement: { bytes: number; at: number } | null = null;

  constructor(
    private readonly repository: RealtimeCommitmentRepository,
    options: RealtimeQuotaOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.meter = options.meter;
  }

  async snapshot(): Promise<QuotaSnapshot> {
    const current = this.now();
    await this.refreshMeasurement(current);
    const committedBytes = await this.repository.pendingBytes(this.settledBefore(current));
    const usedBytes = this.measurement?.bytes ?? 0;
    const meterAgeMs = this.measurement === null ? null : current - this.measurement.at;
    const healthy = meterAgeMs !== null && meterAgeMs <= METER_MAX_AGE_MS;
    const renewable = meterAgeMs !== null && meterAgeMs <= RENEWAL_METER_MAX_AGE_MS;
    return { usedBytes, committedBytes, level: quotaLevel(usedBytes), healthy, renewable };
  }

  commit(userId: string, bytes: number, ttlMs: number, kind: CommitmentKind = 'turn', options: CommitOptions = {}): Promise<string | null> {
    return this.exclusive(async () => {
      if (!isPositiveSafeInteger(bytes)) {
        return null;
      }
      const { usedBytes, committedBytes, healthy, renewable } = await this.snapshot();
      if (!(options.renewal ? renewable : healthy) || usedBytes + committedBytes + bytes > HARD_STOP_BYTES) {
        return null;
      }
      const current = this.now();
      if ((await this.repository.liveCount(userId, current, kind)) >= MAX_LIVE_COMMITMENTS[kind]) {
        return null;
      }
      return this.insert({ userId, bytes, kind }, current, ttlMs);
    });
  }

  record(userId: string, bytes: number, ttlMs: number, kind: CommitmentKind): Promise<string> {
    return this.exclusive(async () => {
      if (!isPositiveSafeInteger(bytes)) {
        throw new Error('Invalid realtime commitment bytes');
      }
      if (!isPositiveSafeInteger(ttlMs)) {
        throw new Error('Invalid realtime commitment ttl');
      }
      return this.insert({ userId, bytes, kind }, this.now(), ttlMs);
    });
  }

  release(id: string): Promise<void> {
    return this.repository.remove(id);
  }

  private insert(commitment: { userId: string; bytes: number; kind: CommitmentKind }, current: number, ttlMs: number): Promise<string> {
    return this.repository.add({ ...commitment, expiresAt: current + ttlMs }, this.settledBefore(current));
  }

  private settledBefore(current: number): number {
    return this.measurement ? Math.min(this.measurement.at, current) : 0;
  }

  private async refreshMeasurement(current: number): Promise<void> {
    if (!this.meter || (this.lastAttemptAt !== null && current - this.lastAttemptAt < METER_INTERVAL_MS)) {
      return;
    }
    this.lastAttemptAt = current;
    try {
      const bytes = await this.meter.measuredBytes(windowStartDay(current), dayKey(current));
      this.measurement = { bytes, at: current };
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : 'unknown' }, 'Realtime usage measurement failed');
    }
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
