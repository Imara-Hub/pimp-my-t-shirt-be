import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  assertSafeKey,
  type Bucket,
  type PresignedUpload,
  type SignedDownload,
  type StorageProvider,
  type StoredObject,
} from './types.js';

export interface S3StorageConfig {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBucket: string;
  privateBucket: string;
  /** e.g. https://cdn.example.co.tz (R2 custom domain) or http://localhost:8333/pmt-public */
  publicBaseUrl: string;
  forcePathStyle: boolean;
}

const isNotFound = (err: unknown) =>
  err instanceof S3ServiceException &&
  (err.name === 'NotFound' || err.name === 'NoSuchKey' || err.$metadata.httpStatusCode === 404);

/** Cloudflare R2 in production, SeaweedFS locally. */
export class S3Storage implements StorageProvider {
  private readonly client: S3Client;

  constructor(private readonly config: S3StorageConfig) {
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      // The SDK's default adds a checksum of an empty body to presigned links, which makes every
      // upload fail outside AWS. R2 does not need it either.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  private bucketName(bucket: Bucket): string {
    return bucket === 'public' ? this.config.publicBucket : this.config.privateBucket;
  }

  async presignUpload(input: {
    bucket: Bucket;
    key: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds: number;
  }): Promise<PresignedUpload> {
    assertSafeKey(input.key);
    const command = new PutObjectCommand({
      Bucket: this.bucketName(input.bucket),
      Key: input.key,
      ContentType: input.contentType,
      ContentLength: input.contentLength,
    });
    // Signing both headers means a different type or size is refused by the storage itself.
    const url = await getSignedUrl(this.client, command, {
      expiresIn: input.expiresInSeconds,
      signableHeaders: new Set(['content-type', 'content-length']),
    });
    return {
      url,
      method: 'PUT',
      headers: { 'Content-Type': input.contentType },
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    };
  }

  async presignDownload(input: {
    key: string;
    expiresInSeconds: number;
    downloadName?: string;
  }): Promise<SignedDownload> {
    assertSafeKey(input.key);
    const command = new GetObjectCommand({
      Bucket: this.config.privateBucket,
      Key: input.key,
      ...(input.downloadName
        ? { ResponseContentDisposition: contentDisposition(input.downloadName) }
        : {}),
    });
    const url = await getSignedUrl(this.client, command, { expiresIn: input.expiresInSeconds });
    return { url, expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000) };
  }

  async head(bucket: Bucket, key: string): Promise<StoredObject | null> {
    assertSafeKey(key);
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucketName(bucket), Key: key }),
      );
      return { size: res.ContentLength ?? 0, contentType: res.ContentType ?? null };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async read(bucket: Bucket, key: string, firstBytes?: number): Promise<Buffer | null> {
    assertSafeKey(key);
    try {
      const res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucketName(bucket),
          Key: key,
          ...(firstBytes ? { Range: `bytes=0-${firstBytes - 1}` } : {}),
        }),
      );
      if (!res.Body) return null;
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async put(input: {
    bucket: Bucket;
    key: string;
    body: Buffer;
    contentType: string;
    cacheControl?: string;
  }): Promise<void> {
    assertSafeKey(input.key);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucketName(input.bucket),
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
        ...(input.cacheControl ? { CacheControl: input.cacheControl } : {}),
      }),
    );
  }

  async delete(bucket: Bucket, key: string): Promise<void> {
    assertSafeKey(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucketName(bucket), Key: key }));
  }

  publicUrl(key: string): string {
    return `${this.config.publicBaseUrl.replace(/\/+$/, '')}/${key}`;
  }
}

/** attachment; filename="..." with anything unusual replaced, plus the UTF-8 form. */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 150) || 'download';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name.slice(0, 150))}`;
}
