import { logger } from '../../config/logger.js';
import { dayKey, HARD_STOP_BYTES, quotaLevel, windowStartDay, type QuotaLevel } from './quota.policy.js';
import type { RealtimeCommitmentRepository } from './quota.repository.js';

const METER_INTERVAL_MS = 60_000;
const METER_MAX_AGE_MS = 10 * 60_000;
export const MAX_LIVE_COMMITMENTS_PER_USER = 6;

export interface UsageMeter {
  measuredBytes(fromDay: string, toDay: string): Promise<number>;
}

export interface QuotaSnapshot {
  usedBytes: number;
  committedBytes: number;
  level: QuotaLevel;
  healthy: boolean;
}

export interface RealtimeQuotaOptions {
  now?: () => number;
  meter?: UsageMeter | undefined;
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
    const healthy = this.measurement !== null && current - this.measurement.at <= METER_MAX_AGE_MS;
    return { usedBytes, committedBytes, level: quotaLevel(usedBytes), healthy };
  }

  commit(userId: string, bytes: number, ttlMs: number): Promise<string | null> {
    return this.exclusive(async () => {
      if (!Number.isSafeInteger(bytes) || bytes <= 0) {
        return null;
      }
      const { usedBytes, committedBytes, healthy } = await this.snapshot();
      if (!healthy || usedBytes + committedBytes + bytes > HARD_STOP_BYTES) {
        return null;
      }
      const current = this.now();
      if ((await this.repository.liveCount(userId, current)) >= MAX_LIVE_COMMITMENTS_PER_USER) {
        return null;
      }
      return this.repository.add({ userId, bytes, expiresAt: current + ttlMs }, this.settledBefore(current));
    });
  }

  release(id: string): Promise<void> {
    return this.repository.remove(id);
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
