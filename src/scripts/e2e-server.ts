/**
 * `yarn e2e:server`: a throwaway API for the frontend's browser tests (Playwright in
 * pimp-my-t-shirt-fr). It runs until stopped (Ctrl+C or the test runner ending it).
 *
 * - A brand-new in-memory database: no owner yet, so the tests start with the one-time sign-up.
 * - Mock payments, console SMS, local file storage in a temp folder.
 * - Cannot touch real data (see test-server.ts).
 *
 * Env (all optional): E2E_API_PORT (4100), E2E_WEB_ORIGIN (http://localhost:3100, the frontend
 * test server, for CORS), E2E_SETUP_TOKEN (a fixed test-only value; the sign-up needs it).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedTestDb, startTestApi, startTestDb } from './test-server.js';

const DB_NAME = 'pimp_e2e_test';
const PORT = Number(process.env.E2E_API_PORT ?? 4100);
const WEB_ORIGIN = process.env.E2E_WEB_ORIGIN ?? 'http://localhost:3100';
/** Test-only: the frontend's Playwright config uses the same default. Not a real secret anywhere. */
const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN ?? 'e2e-only-setup-token-not-a-real-secret-0000';

function log(message: string): void {
  process.stdout.write(`[e2e:server] ${message}\n`);
}

async function main(): Promise<void> {
  log('starting a fresh in-memory MongoDB replica set');
  const db = await startTestDb(DB_NAME);
  await seedTestDb(db.uri);
  const storageDir = await mkdtemp(join(tmpdir(), 'pmt-e2e-storage-'));
  // localhost (not 127.0.0.1): the same site as the frontend at localhost:3100, so the
  // browser keeps and sends the refresh cookie.
  const publicUrl = `http://localhost:${PORT}`;

  let stopping = false;
  let api: Awaited<ReturnType<typeof startTestApi>> | undefined;
  const stop = async (code: number) => {
    if (stopping) return;
    stopping = true;
    if (api?.isAlive()) api.process.kill();
    await db.stop().catch(() => undefined);
    await rm(storageDir, { recursive: true, force: true }).catch(() => undefined);
    process.exit(code);
  };
  process.on('SIGINT', () => void stop(0));
  process.on('SIGTERM', () => void stop(0));

  try {
    api = await startTestApi({
      uri: db.uri,
      port: PORT,
      extraEnv: {
        CORS_ORIGINS: WEB_ORIGIN,
        SETUP_TOKEN,
        STORAGE_DRIVER: 'local',
        LOCAL_STORAGE_DIR: storageDir,
        LOCAL_STORAGE_BASE_URL: publicUrl,
      },
    });
  } catch (err) {
    process.stderr.write(`[e2e:server] ${err instanceof Error ? err.message : String(err)}\n`);
    await stop(1);
    return;
  }
  api.process.once('exit', (code) => void stop(code ?? 1));
  log(`ready at ${publicUrl}/graphql (CORS: ${WEB_ORIGIN})`);
}

void main();
