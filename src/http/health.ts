import type { RequestHandler } from 'express';
import { pingDb } from '../config/db.js';
import { isDraining } from './shutdown.js';

export interface HealthReport {
  ok: boolean;
  dbUp: boolean;
  uptimeSeconds: number;
  time: Date;
}

export async function checkHealth(): Promise<HealthReport> {
  const dbUp = await pingDb();
  return {
    ok: dbUp && !isDraining(),
    dbUp,
    uptimeSeconds: Math.floor(process.uptime()),
    time: new Date(),
  };
}

/** GET /health: 200 when the database answers, 503 otherwise or while shutting down. */
export const healthHandler: RequestHandler = async (_req, res) => {
  const report = await checkHealth();
  res
    .status(report.ok ? 200 : 503)
    .set('Cache-Control', 'no-store')
    .json({
      status: report.ok ? 'ok' : 'error',
      db: report.dbUp ? 'up' : 'down',
      uptimeSeconds: report.uptimeSeconds,
      time: report.time.toISOString(),
    });
};
