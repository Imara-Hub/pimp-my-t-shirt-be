import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/http/app.js';
import { createShutdown, isDraining } from '../src/http/shutdown.js';
import { connectTestDb, disconnectTestDb } from './helpers/db.js';

beforeAll(connectTestDb);
afterAll(disconnectTestDb);

function parts(overrides: { stopScheduler?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  const log = { info: vi.fn(), error: vi.fn() };
  const exit = vi.fn<(code: number) => void>();
  return {
    calls,
    log,
    exit,
    shutdown: createShutdown({
      server: {
        close: ((cb?: (err?: Error) => void) => {
          calls.push('server.close');
          setTimeout(() => cb?.(), 10);
        }) as never,
        closeIdleConnections: () => calls.push('closeIdle'),
      },
      stopScheduler:
        overrides.stopScheduler ??
        (async () => {
          calls.push('scheduler.stop');
          await new Promise((r) => setTimeout(r, 20));
          calls.push('jobs finished');
        }),
      disconnectDb: () => {
        calls.push('db.disconnect');
        return Promise.resolve();
      },
      log: log as never,
      exit,
      timeoutMs: 1_000,
    }),
  };
}

describe('graceful shutdown', () => {
  it('stops requests and the scheduler, waits for running jobs, then closes the database', async () => {
    const p = parts();
    const app = createApp();
    expect((await request(app).get('/health')).status).toBe(200);
    await p.shutdown('SIGTERM');
    expect(p.calls).toEqual([
      'server.close',
      'closeIdle',
      'scheduler.stop',
      'jobs finished',
      'db.disconnect',
    ]);
    expect(p.exit).toHaveBeenCalledWith(0);
    // While draining, the load balancer is told to stop sending traffic.
    expect(isDraining()).toBe(true);
    expect((await request(app).get('/health')).status).toBe(503);
  });

  it('runs once, and a failure exits non-zero', async () => {
    const p = parts({ stopScheduler: () => Promise.reject(new Error('stuck')) });
    await Promise.all([p.shutdown('SIGTERM'), p.shutdown('SIGINT')]);
    expect(p.exit).toHaveBeenCalledTimes(1);
    expect(p.exit).toHaveBeenCalledWith(1);
    expect(p.calls.filter((c) => c === 'server.close')).toHaveLength(1);
  });
});
