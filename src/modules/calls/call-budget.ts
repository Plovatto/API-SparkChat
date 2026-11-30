import type { QuotaLevel, RealtimeQuota } from '../realtime-quota/index.js';
import { TURN_TTL_SECONDS, type CallDegrade, type CallRecord, type CallRole } from './call.types.js';

export const BITRATE_CEILING_BYTES_PER_SECOND = 1_500_000 / 8;
const RELAY_PEAK_BYTES_PER_SECOND = 8_000_000 / 8;
export const RELAY_CREDENTIAL_BYTES = TURN_TTL_SECONDS * RELAY_PEAK_BYTES_PER_SECOND;
const ANALYTICS_LAG_MS = 15 * 60_000;
export const RELAY_COMMITMENT_MS = TURN_TTL_SECONDS * 1000 + ANALYTICS_LAG_MS;
const SNAPSHOT_TTL_MS = 30_000;

const DEGRADE_BY_LEVEL: Record<QuotaLevel, CallDegrade> = {
  normal: 'none',
  'low-video': 'video-360',
  'audio-only': 'audio-only-relay',
  'no-new-calls': 'audio-only-relay',
  exhausted: 'audio-only-relay',
};

export interface BudgetSnapshot {
  degrade: CallDegrade;
  relayAvailable: boolean;
  exhausted: boolean;
  usedBytes: number;
}

export function relaySecondsOf(call: CallRecord, role: CallRole, nowMs: number): number {
  const closedMs = role === 'caller' ? call.callerRelayMs : call.calleeRelayMs;
  const since = role === 'caller' ? call.callerRelaySince : call.calleeRelaySince;
  const endMs = call.endedAt ? Date.parse(call.endedAt) : nowMs;
  const openMs = since ? Math.max(0, endMs - Date.parse(since)) : 0;
  return Math.max(0, closedMs + openMs) / 1000;
}

export function monthKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 7);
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

    const { level, healthy, usedBytes } = await this.quota.snapshot();
    const exhausted = level === 'exhausted';
    const snapshot = { degrade: DEGRADE_BY_LEVEL[level], relayAvailable: healthy && !exhausted, exhausted, usedBytes };
    this.cached = { snapshot, at: current };
    return snapshot;
  }

  async commitRelay(userId: string): Promise<string | null> {
    const id = await this.quota.commit(userId, RELAY_CREDENTIAL_BYTES, RELAY_COMMITMENT_MS);
    this.invalidate();
    return id;
  }

  releaseRelay(commitmentId: string): Promise<void> {
    return this.quota.release(commitmentId);
  }
}
