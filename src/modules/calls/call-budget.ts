import type { CommitOptions, QuotaLevel, RealtimeQuota } from '../realtime-quota/index.js';
import { TURN_TTL_SECONDS, type CallDegrade, type CallRecord, type CallRole } from './call.types.js';

export const BITRATE_CEILING_BYTES_PER_SECOND = 1_500_000 / 8;
export const RELAY_PEAK_BYTES_PER_SECOND = 8_000_000 / 8;
export const RELAY_CREDENTIAL_BYTES = TURN_TTL_SECONDS * RELAY_PEAK_BYTES_PER_SECOND;
export const ANALYTICS_LAG_MS = 15 * 60_000;
export const RELAY_COMMITMENT_MS = TURN_TTL_SECONDS * 1000 + ANALYTICS_LAG_MS;
const SNAPSHOT_TTL_MS = 30_000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const MONTHLY_MEDIA_SECONDS_PER_USER = 20 * 3600;
export const DAILY_MEDIA_SECONDS_PER_USER = 6 * 3600;

const DEGRADE_BY_LEVEL: Record<QuotaLevel, CallDegrade> = {
  normal: 'none',
  'low-video': 'video-360',
  'high-usage': 'video-360',
  'no-new-calls': 'video-360',
  exhausted: 'video-360',
};

export interface BudgetSnapshot {
  degrade: CallDegrade;
  relayAvailable: boolean;
  renewalAvailable: boolean;
  exhausted: boolean;
  usedBytes: number;
  level: QuotaLevel;
  healthy: boolean;
}

export function relayWindowSeconds(closedMs: number, since: string | null, endedAt: string | null, nowMs: number, fromMs = 0): number {
  const endMs = endedAt ? Date.parse(endedAt) : nowMs;
  const openMs = since ? Math.max(0, endMs - Math.max(Date.parse(since), fromMs)) : 0;
  const closedInWindowMs = Math.min(closedMs, Math.max(0, endMs - fromMs));
  return Math.max(0, closedInWindowMs + openMs) / 1000;
}

export function relaySecondsOf(call: CallRecord, role: CallRole, nowMs: number, fromMs = 0): number {
  const closedMs = role === 'caller' ? call.callerRelayMs : call.calleeRelayMs;
  const since = role === 'caller' ? call.callerRelaySince : call.calleeRelaySince;
  return relayWindowSeconds(closedMs, since, call.endedAt, nowMs, fromMs);
}

export function monthKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 7);
}

export function userLimitWindows(nowMs: number): { monthStartIso: string; dayStartIso: string; nowIso: string } {
  return {
    monthStartIso: `${monthKey(nowMs)}-01T00:00:00.000Z`,
    dayStartIso: new Date(nowMs - DAY_MS).toISOString(),
    nowIso: new Date(nowMs).toISOString(),
  };
}

export function exceedsUserLimits(monthSeconds: number, daySeconds: number): boolean {
  return monthSeconds >= MONTHLY_MEDIA_SECONDS_PER_USER || daySeconds >= DAILY_MEDIA_SECONDS_PER_USER;
}

export class CallBudget {
  private cached: { snapshot: BudgetSnapshot; at: number } | null = null;

  constructor(
    private readonly quota: RealtimeQuota,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void {
    this.cached = null;
  }

  async snapshot(): Promise<BudgetSnapshot> {
    const current = this.now();
    if (this.cached && current - this.cached.at < SNAPSHOT_TTL_MS) {
      return this.cached.snapshot;
    }

    const { level, healthy, renewable, usedBytes } = await this.quota.snapshot();
    const exhausted = level === 'exhausted';
    const snapshot = {
      degrade: DEGRADE_BY_LEVEL[level],
      relayAvailable: healthy && !exhausted,
      renewalAvailable: renewable && !exhausted,
      exhausted,
      usedBytes,
      level,
      healthy,
    };
    this.cached = { snapshot, at: current };
    return snapshot;
  }

  async commitRelay(userId: string, options: CommitOptions = {}): Promise<string | null> {
    const id = await this.quota.commit(userId, RELAY_CREDENTIAL_BYTES, RELAY_COMMITMENT_MS, 'turn', options);
    this.invalidate();
    return id;
  }

  releaseRelay(commitmentId: string): Promise<void> {
    return this.quota.release(commitmentId);
  }
}
