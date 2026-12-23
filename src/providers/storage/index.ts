import path from 'node:path';
import { getEnv } from '../../config/env.js';
import { LocalStorage } from './local.js';
import { S3Storage } from './s3.js';
import type { StorageProvider } from './types.js';

export type { Bucket, StorageProvider } from './types.js';
export { LocalStorage } from './local.js';

let current: StorageProvider | undefined;

function fromEnv(): StorageProvider {
  const env = getEnv();
  if (env.STORAGE_DRIVER === 'local') {
    return new LocalStorage(
      path.resolve(env.LOCAL_STORAGE_DIR),
      env.LOCAL_STORAGE_BASE_URL ?? `http://localhost:${env.PORT}`,
    );
  }
  // superRefine in env.ts guarantees these are set when the driver is s3.
  return new S3Storage({
    endpoint: env.S3_ENDPOINT!,
    region: env.S3_REGION,
    accessKeyId: env.S3_ACCESS_KEY_ID!,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
    publicBucket: env.S3_PUBLIC_BUCKET!,
    privateBucket: env.S3_PRIVATE_BUCKET!,
    publicBaseUrl: env.S3_PUBLIC_BASE_URL!,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
  });
}

export function getStorage(): StorageProvider {
  current ??= fromEnv();
  return current;
}

/** Tests only: use this provider instead of the one from env. */
export function setStorage(provider: StorageProvider | undefined): void {
  current = provider;
}
