import type { UsageMeter } from '@/modules/realtime-quota/index.js';

export const measuring = (bytes: number): UsageMeter => ({ measuredBytes: () => Promise.resolve(bytes) });
