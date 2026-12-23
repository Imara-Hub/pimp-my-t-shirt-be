import type { ProductRecord, VariantRecord } from './model.js';

/**
 * Price rules (rule 2: always worked out here, never taken from the client). A variant's price,
 * compare-at price and cost are its own override, or else the product's.
 */
export const variantPrice = (v: VariantRecord, p: ProductRecord): number => v.price ?? p.price;

export const variantCost = (v: VariantRecord, p: ProductRecord): number | null => v.cost ?? p.cost;

/** A "was" price is only shown when it is higher than the price it is compared with. */
export function shownCompareAt(compareAt: number | null, price: number | null): number | null {
  return compareAt !== null && price !== null && compareAt > price ? compareAt : null;
}

export const variantCompareAt = (v: VariantRecord, p: ProductRecord): number | null =>
  shownCompareAt(v.compareAtPrice ?? p.compareAtPrice, variantPrice(v, p));
