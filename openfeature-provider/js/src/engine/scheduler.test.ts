import { afterEach, describe, expect, it, vi } from 'vitest';
import { Scheduler, type SchedulerOptions } from './scheduler';

function newScheduler(overrides: Partial<SchedulerOptions> = {}) {
  const calls: string[] = [];
  const failures: unknown[] = [];
  const scheduler = new Scheduler({
    flush: async () => void calls.push('flush'),
    poll: async () => void calls.push('poll'),
    reportFailure: e => failures.push(e),
    flushIntervalMs: 30_000,
    pollIntervalMs: 10_000,
    ...overrides,
  });
  return { scheduler, calls, failures };
}

afterEach(() => vi.useRealTimers());

describe('Scheduler', () => {
  it('polls and flushes on their own intervals', async () => {
    vi.useFakeTimers();
    const { scheduler, calls } = newScheduler();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls.filter(c => c === 'poll')).toHaveLength(3);
    expect(calls.filter(c => c === 'flush')).toHaveLength(1);
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(4);
  });

  it('never overlaps a slow task with itself', async () => {
    vi.useFakeTimers();
    let polls = 0;
    const { scheduler } = newScheduler({
      poll: () => {
        polls++;
        return new Promise<void>(() => {});
      },
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(polls).toBe(1);
    scheduler.stop();
  });
});
