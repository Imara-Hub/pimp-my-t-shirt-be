import { escapeRegex } from './regex.js';

/** Removes accents ("Été" becomes "Ete"), for slugs and SKUs. */
export function foldAccents(text: string): string {
  return text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * A URL slug from any text: lower case, accents removed, anything else becomes "-".
 * "Kofia Nzuri - Été!" becomes "kofia-nzuri-ete". Never empty: falls back to `fallback`.
 */
export function slugify(text: string, fallback = 'item', maxLength = 80): string {
  const slug = foldAccents(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, maxLength)
    .replace(/^-+|-+$/g, '');
  return slug || fallback;
}

export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The first of base, base-2, base-3, ... that is not in `taken`. */
export function firstFreeSlug(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Regex matching base and base-N, for finding the slugs that could clash. */
export function slugFamilyRegex(base: string): RegExp {
  return new RegExp(`^${escapeRegex(base)}(?:-\\d+)?$`);
}
