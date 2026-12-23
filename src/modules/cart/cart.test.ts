import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../http/app.js';
import { withTransaction } from '../../lib/transactions.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import {
  CART_CREATES_PER_IP,
  CART_WRITES_PER_IP,
  MAX_CART_LINES,
  MAX_LINE_QUANTITY,
} from '../../shared/cart.js';
import { AuditEntryModel } from '../audit/model.js';
import { VariantModel, type VariantRecord } from '../catalogue/model.js';
import * as catalogue from '../catalogue/service.js';
import * as delivery from '../delivery/service.js';
import { updateSettings } from '../settings/service.js';
import { StaffModel } from '../staff/model.js';
import { StockMovementModel } from '../stock/model.js';
import * as stock from '../stock/service.js';
import { CartModel } from './model.js';
import * as cart from './service.js';
import { actorOf, insertStaff } from '../../../test/helpers/auth.js';
import { buildProduct } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const app = createApp();
const meta = { ip: '203.0.113.9' };
let storage: LocalStorage;
let actor: ReturnType<typeof actorOf>;
let owner: ReturnType<typeof actorOf>;

beforeAll(async () => {
  await connectTestDb();
  storage = await useTempStorage();
});
afterAll(async () => {
  await removeTempStorage(storage);
  await disconnectTestDb();
});
beforeEach(async () => {
  for (const name of [
    'categories',
    'products',
    'product_slugs',
    'variants',
    'uploads',
    'stock_reservations',
    'settings',
    'carts',
    'delivery_zones',
  ]) {
    await VariantModel.db.collection(name).deleteMany({});
  }
  await StockMovementModel.collection.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
  actor = actorOf(await insertStaff('MANAGER'));
  owner = actorOf(await insertStaff('OWNER'));
});

// --- helpers ----------------------------------------------------------------------------------

/** A published product (price 25 000) with M and L, each with `onHand` on the shelf. */
async function stocked(onHand = 10, price = 25_000) {
  const { product } = await buildProduct(actor, { sizes: ['M', 'L'], price });
  const variants = await VariantModel.find({ productId: product._id }).sort({ _id: 1 }).lean();
  for (const v of variants) {
    if (onHand > 0) {
      await stock.receiveStock(actor, {
        variantId: v._id.toHexString(),
        quantity: onHand,
        reason: 'NEW_STOCK',
      });
    }
  }
  return { product, m: variants[0]!, l: variants[1]! };
}

const hex = (v: VariantRecord) => v._id.toHexString();

async function newCart() {
  return (await cart.createCart(meta)).token;
}

const add = (token: string, v: VariantRecord, quantity = 1) =>
  cart.addCartItem(token, { variantId: hex(v), quantity }, meta);

const quote = (token: string) => cart.quoteCart(token);
const codes = (q: cart.CartQuote) => q.issues.map((i) => i.code);

// --- done when --------------------------------------------------------------------------------

describe('done when: a price change shows up in the quote', () => {
  it('reports the old and new price, and is clean again once accepted', async () => {
    const { product, m } = await stocked();
    const token = await newCart();
    await add(token, m, 2);
    expect((await quote(token)).issues).toEqual([]);

    await catalogue.updateProduct(actor, product._id, { price: 27_000 });
    const q = await quote(token);
    expect(q.issues).toEqual([
      {
        code: 'PRICE_CHANGED',
        variantId: m._id,
        seenUnitPrice: 25_000,
        unitPrice: 27_000,
        quantityLeft: null,
      },
    ]);
    // The quote always uses today's price.
    expect([q.lines[0]!.unitPrice, q.lines[0]!.lineTotal, q.subtotal]).toEqual([
      27_000, 54_000, 54_000,
    ]);

    await cart.acceptCartChanges(token, meta);
    expect((await quote(token)).issues).toEqual([]);
  });

  it('a variant price override and a price cut are reported too', async () => {
    const { m, l } = await stocked();
    const token = await newCart();
    await add(token, m);
    await add(token, l);
    await catalogue.updateVariant(actor, m._id, { price: 30_000 });
    await catalogue.updateVariant(actor, l._id, { price: 20_000 });
    const q = await quote(token);
    expect(q.issues.map((i) => [i.code, i.seenUnitPrice, i.unitPrice])).toEqual([
      ['PRICE_CHANGED', 25_000, 30_000],
      ['PRICE_CHANGED', 25_000, 20_000],
    ]);
    expect(q.subtotal).toBe(50_000);
  });

  it('an item added after a price change has nothing to report', async () => {
    const { product, m, l } = await stocked();
    const token = await newCart();
    await add(token, m);
    await catalogue.updateProduct(actor, product._id, { price: 26_000 });
    await add(token, l); // added at today's price: no change to report for this one
    const q = await quote(token);
    expect(q.issues.map((i) => i.variantId?.toHexString())).toEqual([hex(m)]);
  });
});

// --- adding and changing lines ----------------------------------------------------------------

describe('cart lines', () => {
  it('adding the same item again adds the quantities', async () => {
    const { m } = await stocked();
    const token = await newCart();
    await add(token, m, 2);
    await add(token, m, 3);
    const q = await quote(token);
    expect(q.lines).toHaveLength(1);
    expect([q.lines[0]!.line.quantity, q.itemCount, q.subtotal]).toEqual([5, 5, 125_000]);
  });

  it('parallel adds of the same item from two tabs all count, in one line', async () => {
    const { m } = await stocked();
    const token = await newCart();
    await Promise.all(Array.from({ length: 8 }, () => add(token, m, 1)));
    const saved = (await cart.getCart(token)).lines;
    expect(saved).toHaveLength(1);
    expect(saved[0]!.quantity).toBe(8);
  });

  it('parallel adds never go over the per-item limit', async () => {
    const { m } = await stocked(50);
    const token = await newCart();
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => add(token, m, 3)));
    expect((await cart.getCart(token)).lines[0]!.quantity).toBeLessThanOrEqual(MAX_LINE_QUANTITY);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(6); // 6 x 3 = 18
  });

  it(`at most ${MAX_LINE_QUANTITY} of one item`, async () => {
    const { m } = await stocked(50);
    const token = await newCart();
    await add(token, m, 19);
    await expect(add(token, m, 2)).rejects.toMatchObject({
      code: 'CART_LIMIT',
      extensions: { details: { max: MAX_LINE_QUANTITY } },
    });
    await expect(add(token, m, 21)).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
  });

  it(`at most ${MAX_CART_LINES} different items`, async () => {
    const token = await newCart();
    const { m } = await stocked();
    const ids = Array.from({ length: MAX_CART_LINES }, () => new Types.ObjectId());
    await CartModel.updateOne(
      { tokenHash: { $exists: true } },
      {
        $set: {
          lines: ids.map((variantId) => ({
            variantId,
            quantity: 1,
            seenUnitPrice: 1,
            addedAt: new Date(),
          })),
        },
      },
    );
    await expect(add(token, m)).rejects.toMatchObject({ code: 'CART_LIMIT' });
  });

  it('refuses items that are not for sale', async () => {
    const draft = await buildProduct(actor, { publish: false });
    const draftVariant = (await VariantModel.findOne({ productId: draft.product._id }).lean())!;
    const { m, l } = await stocked();
    await catalogue.setVariantActive(actor, l._id, false);
    const token = await newCart();
    for (const v of [draftVariant, l]) {
      await expect(add(token, v)).rejects.toMatchObject({ code: 'PRODUCT_UNAVAILABLE' });
    }
    await expect(
      cart.addCartItem(token, { variantId: new Types.ObjectId().toHexString(), quantity: 1 }, meta),
    ).rejects.toMatchObject({ code: 'PRODUCT_UNAVAILABLE' });
    await add(token, m);
  });

  it('refuses more than there is, saying how many are left only then', async () => {
    const { m, l } = await stocked(3);
    await stock.writeOffStock(actor, { variantId: hex(l), quantity: 3, reason: 'DAMAGED' });
    const token = await newCart();
    await expect(add(token, m, 4)).rejects.toMatchObject({
      code: 'NOT_ENOUGH_STOCK',
      extensions: { details: { available: 3 } },
    });
    await expect(add(token, l)).rejects.toMatchObject({ code: 'OUT_OF_STOCK' });
    await add(token, m, 3);
  });

  it('setting a quantity, 0 removes; lowering is always allowed', async () => {
    const { m, l } = await stocked(5);
    const token = await newCart();
    await add(token, m, 4);
    await add(token, l, 1);
    await cart.setCartItemQuantity(token, { variantId: hex(m), quantity: 2 }, meta);
    await expect(
      cart.setCartItemQuantity(token, { variantId: hex(m), quantity: 6 }, meta),
    ).rejects.toMatchObject({ code: 'NOT_ENOUGH_STOCK' });
    // Stock fell below the line: the buyer can still lower it.
    await stock.adjustStock(actor, { variantId: hex(m), countedOnHand: 1, reason: 'STOCK_COUNT' });
    await cart.setCartItemQuantity(token, { variantId: hex(m), quantity: 1 }, meta);
    await cart.setCartItemQuantity(token, { variantId: hex(l), quantity: 0 }, meta);
    expect(
      (await cart.getCart(token)).lines.map((x) => [x.variantId.toHexString(), x.quantity]),
    ).toEqual([[hex(m), 1]]);
    await expect(
      cart.setCartItemQuantity(token, { variantId: hex(l), quantity: 1 }, meta),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('removing an item, twice, is fine', async () => {
    const { m } = await stocked();
    const token = await newCart();
    await add(token, m);
    await cart.removeCartItem(token, hex(m), meta);
    await cart.removeCartItem(token, hex(m), meta);
    expect((await quote(token)).lines).toEqual([]);
  });
});

// --- the quote --------------------------------------------------------------------------------

describe('quoteCart', () => {
  it('reports stock changes but never holds stock', async () => {
    const { m } = await stocked(5);
    const token = await newCart();
    await add(token, m, 4);
    expect(await VariantModel.findById(m._id).lean()).toMatchObject({ onHand: 5, reserved: 0 });

    // Another buyer checks out 3: only 2 left for this cart.
    await withTransaction((s) =>
      stock.reserveStock({ lines: [{ variantId: m._id, quantity: 3 }] }, s),
    );
    let q = await quote(token);
    expect(q.issues).toMatchObject([{ code: 'NOT_ENOUGH_STOCK', quantityLeft: 2 }]);
    expect(q.readyForCheckout).toBe(false);

    await stock.adjustStock(actor, { variantId: hex(m), countedOnHand: 3, reason: 'STOCK_COUNT' });
    q = await quote(token);
    expect(q.issues).toMatchObject([{ code: 'OUT_OF_STOCK', quantityLeft: null }]);
    expect(await VariantModel.findById(m._id).lean()).toMatchObject({ reserved: 3 });
  });

  it('items no longer for sale are reported and left out of the subtotal', async () => {
    const { product, m } = await stocked();
    const other = await stocked();
    const token = await newCart();
    await add(token, m, 1);
    await add(token, other.m, 2);
    await catalogue.setProductStatus(actor, product._id, 'ARCHIVED');
    const q = await quote(token);
    expect(q.lines.map((l) => [l.unitPrice, l.lineTotal])).toEqual([
      [null, 0],
      [25_000, 50_000],
    ]);
    expect(codes(q)).toEqual(['UNAVAILABLE']);
    expect(q.subtotal).toBe(50_000);

    // A switched-off category hides its products the same way.
    await catalogue.updateCategory(actor, other.product.categoryId, { active: false });
    expect(codes(await quote(token))).toEqual(['UNAVAILABLE', 'UNAVAILABLE']);
  });

  it('delivery fee, free delivery and payment methods come from the delivery quote', async () => {
    const { m } = await stocked();
    const zone = await delivery.createZone(actor, {
      name: { sw: 'Dar', en: 'Dar' },
      fee: 5_000,
      estimatedDays: { min: 1, max: 2 },
    });
    const token = await newCart();
    expect((await quote(token)).paymentMethods).toEqual([]);
    await add(token, m, 2);

    let q = await quote(token);
    expect([q.delivery, q.total, q.paymentMethods, q.readyForCheckout]).toEqual([
      null,
      50_000,
      ['ONLINE'],
      false,
    ]);

    await cart.setCartDelivery(token, { method: 'DELIVERY', zoneId: zone._id.toHexString() }, meta);
    q = await quote(token);
    expect([q.delivery!.fee, q.total, q.paymentMethods, q.readyForCheckout]).toEqual([
      5_000,
      55_000,
      ['ONLINE', 'PAY_ON_DELIVERY'],
      true,
    ]);

    await updateSettings(owner, { freeDeliveryMinAmount: 50_000, payOnDeliveryMaxAmount: 40_000 });
    q = await quote(token);
    expect([q.delivery!.fee, q.delivery!.freeDeliveryApplied, q.total, q.paymentMethods]).toEqual([
      0,
      true,
      50_000,
      ['ONLINE'],
    ]);

    await cart.setCartDelivery(token, { method: 'PICKUP' }, meta);
    expect((await quote(token)).delivery).toMatchObject({ method: 'PICKUP', fee: 0 });
  });

  it('a delivery option switched off after it was chosen becomes an issue', async () => {
    const { m } = await stocked();
    const zone = await delivery.createZone(actor, {
      name: { sw: 'Dar', en: 'Dar' },
      fee: 5_000,
      estimatedDays: { min: 1, max: 2 },
    });
    const token = await newCart();
    await add(token, m);
    await cart.setCartDelivery(token, { method: 'DELIVERY', zoneId: zone._id.toHexString() }, meta);
    await delivery.updateZone(actor, zone._id, { active: false });
    const q = await quote(token);
    expect([q.delivery, codes(q), q.total, q.readyForCheckout]).toEqual([
      null,
      ['DELIVERY_UNAVAILABLE'],
      25_000,
      false,
    ]);
    // And it cannot be chosen now.
    await expect(
      cart.setCartDelivery(token, { method: 'DELIVERY', zoneId: zone._id.toHexString() }, meta),
    ).rejects.toMatchObject({ code: 'DELIVERY_ZONE_UNAVAILABLE' });
    await updateSettings(owner, { pickupEnabled: false });
    await expect(cart.setCartDelivery(token, { method: 'PICKUP' }, meta)).rejects.toMatchObject({
      code: 'PICKUP_UNAVAILABLE',
    });
  });
});

// --- tokens and limits ------------------------------------------------------------------------

describe('cart tokens', () => {
  it('only the token is the way in; the database keeps only its hash', async () => {
    const { token } = await cart.createCart(meta);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const raw = await CartModel.collection.findOne({});
    expect(JSON.stringify(raw)).not.toContain(token);
    for (const wrong of [
      token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'),
      'short',
      '',
      42,
      null,
    ]) {
      await expect(cart.quoteCart(wrong)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  it('one cart never sees another', async () => {
    const { m, l } = await stocked();
    const a = await newCart();
    const b = await newCart();
    await add(a, m);
    await add(b, l, 2);
    expect((await quote(a)).lines.map((x) => x.line.variantId.toHexString())).toEqual([hex(m)]);
    expect((await quote(b)).lines.map((x) => x.line.variantId.toHexString())).toEqual([hex(l)]);
  });

  it('an expired cart is gone, and every change moves the expiry forward', async () => {
    const { m } = await stocked();
    const token = await newCart();
    await CartModel.updateOne({}, { $set: { expiresAt: new Date(Date.now() + 1000) } });
    await add(token, m);
    const after = (await cart.getCart(token)).expiresAt.getTime() - Date.now();
    expect(after).toBeGreaterThan(29 * 24 * 3600 * 1000);
    await CartModel.updateOne({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(quote(token)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('the per-IP limits leave room for a busy live from one carrier IP', () => {
    // At least a new cart every 5 seconds and several changes a second from one shared IP.
    expect(CART_CREATES_PER_IP).toBeGreaterThanOrEqual(120);
    expect(CART_WRITES_PER_IP).toBeGreaterThanOrEqual(1200);
  });

  it('creating carts is rate-limited per IP', async () => {
    for (let i = 0; i < CART_CREATES_PER_IP; i++) await cart.createCart({ ip: '198.51.100.1' });
    await expect(cart.createCart({ ip: '198.51.100.1' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    await cart.createCart({ ip: '198.51.100.2' });
  });
});

// --- GraphQL ----------------------------------------------------------------------------------

describe('cart over GraphQL', () => {
  it('works without login and shows no stock numbers or costs', async () => {
    const { m } = await stocked(10);
    const created = await gql<{ createCart: { token: string; quote: { total: number } } }>(
      app,
      'mutation { createCart { token quote { total paymentMethods } } }',
    );
    const token = created.body.data!.createCart.token;
    const res = await gql<{ addCartItem: Record<string, unknown> }>(
      app,
      `mutation A($token: String!, $id: ID!) {
        addCartItem(token: $token, input: { variantId: $id, quantity: 2 }) {
          itemCount subtotal total paymentMethods readyForCheckout
          lines { variantId quantity sku size productName { en } productSlug colourName { en } colourHex
                  thumbnailUrl unitPrice seenUnitPrice lineTotal issues { code } }
        } }`,
      { token, id: hex(m) },
    );
    expect(res.body.errors).toBeUndefined();
    const q = res.body.data!.addCartItem;
    expect(q).toMatchObject({
      itemCount: 2,
      subtotal: 50_000,
      total: 50_000,
      readyForCheckout: false,
    });
    expect((q.lines as Record<string, unknown>[])[0]).toMatchObject({
      quantity: 2,
      size: 'M',
      productName: { en: 'Classic Tee' },
      colourName: { en: 'Black' },
      colourHex: '#111111',
      unitPrice: 25_000,
      seenUnitPrice: 25_000,
      lineTotal: 50_000,
      issues: [],
    });
    expect((q.lines as { thumbnailUrl: string }[])[0]!.thumbnailUrl).toMatch(/thumb\.webp$/);
    expect(JSON.stringify(res.body)).not.toMatch(/onHand|reserved|cost|9000/);

    const wrong = await gql(
      app,
      'query { quoteCart(token: "nope-nope-nope-nope-nope") { total } }',
    );
    expect(errorCode(wrong)).toBe('NOT_FOUND');
  });
});
