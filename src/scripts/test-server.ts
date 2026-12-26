/**
 * A throwaway API server for tests that drive it from outside (`yarn test:api`, `yarn e2e:server`):
 * a brand-new in-memory MongoDB replica set and the real server process, with test-only secrets.
 *
 * It cannot touch real data: your .env is not loaded, the database URI is given explicitly, and
 * any non-local host or a database name that does not end in `_test` is refused.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

export const ROOT = join(import.meta.dirname, '..', '..');

export function assertSafeTarget(uri: string, dbName: string): void {
  const host = new URL(uri).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Refusing to run: database host "${host}" is not local.`);
  }
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to run: database "${dbName}" does not end in _test.`);
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      srv.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('could not get a free port'));
      });
    });
  });
}

export async function waitForHealth(
  url: string,
  isAlive: () => boolean,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive()) throw new Error('The server exited before it became healthy.');
    try {
      const res = await fetch(url);
      if (res.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`The server was not healthy within ${timeoutMs / 1000}s.`);
}

/** A fresh in-memory replica set and the URI of `dbName` in it (checked to be local and `_test`). */
export async function startTestDb(
  dbName: string,
): Promise<{ uri: string; stop: () => Promise<void> }> {
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const uri = replSet.getUri(dbName);
  assertSafeTarget(uri, dbName);
  return { uri, stop: async () => void (await replSet.stop()) };
}

/**
 * Prepares the throwaway database in this process (lock collection, and the OWNER if given), then
 * disconnects before the server starts.
 */
export async function seedTestDb(
  uri: string,
  owner?: { email: string; name: string; password: string },
): Promise<void> {
  process.env.MONGODB_URI = uri;
  process.env.JWT_ACCESS_SECRET ??= 'seed-only-secret-not-used-for-tokens-000';
  process.env.OTP_SECRET ??= 'seed-only-otp-secret-not-used-for-codes-0';
  process.env.MOCK_PAYMENT_WEBHOOK_SECRET ??= 'seed-only-mock-payment-secret-not-used-00';
  process.env.BCRYPT_COST = '4';
  process.env.LOG_LEVEL = 'warn';
  process.env.NODE_ENV = 'test';
  process.env.STORAGE_DRIVER = 'local';
  const { connectDb, disconnectDb } = await import('../config/db.js');
  const { ensureLockCollection } = await import('../lib/locks.js');
  await connectDb(uri);
  await ensureLockCollection();
  if (owner) {
    const { seedOwner } = await import('../modules/staff/seed.js');
    await seedOwner(owner);
  }
  await disconnectDb();
}

/**
 * Starts the real API (`src/server.ts`) on `port` against `uri`, with fresh secrets, the mock
 * payment gateway, console SMS and production-like cookies (SameSite=None; Secure). `extraEnv`
 * comes last. Resolves once /health answers 200.
 */
export async function startTestApi(options: {
  uri: string;
  port: number;
  extraEnv?: Record<string, string>;
}): Promise<{ baseUrl: string; process: ChildProcess; isAlive: () => boolean }> {
  const baseUrl = `http://127.0.0.1:${options.port}`;
  const server = spawn(process.execPath, ['--import', 'tsx', join('src', 'server.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(options.port),
      MONGODB_URI: options.uri,
      LOG_LEVEL: 'warn',
      JWT_ACCESS_SECRET: randomBytes(48).toString('base64url'),
      OTP_SECRET: randomBytes(48).toString('base64url'),
      PAYMENT_DRIVER: 'mock',
      MOCK_PAYMENT_WEBHOOK_SECRET: randomBytes(48).toString('base64url'),
      SMS_DRIVER: 'console',
      BCRYPT_COST: '4',
      COOKIE_SAMESITE: 'none',
      COOKIE_SECURE: 'true',
      COOKIE_DOMAIN: '',
      ...options.extraEnv,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  let alive = true;
  server.once('exit', () => {
    alive = false;
  });
  const isAlive = () => alive;
  await waitForHealth(`${baseUrl}/health`, isAlive);
  return { baseUrl, process: server, isAlive };
}
