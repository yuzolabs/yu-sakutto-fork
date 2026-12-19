import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobScheduler } from './scheduler';

const FOREGROUND = 10;
const BACKGROUND = 30;

const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

function heldJobs(scheduler: JobScheduler): {
  started: string[];
  add: (name: string, priority: number, body?: object) => void;
  produceRunning: () => void;
  end: (...names: string[]) => Promise<void>;
  endAll: () => Promise<void>;
} {
  const started: string[] = [];
  const open = new Map<string, { produce: () => void; end: () => void }>();
  const end = async (...names: string[]): Promise<void> => {
    for (const name of names) {
      open.get(name)?.end();
      open.delete(name);
    }
    await settle();
  };
  return {
    started,
    add: (name, priority, body) => {
      scheduler.schedule({
        priority,
        ...(body ? { foregroundBodies: [body] } : {}),
        run: (producing) =>
          new Promise<void>((resolve) => {
            started.push(name);
            open.set(name, { produce: producing, end: resolve });
          }),
      });
    },
    produceRunning: () => {
      for (const job of [...open.values()]) job.produce();
    },
    end,
    endAll: async () => {
      while (open.size > 0) await end(...open.keys());
      await scheduler.waitForIdle();
    },
  };
}

describe('JobScheduler foreground hold', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([6, 7, 8])(
    'keeps %i foreground bodies ahead of 20 background jobs until they finish',
    async (foregroundCount) => {
      const scheduler = new JobScheduler(16, 'staged');
      const jobs = heldJobs(scheduler);
      const foregroundNames = Array.from(
        { length: foregroundCount },
        (_, index) => `foreground-${index}`,
      );
      for (const [index, name] of foregroundNames.entries()) {
        jobs.add(name, FOREGROUND, { index });
      }
      for (let index = 0; index < 20; index += 1) jobs.add(`background-${index}`, BACKGROUND);
      const backgroundStarted = (): string[] =>
        jobs.started.filter((name) => name.startsWith('background-'));

      expect(jobs.started).toEqual(['foreground-0']);
      jobs.produceRunning();
      expect(jobs.started).toEqual(foregroundNames.slice(0, 4));
      jobs.produceRunning();
      expect(jobs.started).toEqual(foregroundNames);
      expect(backgroundStarted()).toEqual([]);

      await jobs.end('foreground-0');
      expect(backgroundStarted()).toEqual([]);
      expect(scheduler.runningCount).toBe(foregroundCount - 1);

      await jobs.end('foreground-1');
      expect(backgroundStarted()).toEqual([]);
      expect(scheduler.runningCount).toBe(foregroundCount - 2);

      await jobs.end(...foregroundNames.slice(2));
      expect(backgroundStarted()).toHaveLength(16);
      expect(scheduler.runningCount).toBe(16);

      await jobs.endAll();
      expect(scheduler.runningCount).toBe(0);
    },
  );
});
