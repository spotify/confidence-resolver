// Decides when the engine flushes flag logs and polls for a new module: `setInterval` for each,
// unref'd so they don't keep the process alive, and never overlapping a run of itself.

export interface SchedulerOptions {
  /** Flushes the module's buffered logs and resolves once their deliveries settle. */
  flush(): Promise<void>;
  /** Polls for a new module; resolves when done. Failures are the callee's to report. */
  poll(): Promise<void>;
  reportFailure(error: unknown): void;
  flushIntervalMs: number;
  /** Positive. */
  pollIntervalMs: number;
}

export class Scheduler {
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopped = false;

  constructor(private readonly options: SchedulerOptions) {}

  start(): void {
    if (this.stopped) return;
    const every = (ms: number, task: () => Promise<void>) => {
      let running = false;
      const timer = setInterval(() => {
        if (running) return; // a slow fetch never piles up behind itself
        running = true;
        task()
          .catch(error => this.options.reportFailure(error))
          .finally(() => (running = false));
      }, ms);
      (timer as { unref?: () => void }).unref?.();
      this.timers.push(timer);
    };
    every(this.options.pollIntervalMs, () => this.options.poll());
    every(this.options.flushIntervalMs, () => this.options.flush());
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }
}
