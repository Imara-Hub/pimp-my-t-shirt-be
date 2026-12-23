import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile, open } from 'node:fs/promises';
import path from 'node:path';
import { contentDisposition } from './s3.js';
import {
  assertSafeKey,
  type Bucket,
  type PresignedUpload,
  type SignedDownload,
  type StorageProvider,
  type StoredObject,
} from './types.js';

interface Meta {
  contentType: string | null;
  cacheControl?: string;
}

export interface SignedRequest {
  method: 'PUT' | 'GET';
  bucket: Bucket;
  key: string;
  expires: number;
  contentType: string;
  contentLength: string;
  downloadName: string;
}

/**
 * Files on disk, for tests and `yarn test:api` only (refused in production by env validation).
 * Links point at this API's /dev-storage routes and are signed with a key that lives only in memory,
 * so they behave like presigned S3 links: wrong signature, expired, other type or size are refused.
 */
export class LocalStorage implements StorageProvider {
  private readonly secret = randomBytes(32);

  constructor(
    readonly root: string,
    private readonly baseUrl: string,
  ) {}

  filePath(bucket: Bucket, key: string): string {
    assertSafeKey(key);
    const bucketRoot = path.resolve(this.root, bucket);
    const full = path.resolve(bucketRoot, ...key.split('/'));
    if (!full.startsWith(bucketRoot + path.sep)) throw new Error('Unsafe storage key');
    return full;
  }

  private sign(r: SignedRequest): string {
    const payload = [
      r.method,
      r.bucket,
      r.key,
      r.expires,
      r.contentType,
      r.contentLength,
      r.downloadName,
    ];
    return createHmac('sha256', this.secret).update(payload.join('\n')).digest('base64url');
  }

  /** True when `signature` matches the request and it has not expired. */
  verify(r: SignedRequest, signature: string, now = Date.now()): boolean {
    if (!Number.isFinite(r.expires) || r.expires * 1000 < now) return false;
    const expected = Buffer.from(this.sign(r));
    const given = Buffer.from(signature);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  private url(r: SignedRequest): string {
    const q = new URLSearchParams({ expires: String(r.expires) });
    if (r.method === 'PUT') {
      q.set('ct', r.contentType);
      q.set('len', r.contentLength);
    }
    if (r.downloadName) q.set('name', r.downloadName);
    q.set('sig', this.sign(r));
    return `${this.baseUrl.replace(/\/+$/, '')}/dev-storage/${r.bucket}/${r.key}?${q.toString()}`;
  }

  presignUpload(input: {
    bucket: Bucket;
    key: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds: number;
  }): Promise<PresignedUpload> {
    assertSafeKey(input.key);
    const expires = Math.floor(Date.now() / 1000) + input.expiresInSeconds;
    const url = this.url({
      method: 'PUT',
      bucket: input.bucket,
      key: input.key,
      expires,
      contentType: input.contentType,
      contentLength: String(input.contentLength),
      downloadName: '',
    });
    return Promise.resolve({
      url,
      method: 'PUT',
      headers: { 'Content-Type': input.contentType },
      expiresAt: new Date(expires * 1000),
    });
  }

  presignDownload(input: {
    key: string;
    expiresInSeconds: number;
    downloadName?: string;
  }): Promise<SignedDownload> {
    assertSafeKey(input.key);
    const expires = Math.floor(Date.now() / 1000) + input.expiresInSeconds;
    const url = this.url({
      method: 'GET',
      bucket: 'private',
      key: input.key,
      expires,
      contentType: '',
      contentLength: '',
      downloadName: input.downloadName ?? '',
    });
    return Promise.resolve({ url, expiresAt: new Date(expires * 1000) });
  }

  async readMeta(bucket: Bucket, key: string): Promise<Meta | null> {
    try {
      return JSON.parse(await readFile(`${this.filePath(bucket, key)}.meta.json`, 'utf8')) as Meta;
    } catch {
      return null;
    }
  }

  async head(bucket: Bucket, key: string): Promise<StoredObject | null> {
    try {
      const s = await stat(this.filePath(bucket, key));
      return { size: s.size, contentType: (await this.readMeta(bucket, key))?.contentType ?? null };
    } catch {
      return null;
    }
  }

  async read(bucket: Bucket, key: string, firstBytes?: number): Promise<Buffer | null> {
    const file = this.filePath(bucket, key);
    try {
      if (!firstBytes) return await readFile(file);
      const handle = await open(file, 'r');
      try {
        const buf = Buffer.alloc(firstBytes);
        const { bytesRead } = await handle.read(buf, 0, firstBytes, 0);
        return buf.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }

  async put(input: {
    bucket: Bucket;
    key: string;
    body: Buffer;
    contentType: string;
    cacheControl?: string;
  }): Promise<void> {
    const file = this.filePath(input.bucket, input.key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, input.body);
    await this.writeMeta(input.bucket, input.key, {
      contentType: input.contentType,
      ...(input.cacheControl ? { cacheControl: input.cacheControl } : {}),
    });
  }

  async writeMeta(bucket: Bucket, key: string, meta: Meta): Promise<void> {
    await writeFile(`${this.filePath(bucket, key)}.meta.json`, JSON.stringify(meta));
  }

  async delete(bucket: Bucket, key: string): Promise<void> {
    const file = this.filePath(bucket, key);
    await rm(file, { force: true });
    await rm(`${file}.meta.json`, { force: true });
  }

  publicUrl(key: string): string {
    assertSafeKey(key);
    return `${this.baseUrl.replace(/\/+$/, '')}/dev-storage/public/${key}`;
  }

  contentDispositionFor(name: string): string {
    return contentDisposition(name);
  }
}
