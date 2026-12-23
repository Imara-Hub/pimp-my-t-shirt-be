import sharp, { type Metadata, type Sharp } from 'sharp';

export interface ImageVariantSpec {
  name: string;
  /** Longest side in pixels. Smaller images are not enlarged. */
  maxSize: number;
  quality: number;
}

export interface ProcessedVariant {
  name: string;
  body: Buffer;
  width: number;
  height: number;
}

export class UnreadableImageError extends Error {
  override name = 'UnreadableImageError';
}

/** Rejects images above ~50 megapixels before decoding them (decompression bombs). */
const MAX_INPUT_PIXELS = 50_000_000;

/**
 * Turns an uploaded photo into WebP variants. Rotates by EXIF orientation first, and writes no
 * metadata, so camera details and GPS location never reach the public bucket.
 */
export async function toWebpVariants(
  input: Buffer,
  specs: readonly ImageVariantSpec[],
): Promise<{ width: number; height: number; variants: ProcessedVariant[] }> {
  let base: Sharp;
  let meta: Metadata;
  try {
    base = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' }).rotate();
    meta = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' }).metadata();
  } catch (err) {
    throw new UnreadableImageError((err as Error).message);
  }
  if (!meta.width || !meta.height) throw new UnreadableImageError('image has no dimensions');

  const variants: ProcessedVariant[] = [];
  for (const spec of specs) {
    try {
      const { data, info } = await base
        .clone()
        .resize({
          width: spec.maxSize,
          height: spec.maxSize,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: spec.quality })
        .toBuffer({ resolveWithObject: true });
      variants.push({ name: spec.name, body: data, width: info.width, height: info.height });
    } catch (err) {
      throw new UnreadableImageError((err as Error).message);
    }
  }
  // Orientation 5-8 means the stored pixels are rotated 90°.
  const swap = (meta.orientation ?? 1) >= 5;
  return {
    width: swap ? meta.height : meta.width,
    height: swap ? meta.width : meta.height,
    variants,
  };
}
