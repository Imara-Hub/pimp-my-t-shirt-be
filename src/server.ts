import { getEnv } from './config/env.js';

async function main(): Promise<void> {
  // Validate env before loading anything that reads it, so a bad .env gives one clear message.
  const env = getEnv();
  const { connectDb, disconnectDb } = await import('./config/db.js');
  const { createShutdown } = await import('./http/shutdown.js');
  const { createApp } = await import('./http/app.js');
  const { logger } = await import('./lib/logger.js');
  const { startScheduler } = await import('./jobs/scheduler.js');
  const { allJobs } = await import('./jobs/index.js');

  await connectDb(env.MONGODB_URI);
  // Products an earlier POS sync took off the storefront come back, shown as not available.
  const { retireHiddenByPos } = await import('./modules/catalogue/pos-products.js');
  const restored = await retireHiddenByPos();
  if (restored > 0)
    logger.info({ restored }, 'Products off sale in the POS are back, shown as not available');
  const app = createApp();
  const server = app.listen(env.PORT, (error?: Error) => {
    if (error) {
      logger.fatal({ err: error, port: env.PORT }, 'server failed to listen');
      process.exit(1);
    }
    logger.info({ port: env.PORT, env: env.NODE_ENV }, 'server listening');
  });
  const scheduler = startScheduler(allJobs, logger);

  const shutdown = createShutdown({
    server,
    stopScheduler: scheduler.stop,
    disconnectDb,
    log: logger,
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => void shutdown(signal));
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`Startup failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
