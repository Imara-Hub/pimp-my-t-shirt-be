import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { inject } from 'vitest';
import { connectDb } from '../../src/config/db.js';

/**
 * Connects to a fresh, uniquely named database on the in-memory replica set, and creates the
 * collections and indexes of every model imported so far (collections cannot always be created
 * inside a transaction, and unique indexes must exist for the tests to mean anything).
 */
export async function connectTestDb(): Promise<void> {
  await connectDb(inject('mongoUri'), { dbName: `t_${randomUUID().slice(0, 8)}_test` });
  for (const model of Object.values(mongoose.models)) {
    await model.createCollection();
    await model.syncIndexes();
  }
}

export async function disconnectTestDb(): Promise<void> {
  if (mongoose.connection.readyState === mongoose.ConnectionStates.connected) {
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
}

/** Clears login and other rate-limit counters (all tests share the 127.0.0.1 IP). */
export async function resetRateLimits(): Promise<void> {
  await mongoose.connection.collection('rate_limits').deleteMany({});
}
