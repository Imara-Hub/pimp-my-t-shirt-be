/**
 * `yarn seed:demo`: fills the LOCAL development database with a big demo shop (products with
 * pictures, stock, ~1 500 orders over 120 days, live sessions, custom orders, banners, pages).
 * See demo/seed.ts for what it makes.
 *
 * Safety: refused in production, refused for any database that is not on this computer (or the
 * Compose `mongo` service), refused unless SMS, email and payments are the development ones (so no
 * real message or payment can ever go out). A database that already has shop data is only replaced
 * with --reset, which deletes the shop data and its stored files but keeps staff accounts, logins
 * and the audit log.
 *
 * Options: --reset  --orders=1500  --days=120  --custom=45  --seed=2026
 * Env (optional): SEED_DEMO_STAFF_PASSWORD gives three demo staff accounts that password.
 */
import { getEnv } from '../config/env.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', 'mongo']);
/** Kept by --reset: who can log in, and the history nobody may delete. */
const KEEP = new Set(['staff', 'refresh_sessions', 'setup', 'audit_log']);

function option(name: string, fallback: number, max: number): number {
  const raw = process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw new Error(`--${name} must be a whole number from 0 to ${max}`);
  }
  return n;
}

function hostsOf(uri: string): string[] {
  const match = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/.exec(uri);
  if (!match) return [];
  return match[1]!.split(',').map((h) => h.replace(/:\d+$/, '').toLowerCase());
}

async function main(): Promise<number> {
  const env = getEnv();
  const say = (m: string) => process.stdout.write(`[seed:demo] ${m}\n`);
  const refuse = (m: string) => {
    process.stderr.write(`[seed:demo] refused: ${m}\n`);
    return 1;
  };

  if (env.NODE_ENV === 'production') return refuse('never in production');
  const hosts = hostsOf(env.MONGODB_URI);
  if (hosts.length === 0 || !hosts.every((h) => LOCAL_HOSTS.has(h))) {
    return refuse('MONGODB_URI must point at a database on this computer (localhost)');
  }
  if (
    env.SMS_DRIVER !== 'console' ||
    env.PAYMENT_DRIVER !== 'mock' ||
    env.EMAIL_DRIVER !== 'console'
  ) {
    return refuse('SMS_DRIVER and EMAIL_DRIVER must be console and PAYMENT_DRIVER mock');
  }
  const counts = {
    orders: option('orders', 1500, 20_000),
    days: Math.max(1, option('days', 120, 366)),
    custom: option('custom', 45, 500),
    seed: option('seed', 2026, 2 ** 31),
  };
  const reset = process.argv.includes('--reset');

  const { connectDb, disconnectDb } = await import('../config/db.js');
  // Loads every module, so their hooks (stock, live, discounts, notifications...) are in place.
  await import('../modules/index.js');
  const mongoose = (await import('mongoose')).default;
  const { StaffModel } = await import('../modules/staff/model.js');
  const { UploadModel } = await import('../modules/uploads/model.js');
  const { getStorage } = await import('../providers/storage/index.js');
  const { seedDemo } = await import('./demo/seed.js');

  await connectDb(env.MONGODB_URI);
  try {
    const db = mongoose.connection.db!;
    const owner = await StaffModel.findOne({ role: 'OWNER', status: 'ACTIVE' }).lean();
    if (!owner)
      return refuse('no active OWNER yet: sign up in the dashboard (or yarn seed:owner) first');

    const hasShop =
      (await db.collection('products').countDocuments({}, { limit: 1 })) > 0 ||
      (await db.collection('orders').countDocuments({}, { limit: 1 })) > 0;
    if (hasShop && !reset) {
      return refuse('this database already has shop data. Run again with --reset to replace it');
    }
    if (reset) {
      say('deleting stored pictures and designs');
      const storage = getStorage();
      for (const u of await UploadModel.find().lean()) {
        await storage.delete('private', u.storageKey).catch(() => undefined);
        for (const v of u.variants ?? [])
          await storage.delete('public', v.key).catch(() => undefined);
      }
      for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) {
        if (!KEEP.has(c.name)) await db.collection(c.name).deleteMany({});
      }
      // Demo staff from an earlier run are made again.
      await StaffModel.deleteMany({ email: /@example\.com$/, role: { $ne: 'OWNER' } });
      say('shop data deleted (staff, logins and the audit log kept)');
    }

    const started = Date.now();
    const summary = await seedDemo(
      { type: 'STAFF', staffId: owner._id.toHexString(), role: 'OWNER', requestId: 'seed-demo' },
      {
        orders: counts.orders,
        days: counts.days,
        customOrders: counts.custom,
        seed: counts.seed,
        staffPassword: process.env.SEED_DEMO_STAFF_PASSWORD || null,
        log: say,
      },
    );
    say(`done in ${Math.round((Date.now() - started) / 1000)} s`);
    say(
      `${summary.products} products, ${summary.variants} variants, ${summary.photos} pictures, ` +
        `${summary.orders} web orders, ${summary.liveOrders} live orders, ` +
        `${summary.customOrders} custom orders, ${summary.customers} customers`,
    );
    const skipped = Object.entries(summary.skipped);
    if (skipped.length) {
      say(
        `not made (the API refused them, as it would a real buyer): ${skipped.map(([k, n]) => `${k} ${n}`).join(', ')}`,
      );
    }
    return 0;
  } finally {
    await disconnectDb();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`seed-demo failed: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  },
);
