import type { Server } from 'node:http';
import type { Logger } from '../lib/logger.js';

let draining = false;

/** True once shutdown started: /health answers 503 so the load balancer stops sending traffic. */
export const isDraining = (): boolean => draining;

export interface ShutdownParts {
  server: Pick<Server, 'close' | 'closeIdleConnections'>;
  /** Stops the job scheduler and waits for running jobs. */
  stopScheduler: () => Promise<void>;
  disconnectDb: () => Promise<void>;
  log: Pick<Logger, 'info' | 'error'>;
  /** Exit anyway after this long (default 25 s, inside the usual 30 s container stop timeout). */
  timeoutMs?: number;
  exit?: (code: number) => void;
}

/**
 * The SIGTERM / SIGINT handler: stop taking requests and let open ones finish, stop the scheduler
 * and wait for running jobs (a job half-way through a transaction is not cut off), then close the
 * database. Runs once; a second signal while shutting down is ignored.
 */
export function createShutdown(parts: ShutdownParts): (signal: string) => Promise<void> {
  const exit = parts.exit ?? ((code: number) => process.exit(code));
  let started = false;
  return async (signal) => {
    if (started) return;
    started = true;
    draining = true;
    parts.log.info({ signal }, 'shutting down');
    const timer = setTimeout(() => {
      parts.log.error({ timeoutMs: parts.timeoutMs ?? 25_000 }, 'shutdown took too long; exiting');
      exit(1);
    }, parts.timeoutMs ?? 25_000);
    timer.unref();
    try {
      const closed = new Promise<void>((resolve, reject) =>
        parts.server.close((err) => (err ? reject(err) : resolve())),
      );
      // Keep-alive connections with no request in flight would hold close() open.
      parts.server.closeIdleConnections();
      await Promise.all([closed, parts.stopScheduler()]);
      await parts.disconnectDb();
      clearTimeout(timer);
      parts.log.info({ signal }, 'shut down cleanly');
      exit(0);
    } catch (err) {
      clearTimeout(timer);
      parts.log.error({ err }, 'shutdown failed');
      exit(1);
    }
  };
}
