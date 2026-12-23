import { getEnv } from './config/env.js';

async function main(): Promise<void> {
  // Validate env before loading anything that reads it, so a bad .env gives one clear message.
  const env = getEnv();
  const { connectDb } = await import('./config/db.js');
  const { createApp } = await import('./http/app.js');
  const { logger } = await import('./lib/logger.js');
  const { startScheduler } = await import('./jobs/scheduler.js');
  const { allJobs } = await import('./jobs/index.js');

  await connectDb(env.MONGODB_URI);
  const app = createApp();
  app.listen(env.PORT, (error?: Error) => {
    if (error) {
      logger.fatal({ err: error, port: env.PORT }, 'server failed to listen');
      process.exit(1);
    }
    logger.info({ port: env.PORT, env: env.NODE_ENV }, 'server listening');
  });
  // Graceful shutdown that also stops the scheduler comes with Feature 18.
  startScheduler(allJobs, logger);
}

main().catch((err: unknown) => {
  process.stderr.write(`Startup failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
