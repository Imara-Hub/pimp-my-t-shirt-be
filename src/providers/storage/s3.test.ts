import { randomUUID } from 'node:crypto';
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { beforeAll, describe, expect, it } from 'vitest';
import { S3Storage, type S3StorageConfig } from './s3.js';

/**
 * Runs the S3 adapter against a real S3-compatible server: the local SeaweedFS from `yarn db:up`
 * (`yarn test:s3`). Vitest runs without it by default, so the main suite needs no Docker.
 */
const endpoint = process.env.S3_TEST_ENDPOINT;

describe.runIf(endpoint)('S3Storage against a real S3 server', () => {
  const config: S3StorageConfig = {
    endpoint: endpoint ?? '',
    region: 'auto',
    accessKeyId: process.env.S3_TEST_ACCESS_KEY_ID ?? 'local-dev-access-key',
    secretAccessKey:
      process.env.S3_TEST_SECRET_ACCESS_KEY ?? 'local-dev-secret-key-not-for-production',
    publicBucket: 'pmt-public',
    privateBucket: 'pmt-private',
    publicBaseUrl: `${endpoint}/pmt-public`,
    forcePathStyle: true,
  };
  const storage = new S3Storage(config);
  const id = randomUUID();

  beforeAll(async () => {
    const client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    });
    for (const Bucket of [config.publicBucket, config.privateBucket]) {
      await client
        .send(new HeadBucketCommand({ Bucket }))
        .catch(() => client.send(new CreateBucketCommand({ Bucket })));
    }
  });

  it('presigned upload: exact type and size work; more bytes or another type are refused', async () => {
    const body = Buffer.from('exactly these bytes');
    const key = `staging/${id}`;
    const target = await storage.presignUpload({
      bucket: 'private',
      key,
      contentType: 'image/png',
      contentLength: body.length,
      expiresInSeconds: 60,
    });
    const send = (b: Buffer, type: string) =>
      fetch(target.url, {
        method: 'PUT',
        headers: { 'Content-Type': type },
        body: new Uint8Array(b),
      });
    expect((await send(Buffer.concat([body, Buffer.alloc(1000)]), 'image/png')).status).toBe(403);
    expect((await send(body, 'text/html')).status).toBe(403);
    expect((await send(body, 'image/png')).status).toBe(200);
    expect(await storage.head('private', key)).toMatchObject({ size: body.length });
    expect((await storage.read('private', key, 7))?.toString()).toBe('exactly');
    expect((await storage.read('private', key))?.equals(body)).toBe(true);
  });

  it('private files: refused without a signature; the signed link works, then expires', async () => {
    const key = `designs/${id}`;
    await storage.put({
      bucket: 'private',
      key,
      body: Buffer.from('%PDF-1.4'),
      contentType: 'application/pdf',
    });
    expect((await fetch(`${endpoint}/pmt-private/${key}`)).status).toBe(403);
    const link = await storage.presignDownload({
      key,
      expiresInSeconds: 1,
      downloadName: 'my design.pdf',
    });
    const res = await fetch(link.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('my design.pdf');
    await new Promise((r) => setTimeout(r, 2500));
    expect((await fetch(link.url)).status).toBe(403);
  });

  it('public files are readable by anyone at publicUrl', async () => {
    const key = `products/${id}/large.webp`;
    await storage.put({
      bucket: 'public',
      key,
      body: Buffer.from('webp'),
      contentType: 'image/webp',
      cacheControl: 'public, max-age=31536000, immutable',
    });
    const res = await fetch(storage.publicUrl(key));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
  });

  it('missing files: head and read give null; delete is not an error', async () => {
    expect(await storage.head('private', `staging/missing-${id}`)).toBeNull();
    expect(await storage.read('private', `staging/missing-${id}`)).toBeNull();
    await expect(storage.delete('private', `staging/missing-${id}`)).resolves.toBeUndefined();
    await storage.delete('private', `staging/${id}`);
    expect(await storage.head('private', `staging/${id}`)).toBeNull();
  });
});
