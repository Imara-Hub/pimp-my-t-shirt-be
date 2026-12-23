/**
 * Creates the two buckets on the local SeaweedFS (`yarn storage:init`, after `yarn db:up`).
 * For Cloudflare R2, create the buckets in the dashboard instead (see README).
 */
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getEnv } from '../config/env.js';

const say = (line: string) => process.stdout.write(`${line}\n`);

async function main(): Promise<void> {
  const env = getEnv();
  if (env.STORAGE_DRIVER !== 's3') {
    say('STORAGE_DRIVER is not s3: nothing to do.');
    return;
  }
  const client = new S3Client({
    endpoint: env.S3_ENDPOINT!,
    region: env.S3_REGION,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID!, secretAccessKey: env.S3_SECRET_ACCESS_KEY! },
  });
  for (const bucket of [env.S3_PUBLIC_BUCKET!, env.S3_PRIVATE_BUCKET!]) {
    try {
      await client.send(new HeadBucketCommand({ Bucket: bucket }));
      say(`bucket ${bucket}: already exists`);
    } catch {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
      say(`bucket ${bucket}: created`);
    }
    // The browser PUTs uploads straight to the bucket and reads files from it (as with R2).
    await client.send(
      new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: [...env.CORS_ORIGINS],
              AllowedMethods: ['GET', 'PUT'],
              AllowedHeaders: ['content-type'],
              MaxAgeSeconds: 3600,
            },
          ],
        },
      }),
    );
    say(`bucket ${bucket}: CORS for ${env.CORS_ORIGINS.join(', ')}`);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(
    `storage:init failed: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
