import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Router, type Request, type Response } from 'express';
import { getStorage, LocalStorage, type Bucket } from '../providers/storage/index.js';
import { currentRequestId } from '../lib/request-context.js';

/**
 * Stands in for S3 when STORAGE_DRIVER=local (tests and `yarn test:api`; refused in production).
 * Mounted before any body parser so uploads stream to disk.
 *
 *   PUT /dev-storage/:bucket/*key  signed upload: exact content type and size
 *   GET /dev-storage/public/*key   public files, no signature
 *   GET /dev-storage/private/*key  signed links only
 */
export function createDevStorageRouter(): Router {
  const router = Router();

  const fail = (res: Response, status: number, code: string, message: string) => {
    res.status(status).json({ error: { code, message, requestId: currentRequestId() ?? null } });
  };

  const target = (req: Request) => {
    const storage = getStorage();
    const param = req.params.bucket;
    const bucket: Bucket | null = param === 'public' || param === 'private' ? param : null;
    const raw = req.params.key as unknown;
    const key = Array.isArray(raw) ? raw.map(String).join('/') : typeof raw === 'string' ? raw : '';
    if (!(storage instanceof LocalStorage) || !bucket) {
      return null;
    }
    try {
      return { storage, bucket, key, file: storage.filePath(bucket, key) };
    } catch {
      return null;
    }
  };

  const q = (req: Request, name: string) => {
    const v = req.query[name];
    return typeof v === 'string' ? v : '';
  };

  router.put('/:bucket/*key', async (req, res) => {
    const t = target(req);
    if (!t) return fail(res, 404, 'NOT_FOUND', 'Not found');
    const request = {
      method: 'PUT' as const,
      bucket: t.bucket,
      key: t.key,
      expires: Number(q(req, 'expires')),
      contentType: q(req, 'ct'),
      contentLength: q(req, 'len'),
      downloadName: '',
    };
    if (!t.storage.verify(request, q(req, 'sig'))) {
      return fail(res, 403, 'FORBIDDEN', 'Invalid or expired upload link');
    }
    if ((req.headers['content-type'] ?? '') !== request.contentType) {
      return fail(res, 403, 'FORBIDDEN', 'Content-Type does not match the upload link');
    }
    if ((req.headers['content-length'] ?? '') !== request.contentLength) {
      return fail(res, 403, 'FORBIDDEN', 'Content-Length does not match the upload link');
    }

    const expected = Number(request.contentLength);
    const tmp = `${t.file}.${process.pid}.${Date.now()}.part`;
    await mkdir(path.dirname(t.file), { recursive: true });
    let received = 0;
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > expected) req.destroy();
    });
    try {
      await pipeline(req, createWriteStream(tmp));
    } catch {
      await rm(tmp, { force: true });
      if (!res.headersSent)
        fail(res, 400, 'BAD_REQUEST', 'Upload failed or was larger than declared');
      return;
    }
    if (received !== expected) {
      await rm(tmp, { force: true });
      return fail(res, 400, 'BAD_REQUEST', 'Upload size does not match the upload link');
    }
    await rename(tmp, t.file);
    await t.storage.writeMeta(t.bucket, t.key, { contentType: request.contentType });
    res.status(200).end();
  });

  router.get('/:bucket/*key', async (req, res) => {
    const t = target(req);
    if (!t) return fail(res, 404, 'NOT_FOUND', 'Not found');
    const name = q(req, 'name');
    if (t.bucket === 'private') {
      const ok = t.storage.verify(
        {
          method: 'GET',
          bucket: 'private',
          key: t.key,
          expires: Number(q(req, 'expires')),
          contentType: '',
          contentLength: '',
          downloadName: name,
        },
        q(req, 'sig'),
      );
      if (!ok) return fail(res, 403, 'FORBIDDEN', 'A valid signed link is required');
    }
    const head = await t.storage.head(t.bucket, t.key);
    if (!head) return fail(res, 404, 'NOT_FOUND', 'Not found');
    const meta = await t.storage.readMeta(t.bucket, t.key);
    res.setHeader('Content-Type', head.contentType ?? 'application/octet-stream');
    res.setHeader('Content-Length', String(head.size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (meta?.cacheControl) res.setHeader('Cache-Control', meta.cacheControl);
    if (name) res.setHeader('Content-Disposition', t.storage.contentDispositionFor(name));
    await pipeline(createReadStream(t.file), res);
  });

  return router;
}
