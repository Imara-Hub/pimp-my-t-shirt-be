/**
 * `yarn seed:owner`: creates the first OWNER from SEED_OWNER_EMAIL, SEED_OWNER_NAME and
 * SEED_OWNER_PASSWORD (read from .env). Does nothing when an OWNER already exists.
 * Remove SEED_OWNER_PASSWORD from .env after it has run.
 */
import { getEnv } from '../config/env.js';

async function main(): Promise<number> {
  const env = getEnv();
  const { connectDb, disconnectDb } = await import('../config/db.js');
  const { seedOwner } = await import('../modules/staff/seed.js');
  const { AppError } = await import('../graphql/errors.js');

  await connectDb(env.MONGODB_URI);
  try {
    const result = await seedOwner({
      email: process.env.SEED_OWNER_EMAIL,
      name: process.env.SEED_OWNER_NAME,
      password: process.env.SEED_OWNER_PASSWORD,
    });
    if (result.created) {
      process.stdout.write(
        `OWNER created: ${result.owner.email}. Now remove SEED_OWNER_PASSWORD from .env.\n`,
      );
    } else {
      process.stdout.write('An OWNER already exists. Nothing was changed.\n');
    }
    return 0;
  } catch (err) {
    if (err instanceof AppError) {
      const fields =
        (err.extensions.details as { fields?: Record<string, string> } | undefined)?.fields ?? {};
      const names: Record<string, string> = {
        email: 'SEED_OWNER_EMAIL',
        name: 'SEED_OWNER_NAME',
        password: 'SEED_OWNER_PASSWORD',
      };
      const lines = Object.entries(fields).map(([k, msg]) => `  - ${names[k] ?? k}: ${msg}`);
      process.stderr.write(`Cannot create the OWNER:\n${lines.join('\n')}\n`);
      return 1;
    }
    throw err;
  } finally {
    await disconnectDb();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(
      `seed-owner failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  },
);
