import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { inject } from 'vitest';
import { connectDb } from '../../src/config/db.js';

/** Connects to a fresh, uniquely named database on the in-memory replica set. */
export async function connectTestDb(): Promise<void> {
  await connectDb(inject('mongoUri'), { dbName: `t_${randomUUID().slice(0, 8)}_test` });
}

export async function disconnectTestDb(): Promise<void> {
  if (mongoose.connection.readyState === mongoose.ConnectionStates.connected) {
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
}
