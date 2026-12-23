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
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import newman from 'newman';
import { freePort, ROOT, seedTestDb, startTestApi, startTestDb } from './test-server.js';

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
  const db = await startTestDb(DB_NAME);

  log('seeding the test OWNER');
  await seedTestDb(db.uri, TEST_OWNER);

  const port = await freePort();
  const storageDir = await mkdtemp(join(tmpdir(), 'pmt-test-api-storage-'));
  let api: Awaited<ReturnType<typeof startTestApi>> | undefined;
  try {
    const storageEnv = await storageSettings(`http://127.0.0.1:${port}`, storageDir);
    log(`starting the API on port ${port}`);
    api = await startTestApi({ uri: db.uri, port, extraEnv: storageEnv });
    log('server is healthy, running the Postman collection');
    const passed = await runNewman(api.baseUrl);
    log(passed ? 'all Postman requests passed' : 'some Postman requests FAILED');
    return passed ? 0 : 1;
  } finally {
    if (api?.isAlive()) api.process.kill();
    await db.stop();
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
