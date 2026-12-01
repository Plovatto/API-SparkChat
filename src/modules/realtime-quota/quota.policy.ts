export const FREE_ALLOWANCE_BYTES = 1_000_000_000_000;
export const HARD_STOP_BYTES = FREE_ALLOWANCE_BYTES * 0.9;
const NO_NEW_CALLS_BYTES = FREE_ALLOWANCE_BYTES * 0.85;
const HIGH_USAGE_BYTES = FREE_ALLOWANCE_BYTES * 0.75;
const LOW_VIDEO_BYTES = FREE_ALLOWANCE_BYTES * 0.6;

const WINDOW_BEFORE_TODAY_MS = 30 * 86_400_000;

export type QuotaLevel = 'normal' | 'low-video' | 'high-usage' | 'no-new-calls' | 'exhausted';
export type CommitmentKind = 'turn' | 'sfu';

export function quotaLevel(usedBytes: number): QuotaLevel {
  if (usedBytes >= HARD_STOP_BYTES) {
    return 'exhausted';
  }
  if (usedBytes >= NO_NEW_CALLS_BYTES) {
    return 'no-new-calls';
  }
  if (usedBytes >= HIGH_USAGE_BYTES) {
    return 'high-usage';
  }
  if (usedBytes >= LOW_VIDEO_BYTES) {
    return 'low-video';
  }
  return 'normal';
}

export function dayKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

export function windowStartDay(nowMs: number): string {
  return dayKey(nowMs - WINDOW_BEFORE_TODAY_MS);
}
