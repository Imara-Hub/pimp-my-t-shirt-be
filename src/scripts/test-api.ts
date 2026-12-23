/**
 * `yarn test:api`: runs the Postman collection with Newman against a real server process.
 *
 * Safe to run any number of times and cannot touch real data:
 * - the database is a brand-new in-memory MongoDB replica set, created for this run and thrown away after;
 * - the server gets that URI explicitly (your .env is not loaded), and the run refuses any
 *   non-local host or a database name that does not end in `_test`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
  process.env.OTP_SECRET ??= 'seed-only-otp-secret-not-used-for-codes-0';
  process.env.MOCK_PAYMENT_WEBHOOK_SECRET ??= 'seed-only-mock-payment-secret-not-used-00';
  process.env.BCRYPT_COST = '4';
  process.env.LOG_LEVEL = 'warn';
  process.env.NODE_ENV = 'test';
  process.env.STORAGE_DRIVER = 'local';
  const { connectDb, disconnectDb } = await import('../config/db.js');
  const { seedOwner } = await import('../modules/staff/seed.js');
  const { ensureLockCollection } = await import('../lib/locks.js');
  await connectDb(uri);
  await ensureLockCollection();
  await seedOwner(TEST_OWNER);
  await disconnectDb();
}

/**
 * Local files in a temp folder by default. TEST_API_STORAGE=s3 uses the local SeaweedFS instead
 * (from `yarn db:up`), with separate test buckets, to check real presigned S3 links end to end.
 */
async function storageSettings(baseUrl: string, dir: string): Promise<Record<string, string>> {
  if (process.env.TEST_API_STORAGE !== 's3') {
    return { STORAGE_DRIVER: 'local', LOCAL_STORAGE_DIR: dir, LOCAL_STORAGE_BASE_URL: baseUrl };
  }
  const endpoint = 'http://localhost:8333';
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(endpoint))
    throw new Error('S3 test storage must be local');
  const s3 = {
    STORAGE_DRIVER: 's3',
    S3_ENDPOINT: endpoint,
    S3_REGION: 'auto',
    S3_ACCESS_KEY_ID: 'local-dev-access-key',
    S3_SECRET_ACCESS_KEY: 'local-dev-secret-key-not-for-production',
    S3_PUBLIC_BUCKET: 'pmt-test-public',
    S3_PRIVATE_BUCKET: 'pmt-test-private',
    S3_PUBLIC_BASE_URL: `${endpoint}/pmt-test-public`,
    S3_FORCE_PATH_STYLE: 'true',
  };
  const { S3Client, CreateBucketCommand, HeadBucketCommand } = await import('@aws-sdk/client-s3');
  const client = new S3Client({
    endpoint,
    region: 'auto',
    forcePathStyle: true,
    credentials: { accessKeyId: s3.S3_ACCESS_KEY_ID, secretAccessKey: s3.S3_SECRET_ACCESS_KEY },
  });
  for (const Bucket of [s3.S3_PUBLIC_BUCKET, s3.S3_PRIVATE_BUCKET]) {
    await client
      .send(new HeadBucketCommand({ Bucket }))
      .catch(() => client.send(new CreateBucketCommand({ Bucket })));
  }
  log('using the local SeaweedFS (test buckets) for storage');
  return s3;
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
        // File bodies in the collection (postman/fixtures/...) are relative to the postman folder.
        workingDir: join(ROOT, 'postman'),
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
  const storageDir = await mkdtemp(join(tmpdir(), 'pmt-test-api-storage-'));
  const storageEnv = await storageSettings(baseUrl, storageDir);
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
      OTP_SECRET: randomBytes(48).toString('base64url'),
      PAYMENT_DRIVER: 'mock',
      MOCK_PAYMENT_WEBHOOK_SECRET: randomBytes(48).toString('base64url'),
      SMS_DRIVER: 'console',
      BCRYPT_COST: '4',
      COOKIE_SAMESITE: 'none',
      COOKIE_SECURE: 'true',
      COOKIE_DOMAIN: '',
      ...storageEnv,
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
    await rm(storageDir, { recursive: true, force: true });
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`[test:api] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
