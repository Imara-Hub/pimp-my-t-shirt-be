import type { Logger } from '../lib/logger.js';

export interface Job {
  name: string;
  intervalMs: number;
  run: () => Promise<unknown>;
}

export interface Scheduler {
  /** Stops new runs and waits for running ones to finish. */
  stop: () => Promise<void>;
}

/**
 * Runs each job every `intervalMs` (first run after one interval). A job never overlaps itself in
 * this process; across several servers each job must protect itself (atomic claims), because every
 * server runs the scheduler. A failing run is logged and the next one still happens.
 */
export function startScheduler(jobs: readonly Job[], log: Logger): Scheduler {
  const running = new Map<string, Promise<void>>();
  let stopped = false;

  const timers = jobs.map((job) =>
    setInterval(() => {
      if (stopped || running.has(job.name)) return;
      const started = Date.now();
      const run = job
        .run()
        .then((result) =>
          log.debug({ job: job.name, ms: Date.now() - started, result }, 'job finished'),
        )
        .catch((err: unknown) => log.error({ job: job.name, err }, 'job failed'))
        .finally(() => running.delete(job.name));
      running.set(job.name, run);
    }, job.intervalMs),
  );
  for (const t of timers) t.unref();

  return {
    stop: async () => {
      stopped = true;
      for (const t of timers) clearInterval(t);
      await Promise.all(running.values());
    },
  };
}
