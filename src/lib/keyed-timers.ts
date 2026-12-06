export type ScheduleTimer = (task: () => Promise<void>, delayMs: number) => () => void;

export const scheduleUnrefTimer: ScheduleTimer = (task, delayMs) => {
  const timer = setTimeout(() => void task(), delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};

export class KeyedTimers {
  private readonly cancels = new Map<string, () => void>();

  constructor(
    private readonly onError: (err: unknown, key: string) => void,
    private readonly schedule: ScheduleTimer = scheduleUnrefTimer,
  ) {}

  set(key: string, delayMs: number, task: () => Promise<void>): void {
    this.cancel(key);
    const cancel = this.schedule(async () => {
      if (this.cancels.get(key) !== cancel) {
        return;
      }
      this.cancels.delete(key);
      try {
        await task();
      } catch (err) {
        this.onError(err, key);
      }
    }, delayMs);
    this.cancels.set(key, cancel);
  }

  cancel(key: string): void {
    this.cancels.get(key)?.();
    this.cancels.delete(key);
  }

  clear(): void {
    for (const cancel of this.cancels.values()) {
      cancel();
    }
    this.cancels.clear();
  }
}
