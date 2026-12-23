import mongoose from 'mongoose';
import { logger } from '../lib/logger.js';

export class DbNotReplicaSetError extends Error {
  override name = 'DbNotReplicaSetError';
}

/** Connects mongoose and checks MongoDB runs as a replica set, which transactions require. */
export async function connectDb(uri: string, options: { dbName?: string } = {}): Promise<void> {
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 5_000,
    ...(options.dbName ? { dbName: options.dbName } : {}),
  });

  const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
  if (!hello.setName) {
    await mongoose.disconnect();
    throw new DbNotReplicaSetError(
      'MongoDB is not running as a replica set, so transactions cannot work. Start the local one with `yarn db:up`.',
    );
  }
  logger.info({ db: mongoose.connection.name, replicaSet: hello.setName }, 'database connected');
}

export async function disconnectDb(): Promise<void> {
  await mongoose.disconnect();
}

/** True when the database answers a ping within the timeout. Never throws. */
export async function pingDb(timeoutMs = 2_000): Promise<boolean> {
  const db = mongoose.connection.db;
  if (mongoose.connection.readyState !== mongoose.ConnectionStates.connected || !db) return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('ping timeout')), timeoutMs);
    });
    await Promise.race([db.admin().ping(), timeout]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
