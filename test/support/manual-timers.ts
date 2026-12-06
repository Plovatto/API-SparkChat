import type { ScheduleTimer } from '@/lib/keyed-timers.js';

interface ManualTimer {
  task: () => Promise<void>;
  delayMs: number;
  cancelled: boolean;
}

export class ManualTimers {
  private timers: ManualTimer[] = [];

  readonly schedule: ScheduleTimer = (task, delayMs) => {
    const timer: ManualTimer = { task, delayMs, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  pendingDelays(): number[] {
    return this.timers.filter((timer) => !timer.cancelled).map((timer) => timer.delayMs);
  }

  async runAll(): Promise<void> {
    const due = this.timers.filter((timer) => !timer.cancelled);
    this.timers = [];
    for (const timer of due) {
      await timer.task();
    }
  }
}
