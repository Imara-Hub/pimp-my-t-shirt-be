import { Types } from 'mongoose';
import request from 'supertest';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../http/app.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { AuditEntryModel } from '../audit/model.js';
import { ShopSettingsModel } from '../settings/model.js';
import { getSettings, updateSettings } from '../settings/service.js';
import { StaffModel } from '../staff/model.js';
import { withTransaction } from '../../lib/transactions.js';
import { UploadModel, UploadStatus, type UploadRecord } from './model.js';
import { UPLOAD_RULES, UploadPurpose } from './rules.js';
import * as uploads from './service.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, fieldsOf, gql } from '../../../test/helpers/graphql.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { pathOf, removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const app = createApp();
let storage: LocalStorage;

beforeAll(async () => {
  await connectTestDb();
  storage = await useTempStorage();
});
afterAll(async () => {
  await removeTempStorage(storage);
  await disconnectTestDb();
});
beforeEach(async () => {
  await UploadModel.deleteMany({});
  await StaffModel.deleteMany({});
  await ShopSettingsModel.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await resetRateLimits();
});

// --- fixtures -------------------------------------------------------------------------------

async function png(width = 2400, height = 1200): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 60 } } })
    .png()
    .toBuffer();
}

/** A JPEG with EXIF data (camera, GPS-like text) and orientation 6 (rotated 90°). */
async function jpegWithExif(): Promise<Buffer> {
  return sharp({ create: { width: 800, height: 400, channels: 3, background: '#3366cc' } })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .withExifMerge({ IFD0: { Make: 'SecretCam', Copyright: 'GPS -6.8 39.28' } })
    .toBuffer();
}

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n');
const NOT_AN_IMAGE = Buffer.from('<html><script>alert("this is not a png")</script></html>');

/** PUTs bytes to a presigned upload link on the local storage routes. */
async function put(url: string, body: Buffer, contentType: string) {
  return request(app).put(pathOf(url)).set('Content-Type', contentType).send(body);
}

async function uploadImage(
  owner: Parameters<typeof actorOf>[0],
  body: Buffer,
  opts: { purpose?: UploadPurpose; declaredType?: string; sendType?: string } = {},
) {
  const declaredType = opts.declaredType ?? 'image/png';
  const target = await uploads.requestImageUpload(actorOf(owner), {
    purpose: opts.purpose ?? UploadPurpose.PRODUCT_PHOTO,
    contentType: declaredType,
    size: body.length,
    fileName: 'shirt.png',
  });
  const res = await put(target.url, body, opts.sendType ?? declaredType);
  expect(res.status).toBe(200);
  return target;
}

async function uploadDesign(
  body: Buffer,
  contentType = 'application/pdf',
  fileName = 'my design.pdf',
) {
  const target = await uploads.requestDesignUpload(
    { contentType, size: body.length, fileName },
    { ip: '10.0.0.1' },
  );
  const res = await put(target.url, body, contentType);
  expect(res.status).toBe(200);
  return target;
}

const stored = (id: string) => UploadModel.findById(id).lean<UploadRecord>();

// --- tests ----------------------------------------------------------------------------------

describe('product photos', () => {
  it('a real PNG becomes WebP versions in the public bucket; the staged original is deleted', async () => {
    const owner = await insertStaff('OWNER');
    const body = await png(2400, 1200);
    const target = await uploadImage(owner, body);
    const ready = await uploads.completeImageUpload(actorOf(owner), target.uploadId);

    expect(ready).toMatchObject({
      status: 'READY',
      contentType: 'image/png',
      size: body.length,
      width: 2400,
      height: 1200,
    });
    const large = ready.variants.find((v) => v.name === 'large')!;
    const thumb = ready.variants.find((v) => v.name === 'thumb')!;
    expect([large.width, large.height]).toEqual([1600, 800]);
    expect([thumb.width, thumb.height]).toEqual([400, 200]);

    const res = await request(app).get(pathOf(uploads.imageUrls(ready).url!));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/webp');
    expect(res.headers['cache-control']).toContain('immutable');
    expect((await sharp(res.body as Buffer).metadata()).format).toBe('webp');
    expect(await storage.head('private', ready.storageKey)).toBeNull();
  });

  it('removes EXIF data and applies the orientation', async () => {
    const owner = await insertStaff('MANAGER');
    const target = await uploadImage(owner, await jpegWithExif(), { declaredType: 'image/jpeg' });
    const ready = await uploads.completeImageUpload(actorOf(owner), target.uploadId);
    expect([ready.width, ready.height]).toEqual([400, 800]);
    const large = await storage.read('public', ready.variants[0]!.key);
    const meta = await sharp(large!).metadata();
    expect(meta.exif).toBeUndefined();
    expect([meta.width, meta.height]).toEqual([400, 800]);
    expect(large!.toString('latin1')).not.toContain('SecretCam');
  });

  it('if deleting the staged original fails, the upload is still READY and the call succeeds', async () => {
    const owner = await insertStaff('OWNER');
    const target = await uploadImage(owner, await png(100, 100));
    const del = vi.spyOn(storage, 'delete').mockRejectedValueOnce(new Error('storage hiccup'));
    try {
      const ready = await uploads.completeImageUpload(actorOf(owner), target.uploadId);
      expect(ready.status).toBe('READY');
    } finally {
      del.mockRestore();
    }
    expect((await stored(target.uploadId))?.status).toBe('READY');
  });

  it('small images are not enlarged', async () => {
    const owner = await insertStaff('OWNER');
    const target = await uploadImage(owner, await png(300, 200));
    const ready = await uploads.completeImageUpload(actorOf(owner), target.uploadId);
    expect(ready.variants.map((v) => [v.name, v.width, v.height])).toEqual([
      ['large', 300, 200],
      ['thumb', 300, 200],
    ]);
  });

  it('done when: a fake .png (really HTML) is rejected with INVALID_FILE_TYPE and deleted', async () => {
    const owner = await insertStaff('OWNER');
    const target = await uploadImage(owner, NOT_AN_IMAGE);
    await expect(
      uploads.completeImageUpload(actorOf(owner), target.uploadId),
    ).rejects.toMatchObject({
      code: 'INVALID_FILE_TYPE',
    });
    const record = await stored(target.uploadId);
    expect(record).toMatchObject({
      status: 'REJECTED',
      rejectReason: 'INVALID_FILE_TYPE',
      variants: [],
    });
    expect(await storage.head('private', record!.storageKey)).toBeNull();
    // Asking again gives the same answer.
    await expect(
      uploads.completeImageUpload(actorOf(owner), target.uploadId),
    ).rejects.toMatchObject({
      code: 'INVALID_FILE_TYPE',
    });
  });

  it('a PDF declared as an image is rejected', async () => {
    const owner = await insertStaff('OWNER');
    const target = await uploadImage(owner, PDF);
    await expect(
      uploads.completeImageUpload(actorOf(owner), target.uploadId),
    ).rejects.toMatchObject({
      code: 'INVALID_FILE_TYPE',
    });
  });

  it('a truncated PNG (right signature, broken data) is rejected', async () => {
    const owner = await insertStaff('OWNER');
    const broken = (await png(500, 500)).subarray(0, 120);
    const target = await uploadImage(owner, broken);
    await expect(
      uploads.completeImageUpload(actorOf(owner), target.uploadId),
    ).rejects.toMatchObject({
      code: 'INVALID_FILE_TYPE',
    });
  });

  it('completing before the file arrives: UPLOAD_NOT_RECEIVED, and it can be completed later', async () => {
    const owner = await insertStaff('OWNER');
    const body = await png(100, 100);
    const target = await uploads.requestImageUpload(actorOf(owner), {
      purpose: 'PRODUCT_PHOTO',
      contentType: 'image/png',
      size: body.length,
      fileName: 'a.png',
    });
    await expect(
      uploads.completeImageUpload(actorOf(owner), target.uploadId),
    ).rejects.toMatchObject({
      code: 'UPLOAD_NOT_RECEIVED',
    });
    expect((await stored(target.uploadId))?.status).toBe('PENDING');
    await put(target.url, body, 'image/png');
    expect((await uploads.completeImageUpload(actorOf(owner), target.uploadId)).status).toBe(
      'READY',
    );
  });

  it('completing twice returns the same result; parallel completes process it once', async () => {
    const owner = await insertStaff('OWNER');
    const target = await uploadImage(owner, await png(600, 600));
    const put = vi.spyOn(storage, 'put');
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => uploads.completeImageUpload(actorOf(owner), target.uploadId)),
    );
    const variantWrites = put.mock.calls.length;
    put.mockRestore();
    expect(variantWrites).toBe(2); // large + thumb, once
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'UPLOAD_PROCESSING' });
    }
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const again = await uploads.completeImageUpload(actorOf(owner), target.uploadId);
    expect(again.status).toBe('READY');
  });

  it.each([
    [{ contentType: 'image/gif' }, 'contentType'],
    [{ contentType: 'image/svg+xml' }, 'contentType'],
    [{ contentType: 'application/pdf' }, 'contentType'],
    [{ size: 10 * 1024 * 1024 + 1 }, 'size'],
    [{ size: 0 }, 'size'],
    [{ size: 1.5 }, 'size'],
    [{ fileName: '' }, 'fileName'],
  ])('requestImageUpload rejects %j', async (change, field) => {
    const owner = await insertStaff('OWNER');
    const err = await uploads
      .requestImageUpload(actorOf(owner), {
        purpose: 'PRODUCT_PHOTO',
        contentType: 'image/png',
        size: 1000,
        fileName: 'a.png',
        ...change,
      })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BAD_USER_INPUT' });
    expect(Object.keys(fieldsOf(err))).toContain(field);
    expect(await UploadModel.countDocuments()).toBe(0);
  });

  it('MANAGER cannot upload or complete a shop logo', async () => {
    const owner = await insertStaff('OWNER');
    const manager = await insertStaff('MANAGER');
    await expect(
      uploads.requestImageUpload(actorOf(manager), {
        purpose: 'SHOP_LOGO',
        contentType: 'image/png',
        size: 100,
        fileName: 'logo.png',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const target = await uploadImage(owner, await png(100, 100), { purpose: 'SHOP_LOGO' });
    await expect(
      uploads.completeImageUpload(actorOf(manager), target.uploadId),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('completeImageUpload does not accept a design upload id', async () => {
    const owner = await insertStaff('OWNER');
    const design = await uploadDesign(PDF);
    await expect(
      uploads.completeImageUpload(actorOf(owner), design.uploadId),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('the upload link', () => {
  it('refuses more bytes than declared, a different type and a changed signature', async () => {
    const owner = await insertStaff('OWNER');
    const body = await png(100, 100);
    const target = await uploads.requestImageUpload(actorOf(owner), {
      purpose: 'PRODUCT_PHOTO',
      contentType: 'image/png',
      size: body.length,
      fileName: 'a.png',
    });
    expect(
      (await put(target.url, Buffer.concat([body, Buffer.alloc(5000)]), 'image/png')).status,
    ).toBe(403);
    expect((await put(target.url, body, 'text/html')).status).toBe(403);
    expect((await put(target.url.replace(/sig=[^&]+/, 'sig=AAAA'), body, 'image/png')).status).toBe(
      403,
    );
    expect((await put(target.url.replace('staging/', 'designs/'), body, 'image/png')).status).toBe(
      403,
    );
    expect(await storage.head('private', `staging/${target.uploadId}`)).toBeNull();
    expect((await put(target.url, body, 'image/png')).status).toBe(200);
  });

  it('an expired link is refused', async () => {
    const owner = await insertStaff('OWNER');
    const body = await png(50, 50);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const target = await uploads.requestImageUpload(actorOf(owner), {
        purpose: 'PRODUCT_PHOTO',
        contentType: 'image/png',
        size: body.length,
        fileName: 'a.png',
      });
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      expect((await put(target.url, body, 'image/png')).status).toBe(403);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a file replaced after upload with another size is rejected (FILE_SIZE_MISMATCH)', async () => {
    const owner = await insertStaff('OWNER');
    const target = await uploadImage(owner, await png(100, 100));
    await storage.put({
      bucket: 'private',
      key: `staging/${target.uploadId}`,
      body: await png(300, 300),
      contentType: 'image/png',
    });
    await expect(
      uploads.completeImageUpload(actorOf(owner), target.uploadId),
    ).rejects.toMatchObject({
      code: 'FILE_SIZE_MISMATCH',
    });
  });
});

describe('customer designs', () => {
  it('PDF, PNG, JPEG and WebP are kept unchanged in the private bucket', async () => {
    const files: [Buffer, string][] = [
      [PDF, 'application/pdf'],
      [await png(3000, 3000), 'image/png'],
      [
        await sharp(await png(200, 200))
          .jpeg()
          .toBuffer(),
        'image/jpeg',
      ],
      [
        await sharp(await png(200, 200))
          .webp()
          .toBuffer(),
        'image/webp',
      ],
    ];
    for (const [body, type] of files) {
      const target = await uploadDesign(body, type, 'design');
      const ready = await uploads.completeDesignUpload(
        { uploadId: target.uploadId, uploadKey: target.uploadKey },
        { ip: '10.0.0.1' },
      );
      expect(ready).toMatchObject({ status: 'READY', contentType: type, variants: [] });
      expect((await storage.read('private', ready.storageKey))!.equals(body)).toBe(true);
    }
  });

  it('a text file named .png is rejected and deleted', async () => {
    const target = await uploadDesign(NOT_AN_IMAGE, 'image/png', 'design.png');
    await expect(
      uploads.completeDesignUpload(
        { uploadId: target.uploadId, uploadKey: target.uploadKey },
        { ip: '10.0.0.1' },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_FILE_TYPE' });
    expect(await storage.head('private', `designs/${target.uploadId}`)).toBeNull();
  });

  it('a wrong upload key looks like an unknown upload', async () => {
    const target = await uploadDesign(PDF);
    await expect(
      uploads.completeDesignUpload(
        { uploadId: target.uploadId, uploadKey: 'guessed-key' },
        { ip: '10.0.0.1' },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await stored(target.uploadId))?.status).toBe('PENDING');
    const record = await stored(target.uploadId);
    expect(record?.uploadKeyHash).not.toContain(target.uploadKey);
  });

  it('rejects SVG, HTML and files over 50 MB when requesting', async () => {
    for (const input of [
      { contentType: 'image/svg+xml', size: 100, fileName: 'a.svg' },
      { contentType: 'text/html', size: 100, fileName: 'a.html' },
      {
        contentType: 'application/pdf',
        size: UPLOAD_RULES.CUSTOMER_DESIGN.maxBytes + 1,
        fileName: 'a.pdf',
      },
    ]) {
      await expect(uploads.requestDesignUpload(input, { ip: '10.0.0.2' })).rejects.toMatchObject({
        code: 'BAD_USER_INPUT',
      });
    }
  });

  it('control characters and slashes in the file name are replaced', async () => {
    const target = await uploadDesign(PDF, 'application/pdf', '../../etc/pass\u0000wd.pdf');
    expect((await stored(target.uploadId))?.fileName).toBe('.._.._etc_pass_wd.pdf');
  });

  it('direction-override characters in the file name are replaced', async () => {
    const target = await uploadDesign(PDF, 'application/pdf', 'design\u202Efdp.exe');
    expect((await stored(target.uploadId))?.fileName).toBe('design_fdp.exe');
  });

  it('10 design uploads per hour per IP, then TOO_MANY_REQUESTS', async () => {
    const input = { contentType: 'application/pdf', size: PDF.length, fileName: 'd.pdf' };
    for (let i = 0; i < 10; i++) await uploads.requestDesignUpload(input, { ip: '10.9.9.9' });
    await expect(uploads.requestDesignUpload(input, { ip: '10.9.9.9' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    await expect(uploads.requestDesignUpload(input, { ip: '10.9.9.10' })).resolves.toBeDefined();
  });

  it('a browser on an allowed site may PUT uploads (CORS preflight, like a real bucket); others may not', async () => {
    const ok = await request(app)
      .options('/dev-storage/public/products/x')
      .set('Origin', 'http://localhost:3000')
      .set('Access-Control-Request-Method', 'PUT')
      .set('Access-Control-Request-Headers', 'content-type');
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(ok.headers['access-control-allow-methods']).toContain('PUT');
    const other = await request(app)
      .options('/dev-storage/public/products/x')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'PUT');
    expect(other.status).toBe(403);
    expect(other.headers['access-control-allow-origin']).toBeUndefined();

    const owner = await insertStaff('OWNER');
    const body = await png(40, 40);
    const target = await uploads.requestImageUpload(actorOf(owner), {
      purpose: UploadPurpose.PRODUCT_PHOTO,
      contentType: 'image/png',
      size: body.length,
      fileName: 'a.png',
    });
    const put = await request(app)
      .put(pathOf(target.url))
      .set('Origin', 'http://localhost:3000')
      .set('Content-Type', 'image/png')
      .send(body);
    expect(put.status).toBe(200);
    expect(put.headers['access-control-allow-origin']).toBe('http://localhost:3000');
  });

  it('done when: a design cannot be opened without a valid signed link', async () => {
    const target = await uploadDesign(PDF, 'application/pdf', 'logo design.pdf');
    await uploads.completeDesignUpload(
      { uploadId: target.uploadId, uploadKey: target.uploadKey },
      { ip: '10.0.0.1' },
    );
    const key = `designs/${target.uploadId}`;

    // No signature, a forged one, through the public bucket path, or with the upload link: all refused.
    expect((await request(app).get(`/dev-storage/private/${key}`)).status).toBe(403);
    expect(
      (await request(app).get(`/dev-storage/private/${key}?expires=9999999999&sig=forged`)).status,
    ).toBe(403);
    expect((await request(app).get(`/dev-storage/public/${key}`)).status).toBe(404);
    expect((await request(app).get(pathOf(target.url))).status).toBe(403);

    const link = await uploads.designDownloadUrl(target.uploadId);
    expect(link.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(5 * 60 * 1000);
    const res = await request(app).get(pathOf(link.url)).buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('logo design.pdf');
    expect(Buffer.from(res.body as Buffer).equals(PDF)).toBe(true);

    // The same link with another file's key is refused.
    expect(
      (
        await request(app).get(
          pathOf(link.url).replace(target.uploadId, '64b000000000000000000000'),
        )
      ).status,
    ).toBe(403);
  });

  it('a signed link stops working after 5 minutes', async () => {
    const target = await uploadDesign(PDF);
    await uploads.completeDesignUpload(
      { uploadId: target.uploadId, uploadKey: target.uploadKey },
      { ip: '10.0.0.1' },
    );
    const link = await uploads.designDownloadUrl(target.uploadId);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 2000);
      expect((await request(app).get(pathOf(link.url))).status).toBe(403);
    } finally {
      vi.useRealTimers();
    }
  });

  it('no download link for a design that is not READY, or for a photo', async () => {
    const owner = await insertStaff('OWNER');
    const pending = await uploads.requestDesignUpload(
      { contentType: 'application/pdf', size: 100, fileName: 'a.pdf' },
      { ip: '10.0.0.3' },
    );
    await expect(uploads.designDownloadUrl(pending.uploadId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const photo = await uploadImage(owner, await png(50, 50));
    await uploads.completeImageUpload(actorOf(owner), photo.uploadId);
    await expect(uploads.designDownloadUrl(photo.uploadId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('over GraphQL', () => {
  it('full photo flow as MANAGER: request, PUT, complete, public URLs', async () => {
    const manager = await insertStaff('MANAGER');
    const { accessToken } = await loginAs(app, manager.email);
    const body = await png(1000, 500);
    const req = await gql<{
      requestImageUpload: {
        uploadId: string;
        url: string;
        method: string;
        headers: { name: string; value: string }[];
        maxBytes: number;
      };
    }>(
      app,
      `mutation R($input: RequestImageUploadInput!) { requestImageUpload(input: $input) { uploadId url method headers { name value } expiresAt maxBytes } }`,
      {
        input: {
          purpose: 'PRODUCT_PHOTO',
          contentType: 'image/png',
          size: body.length,
          fileName: 'tee.png',
        },
      },
      { token: accessToken },
    );
    expect(req.body.errors).toBeUndefined();
    const t = req.body.data!.requestImageUpload;
    expect(t).toMatchObject({
      method: 'PUT',
      headers: [{ name: 'Content-Type', value: 'image/png' }],
      maxBytes: 10 * 1024 * 1024,
    });
    expect((await put(t.url, body, 'image/png')).status).toBe(200);
    const done = await gql<{
      completeImageUpload: { status: string; url: string; thumbnailUrl: string; width: number };
    }>(
      app,
      `mutation C($id: ID!) { completeImageUpload(uploadId: $id) { id status contentType width height url thumbnailUrl } }`,
      { id: t.uploadId },
      { token: accessToken },
    );
    expect(done.body.data?.completeImageUpload).toMatchObject({ status: 'READY', width: 1000 });
    expect(
      (await request(app).get(pathOf(done.body.data!.completeImageUpload.thumbnailUrl))).status,
    ).toBe(200);
  });

  it('public design flow, then PRINT_OPERATOR gets the signed link; ORDER_STAFF cannot', async () => {
    const target = await uploadDesign(PDF);
    const done = await gql<{ completeDesignUpload: { status: string } }>(
      app,
      `mutation C($id: ID!, $key: String!) { completeDesignUpload(uploadId: $id, uploadKey: $key) { id status contentType fileName } }`,
      { id: target.uploadId, key: target.uploadKey },
    );
    expect(done.body.data?.completeDesignUpload.status).toBe('READY');

    const printer = await insertStaff('PRINT_OPERATOR');
    const { accessToken } = await loginAs(app, printer.email);
    const link = await gql<{ designDownloadUrl: { url: string } }>(
      app,
      `query D($id: ID!) { designDownloadUrl(uploadId: $id) { url expiresAt } }`,
      { id: target.uploadId },
      { token: accessToken },
    );
    expect((await request(app).get(pathOf(link.body.data!.designDownloadUrl.url))).status).toBe(
      200,
    );

    const clerk = await insertStaff('ORDER_STAFF');
    const clerkLogin = await loginAs(app, clerk.email);
    const denied = await gql(
      app,
      `query D($id: ID!) { designDownloadUrl(uploadId: $id) { url } }`,
      { id: target.uploadId },
      { token: clerkLogin.accessToken },
    );
    expect(errorCode(denied)).toBe('FORBIDDEN');
  });
});

describe('shop logo through settings', () => {
  async function readyLogo(owner: Awaited<ReturnType<typeof insertStaff>>) {
    const target = await uploadImage(owner, await png(1200, 1200), { purpose: 'SHOP_LOGO' });
    return uploads.completeImageUpload(actorOf(owner), target.uploadId);
  }

  it('sets the logo, shows its URLs publicly, audits it, and frees the old logo when replaced', async () => {
    const owner = await insertStaff('OWNER');
    const first = await readyLogo(owner);
    await updateSettings(actorOf(owner), { logoUploadId: first._id.toString() });

    const shop = await gql<{ shop: { logoUrl: string; logoThumbnailUrl: string } }>(
      app,
      `{ shop { logoUrl logoThumbnailUrl } }`,
    );
    expect(shop.body.data?.shop.logoUrl).toContain(`shop/${first._id.toString()}/large.webp`);
    expect((await request(app).get(pathOf(shop.body.data!.shop.logoThumbnailUrl))).status).toBe(
      200,
    );
    expect((await stored(first._id.toString()))?.attachedTo).toEqual({
      type: 'ShopSettings',
      id: 'shop',
    });

    const second = await readyLogo(owner);
    await updateSettings(actorOf(owner), { logoUploadId: second._id.toString() });
    expect((await stored(first._id.toString()))?.attachedAt).toBeNull();
    expect((await stored(second._id.toString()))?.attachedAt).toBeInstanceOf(Date);

    const entries = await AuditEntryModel.find({ action: 'settings.update' })
      .sort({ _id: 1 })
      .lean();
    expect(entries[1]?.before).toMatchObject({ logoUploadId: first._id.toString() });
    expect(entries[1]?.after).toMatchObject({ logoUploadId: second._id.toString() });

    await updateSettings(actorOf(owner), { logoUploadId: null });
    expect((await getSettings()).logoKey).toBeNull();
    expect((await stored(second._id.toString()))?.attachedAt).toBeNull();
  });

  it('a product photo, a pending upload or a rejected one cannot be the logo', async () => {
    const owner = await insertStaff('OWNER');
    const photo = await uploadImage(owner, await png(100, 100));
    await uploads.completeImageUpload(actorOf(owner), photo.uploadId);
    const pending = await uploads.requestImageUpload(actorOf(owner), {
      purpose: 'SHOP_LOGO',
      contentType: 'image/png',
      size: 100,
      fileName: 'l.png',
    });
    for (const id of [photo.uploadId, pending.uploadId, '64b000000000000000000000']) {
      await expect(updateSettings(actorOf(owner), { logoUploadId: id })).rejects.toMatchObject({
        code: 'UPLOAD_NOT_USABLE',
      });
    }
    expect((await getSettings()).logoUploadId).toBeNull();
  });

  it('an upload used somewhere else cannot be attached again', async () => {
    const owner = await insertStaff('OWNER');
    const logo = await readyLogo(owner);
    await updateSettings(actorOf(owner), { logoUploadId: logo._id.toString() });
    await expect(
      withTransaction((session) =>
        uploads.attachUpload(
          { uploadId: logo._id, purpose: 'SHOP_LOGO', owner: { type: 'Elsewhere', id: '1' } },
          session,
        ),
      ),
    ).rejects.toMatchObject({ code: 'UPLOAD_NOT_USABLE' });
    // Saving the same logo again is fine.
    await expect(
      updateSettings(actorOf(owner), { logoUploadId: logo._id.toString(), holdMinutes: 12 }),
    ).resolves.toBeDefined();
  });
});

describe('cleanup of unattached uploads', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const age = (id: string, ms: number) =>
    UploadModel.collection.updateOne(
      { _id: new Types.ObjectId(id) },
      { $set: { createdAt: new Date(Date.now() - ms) } },
    );

  it('deletes old unattached uploads and their files; keeps attached and recent ones', async () => {
    const owner = await insertStaff('OWNER');
    const old = await uploadImage(owner, await png(100, 100));
    const oldReady = await uploads.completeImageUpload(actorOf(owner), old.uploadId);
    const oldPending = await uploadDesign(PDF);
    const recent = await uploadImage(owner, await png(100, 100));
    const logo = await uploadImage(owner, await png(100, 100), { purpose: 'SHOP_LOGO' });
    await uploads.completeImageUpload(actorOf(owner), logo.uploadId);
    await updateSettings(actorOf(owner), { logoUploadId: logo.uploadId });
    for (const id of [old.uploadId, oldPending.uploadId, logo.uploadId])
      await age(id, DAY + 60_000);

    expect(await uploads.cleanupUnattachedUploads()).toBe(2);
    expect(await stored(old.uploadId)).toBeNull();
    expect(await stored(oldPending.uploadId)).toBeNull();
    for (const v of oldReady.variants) expect(await storage.head('public', v.key)).toBeNull();
    expect(await storage.head('private', `designs/${oldPending.uploadId}`)).toBeNull();
    expect(await stored(recent.uploadId)).not.toBeNull();
    expect(await stored(logo.uploadId)).not.toBeNull();
  });

  it('two servers running it at once delete each upload exactly once', async () => {
    const owner = await insertStaff('OWNER');
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const t = await uploads.requestImageUpload(actorOf(owner), {
        purpose: 'PRODUCT_PHOTO',
        contentType: 'image/png',
        size: 10,
        fileName: `${i}.png`,
      });
      ids.push(t.uploadId);
    }
    for (const id of ids) await age(id, DAY + 60_000);
    const del = vi.spyOn(storage, 'delete');
    const [a, b, c] = await Promise.all([
      uploads.cleanupUnattachedUploads(),
      uploads.cleanupUnattachedUploads(),
      uploads.cleanupUnattachedUploads(),
    ]);
    const deletes = del.mock.calls.length;
    del.mockRestore();
    expect(a + b + c).toBe(12);
    expect(deletes).toBe(12); // one private file per upload, never twice
    expect(await UploadModel.countDocuments()).toBe(0);
  });

  it('an upload being cleaned up cannot be attached', async () => {
    const owner = await insertStaff('OWNER');
    const logo = await uploadImage(owner, await png(100, 100), { purpose: 'SHOP_LOGO' });
    await uploads.completeImageUpload(actorOf(owner), logo.uploadId);
    await UploadModel.updateOne(
      { _id: logo.uploadId },
      { $set: { cleanupClaimedAt: new Date(), cleanupToken: 'x' } },
    );
    await expect(
      updateSettings(actorOf(owner), { logoUploadId: logo.uploadId }),
    ).rejects.toMatchObject({
      code: 'UPLOAD_NOT_USABLE',
    });
  });

  it('an upload claimed by cleanup cannot be completed', async () => {
    const owner = await insertStaff('OWNER');
    const t = await uploadImage(owner, await png(100, 100));
    await UploadModel.updateOne(
      { _id: t.uploadId },
      { $set: { cleanupClaimedAt: new Date(), cleanupToken: 'x' } },
    );
    const put = vi.spyOn(storage, 'put');
    try {
      await expect(uploads.completeImageUpload(actorOf(owner), t.uploadId)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(put).not.toHaveBeenCalled();
    } finally {
      put.mockRestore();
    }
  });

  it('cleanup skips an old upload that is being processed right now', async () => {
    const owner = await insertStaff('OWNER');
    const t = await uploadImage(owner, await png(100, 100));
    await age(t.uploadId, DAY + 60_000);
    await UploadModel.updateOne(
      { _id: t.uploadId },
      { $set: { status: UploadStatus.PROCESSING, processingStartedAt: new Date() } },
    );
    expect(await uploads.cleanupUnattachedUploads()).toBe(0);
    expect(await stored(t.uploadId)).not.toBeNull();
  });

  it('a stale PROCESSING claim (server died) can be completed again', async () => {
    const owner = await insertStaff('OWNER');
    const t = await uploadImage(owner, await png(100, 100));
    await UploadModel.updateOne(
      { _id: t.uploadId },
      {
        $set: {
          status: UploadStatus.PROCESSING,
          processingStartedAt: new Date(Date.now() - 6 * 60 * 1000),
        },
      },
    );
    expect((await uploads.completeImageUpload(actorOf(owner), t.uploadId)).status).toBe('READY');
  });
});
