/**
 * `yarn test:api`: runs the Postman collection with Newman against a real server process.
 *
 * Safe to run any number of times and cannot touch real data:
 * - the database is a brand-new in-memory MongoDB replica set, created for this run and thrown away after;
 * - the server gets that URI explicitly (your .env is not loaded), and the run refuses any
 *   non-local host or a database name that does not end in `_test`.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import newman from 'newman';

const ROOT = join(import.meta.dirname, '..', '..');
const DB_NAME = 'pimp_api_test';
const COLLECTION = join(ROOT, 'postman', 'pimp-my-t-shirt.postman_collection.json');
const ENVIRONMENT = join(ROOT, 'postman', 'local.postman_environment.example.json');

/** Test-only OWNER, created in the throwaway database. Not a real account anywhere. */
const TEST_OWNER = {
  email: 'owner@test-api.local',
  name: 'Test API Owner',
  password: 'Test-Api-Owner-Pass-1',
};

function log(message: string): void {
  process.stdout.write(`[test:api] ${message}\n`);
}

function assertSafeTarget(uri: string, dbName: string): void {
  const host = new URL(uri).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Refusing to run: database host "${host}" is not local.`);
  }
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to run: database "${dbName}" does not end in _test.`);
  }
}

async function freePort(): Promise<number> {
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

async function waitForHealth(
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

/** Seeds the throwaway database in this process, then disconnects before the server starts. */
async function seed(uri: string): Promise<void> {
  process.env.MONGODB_URI = uri;
  process.env.JWT_ACCESS_SECRET ??= 'seed-only-secret-not-used-for-tokens-000';
  process.env.BCRYPT_COST = '4';
  process.env.LOG_LEVEL = 'warn';
  process.env.NODE_ENV = 'test';
  const { connectDb, disconnectDb } = await import('../config/db.js');
  const { seedOwner } = await import('../modules/staff/seed.js');
  const { ensureLockCollection } = await import('../lib/locks.js');
  await connectDb(uri);
  await ensureLockCollection();
  await seedOwner(TEST_OWNER);
  await disconnectDb();
}

function runNewman(baseUrl: string): Promise<boolean> {
  const collection = JSON.parse(readFileSync(COLLECTION, 'utf8')) as object;
  const environment = JSON.parse(readFileSync(ENVIRONMENT, 'utf8')) as object;
  return new Promise((resolve) => {
    newman.run(
      {
        collection,
        environment,
        envVar: [
          { key: 'baseUrl', value: baseUrl },
          { key: 'ownerEmail', value: TEST_OWNER.email },
          { key: 'ownerPassword', value: TEST_OWNER.password },
        ],
        reporters: ['cli'],
      },
      (err, summary) => {
        if (err) {
          process.stderr.write(`Newman failed to run: ${err.message}\n`);
          resolve(false);
          return;
        }
        resolve(summary.run.failures.length === 0 && !summary.error);
      },
    );
  });
}

async function main(): Promise<number> {
  log('starting a fresh in-memory MongoDB replica set');
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const uri = replSet.getUri(DB_NAME);
  assertSafeTarget(uri, DB_NAME);

  log('seeding the test OWNER');
  await seed(uri);

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  log(`starting the API on ${baseUrl}`);
  const server = spawn(process.execPath, ['--import', 'tsx', join('src', 'server.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      MONGODB_URI: uri,
      LOG_LEVEL: 'warn',
      // Fresh secret per run; production-like cookie settings (SameSite=None; Secure).
      JWT_ACCESS_SECRET: randomBytes(48).toString('base64url'),
      BCRYPT_COST: '4',
      COOKIE_SAMESITE: 'none',
      COOKIE_SECURE: 'true',
      COOKIE_DOMAIN: '',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  let alive = true;
  server.once('exit', () => {
    alive = false;
  });

  try {
    await waitForHealth(`${baseUrl}/health`, () => alive);
    log('server is healthy, running the Postman collection');
    const passed = await runNewman(baseUrl);
    log(passed ? 'all Postman requests passed' : 'some Postman requests FAILED');
    return passed ? 0 : 1;
  } finally {
    if (alive) server.kill();
    await replSet.stop();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`[test:api] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
