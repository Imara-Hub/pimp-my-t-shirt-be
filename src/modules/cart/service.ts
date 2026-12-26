import {
  DISCOUNT_LIMIT_WINDOW_SECONDS,
  DISCOUNT_TRIES_PER_IP,
  type DiscountRefusal,
} from '../../shared/discounts.js';
import {
  checkDiscount,
  parseDiscountCode,
  refusalError,
  type DiscountItems,
} from '../discounts/service.js';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import type { RequestMeta } from '../../graphql/context.js';
import { AppError, notFound } from '../../graphql/errors.js';
import { AttemptLimiter, ipKey } from '../../lib/rate-limit.js';
import { newSecretToken, sha256Hex } from '../../lib/secret-token.js';
import { parseInput } from '../../lib/validate.js';
import {
  CART_CREATES_PER_IP,
  CART_LIMIT_WINDOW_SECONDS,
  CART_TTL_DAYS,
  CART_WRITES_PER_IP,
  CartIssueCode,
  MAX_CART_LINES,
  MAX_LINE_QUANTITY,
  PaymentMethod,
} from '../../shared/cart.js';
import { DeliveryMethod } from '../../shared/delivery.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { zObjectId } from '../../shared/schemas.js';
import { variantPrice } from '../catalogue/pricing.js';
import { loadSaleViews, type SaleView } from '../catalogue/service.js';
import { quoteDelivery, type DeliveryQuote } from '../delivery/service.js';
import { liveLeft, liveOffer, sessionIdForCode, type LiveOffer } from '../live/service.js';
import { orderingStatus } from '../orders/ordering.js';
import { availableOf } from '../stock/service.js';
import { CartModel, type CartLineRecord, type CartRecord } from './model.js';

/** Who is calling, for the per-IP limits. */
export type CartMeta = RequestMeta;

const TOO_MANY = 'Too many cart changes. Try again later.';
export const cartLimits = {
  createsByIp: new AttemptLimiter(
    'cart_create_ip',
    CART_CREATES_PER_IP,
    CART_LIMIT_WINDOW_SECONDS,
    TOO_MANY,
  ),
  writesByIp: new AttemptLimiter(
    'cart_write_ip',
    CART_WRITES_PER_IP,
    CART_LIMIT_WINDOW_SECONDS,
    TOO_MANY,
  ),
  /** Discount codes tried, so codes cannot be guessed. */
  discountTriesByIp: new AttemptLimiter(
    'cart_discount_ip',
    DISCOUNT_TRIES_PER_IP,
    DISCOUNT_LIMIT_WINDOW_SECONDS,
    TOO_MANY,
  ),
};

const expiry = () => new Date(Date.now() + CART_TTL_DAYS * 24 * 60 * 60 * 1000);
const ipOf = (meta: CartMeta) => ipKey(meta.ip);

// --- the cart itself --------------------------------------------------------------------------

const cartNotFound = () => notFound('Cart');

/**
 * The cart this token opens. A wrong, expired or malformed token gives NOT_FOUND, never more.
 * Checkout passes its transaction's `session`.
 */
export async function requireCart(token: unknown, session?: ClientSession): Promise<CartRecord> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw cartNotFound();
  const cart = await CartModel.findOne(
    { tokenHash: sha256Hex(token), expiresAt: { $gt: new Date() } },
    null,
    session ? { session } : {},
  ).lean<CartRecord>();
  if (!cart) throw cartNotFound();
  return cart;
}

const reload = async (id: Types.ObjectId): Promise<CartRecord> => {
  const cart = await CartModel.findById(id).lean<CartRecord>();
  if (!cart) throw cartNotFound();
  return cart;
};

/** A new, empty cart. The token is returned once: only its hash is stored. */
export async function createCart(meta: CartMeta): Promise<{ token: string; cart: CartRecord }> {
  await cartLimits.createsByIp.hit(ipOf(meta));
  const token = newSecretToken();
  const doc = await CartModel.create({ tokenHash: sha256Hex(token), expiresAt: expiry() });
  return { token, cart: doc.toObject<CartRecord>() };
}

export async function getCart(token: unknown): Promise<CartRecord> {
  return requireCart(token);
}

// --- lines ------------------------------------------------------------------------------------

const zQuantity = z.number().int().min(1).max(MAX_LINE_QUANTITY);
const AddItemInput = z.object({ variantId: zObjectId, quantity: zQuantity }).strict();
const SetQuantityInput = z
  .object({ variantId: zObjectId, quantity: z.number().int().min(0).max(MAX_LINE_QUANTITY) })
  .strict();

const lineOf = (cart: CartRecord, variantId: Types.ObjectId) =>
  cart.lines.find((l) => l.variantId.equals(variantId));

/** The variant if it can be bought now, else PRODUCT_UNAVAILABLE. */
async function requireSellable(variantId: Types.ObjectId): Promise<SaleView> {
  const view = (await loadSaleViews([variantId])).get(variantId.toHexString());
  if (!view?.sellable) {
    throw new AppError(ErrorCode.PRODUCT_UNAVAILABLE, 'This item is not for sale', {
      variantId: variantId.toHexString(),
    });
  }
  return view;
}

/** The live session's offer for this cart, if it came from one that is LIVE now. */
const offerOf = (cart: CartRecord, session?: ClientSession) =>
  cart.liveSessionId ? liveOffer(cart.liveSessionId, session) : Promise.resolve(null);

/** The price this cart pays: the live price while its session is LIVE, else the normal price. */
function unitPriceFor(view: SaleView, offer: LiveOffer | null): { price: number; live: boolean } {
  const live = offer?.products.get(view.product._id.toHexString());
  return live
    ? { price: live.livePrice, live: true }
    : { price: variantPrice(view.variant, view.product), live: false };
}

/** Refuses a quantity the shop cannot sell now. The number left is given only in that case. */
function checkStock(view: SaleView, quantity: number): void {
  const left = availableOf(view.variant);
  const variantId = view.variant._id.toHexString();
  if (left <= 0)
    throw new AppError(ErrorCode.OUT_OF_STOCK, 'This item is out of stock', { variantId });
  if (quantity > left) {
    throw new AppError(ErrorCode.NOT_ENOUGH_STOCK, `Only ${left} left`, {
      variantId,
      available: left,
    });
  }
}

const lineLimit = () =>
  new AppError(ErrorCode.CART_LIMIT, `At most ${MAX_LINE_QUANTITY} of one item`, {
    max: MAX_LINE_QUANTITY,
  });

/**
 * Adds to the cart; an item already in it gets the quantities added. Safe when the same buyer adds
 * from two tabs at once: each step is one conditional update, retried if the cart changed between.
 */
export async function addCartItem(
  token: unknown,
  rawInput: unknown,
  meta: CartMeta,
): Promise<CartRecord> {
  const input = parseInput(AddItemInput, rawInput);
  const variantId = new Types.ObjectId(input.variantId);
  await cartLimits.writesByIp.hit(ipOf(meta));
  let cart = await requireCart(token);
  const view = await requireSellable(variantId);

  for (let attempt = 0; attempt < 10; attempt++) {
    const existing = lineOf(cart, variantId);
    const wanted = (existing?.quantity ?? 0) + input.quantity;
    if (wanted > MAX_LINE_QUANTITY) throw lineLimit();
    checkStock(view, wanted);
    const result = existing
      ? await CartModel.updateOne(
          {
            _id: cart._id,
            lines: {
              $elemMatch: { variantId, quantity: { $lte: MAX_LINE_QUANTITY - input.quantity } },
            },
          },
          { $inc: { 'lines.$.quantity': input.quantity }, $set: { expiresAt: expiry() } },
        )
      : await addLine(
          cart,
          variantId,
          input.quantity,
          unitPriceFor(view, await offerOf(cart)).price,
        );
    if (result.modifiedCount === 1) return reload(cart._id);
    cart = await reload(cart._id); // changed meanwhile: decide again from what it holds now
  }
  throw new AppError(ErrorCode.TOO_MANY_REQUESTS, TOO_MANY);
}

async function addLine(
  cart: CartRecord,
  variantId: Types.ObjectId,
  quantity: number,
  price: number,
) {
  if (cart.lines.length >= MAX_CART_LINES) {
    throw new AppError(ErrorCode.CART_LIMIT, `At most ${MAX_CART_LINES} different items`, {
      max: MAX_CART_LINES,
    });
  }
  const line: CartLineRecord = { variantId, quantity, seenUnitPrice: price, addedAt: new Date() };
  return CartModel.updateOne(
    // Only if no other request added this item, and there is still room.
    {
      _id: cart._id,
      'lines.variantId': { $ne: variantId },
      [`lines.${MAX_CART_LINES - 1}`]: { $exists: false },
    },
    { $push: { lines: line }, $set: { expiresAt: expiry() } },
  );
}

/** Sets a line's quantity; 0 removes it. Only a larger quantity is checked against stock. */
export async function setCartItemQuantity(
  token: unknown,
  rawInput: unknown,
  meta: CartMeta,
): Promise<CartRecord> {
  const input = parseInput(SetQuantityInput, rawInput);
  const variantId = new Types.ObjectId(input.variantId);
  await cartLimits.writesByIp.hit(ipOf(meta));
  const cart = await requireCart(token);
  if (input.quantity === 0) return pullLine(cart, variantId);
  const existing = lineOf(cart, variantId);
  if (!existing) throw notFound('Cart item');
  if (input.quantity > existing.quantity)
    checkStock(await requireSellable(variantId), input.quantity);
  const result = await CartModel.updateOne(
    { _id: cart._id, 'lines.variantId': variantId },
    { $set: { 'lines.$.quantity': input.quantity, expiresAt: expiry() } },
  );
  if (result.matchedCount === 0) throw notFound('Cart item');
  return reload(cart._id);
}

/** Removes a line. Removing one that is not there changes nothing. */
export async function removeCartItem(
  token: unknown,
  rawVariantId: unknown,
  meta: CartMeta,
): Promise<CartRecord> {
  const variantId = new Types.ObjectId(parseInput(zObjectId, rawVariantId));
  await cartLimits.writesByIp.hit(ipOf(meta));
  return pullLine(await requireCart(token), variantId);
}

async function pullLine(cart: CartRecord, variantId: Types.ObjectId): Promise<CartRecord> {
  await CartModel.updateOne(
    { _id: cart._id },
    { $pull: { lines: { variantId } }, $set: { expiresAt: expiry() } },
  );
  return reload(cart._id);
}

// --- live session ---

/**
 * Links the cart to the live session the buyer came from (`/l/{code}`); null unlinks it. Its live
 * prices apply only while it is LIVE; an ended session's link is accepted and simply gives normal
 * prices (the quote shows the change).
 */
export async function setCartLiveSession(
  token: unknown,
  rawCode: unknown,
  meta: CartMeta,
): Promise<CartRecord> {
  await cartLimits.writesByIp.hit(ipOf(meta));
  const cart = await requireCart(token);
  const liveSessionId =
    rawCode === null || rawCode === undefined ? null : await sessionIdForCode(rawCode);
  await CartModel.updateOne({ _id: cart._id }, { $set: { liveSessionId, expiresAt: expiry() } });
  return reload(cart._id);
}

// --- discount code ----------------------------------------------------------------------------

/**
 * Puts a discount code on the cart (null takes it off). Refused with DISCOUNT_UNAVAILABLE (and the
 * reason) if it cannot be used on this cart now, so a wrong code is never kept. Limited per IP.
 */
export async function setCartDiscount(
  token: unknown,
  rawCode: unknown,
  meta: CartMeta,
): Promise<CartRecord> {
  await cartLimits.writesByIp.hit(ipOf(meta));
  const cart = await requireCart(token);
  let discountCode: string | null = null;
  if (rawCode !== null && rawCode !== undefined) {
    await cartLimits.discountTriesByIp.hit(ipOf(meta));
    discountCode = parseDiscountCode(rawCode);
    const check = await checkDiscount(discountCode, await discountItems(cart));
    if (!check.ok) throw refusalError(check);
  }
  await CartModel.updateOne({ _id: cart._id }, { $set: { discountCode, expiresAt: expiry() } });
  return reload(cart._id);
}

/** The cart's lines priced now, with the live offer they were priced with (if any). */
async function pricedLines(cart: CartRecord, session?: ClientSession) {
  const views = await loadSaleViews(
    cart.lines.map((l) => l.variantId),
    session,
  );
  const offer = await offerOf(cart, session);
  const lines = cart.lines.map((l) => quoteLine(l, views.get(l.variantId.toHexString()), offer));
  return { lines, offer };
}

/** The items a discount sees: all of them, and those it may lower (live prices only if allowed). */
async function discountItems(cart: CartRecord, session?: ClientSession) {
  const { lines, offer } = await pricedLines(cart, session);
  return itemsFor(lines, offer);
}

function itemsFor(lines: CartQuoteLine[], offer: LiveOffer | null): DiscountItems {
  const liveAllowed = offer?.session.discountsAllowed === true;
  return {
    subtotal: lines.reduce((sum, l) => sum + l.lineTotal, 0),
    eligibleSubtotal: lines
      .filter((l) => !l.live || liveAllowed)
      .reduce((sum, l) => sum + l.lineTotal, 0),
  };
}

// --- delivery choice --------------------------------------------------------------------------

const DeliveryChoiceInput = z
  .object({ method: z.enum(DeliveryMethod), zoneId: zObjectId.nullish() })
  .strict();

/** Chooses delivery to a zone, or pickup. Refused if that option is not available now. */
export async function setCartDelivery(
  token: unknown,
  rawInput: unknown,
  meta: CartMeta,
): Promise<CartRecord> {
  const input = parseInput(DeliveryChoiceInput, rawInput);
  await cartLimits.writesByIp.hit(ipOf(meta));
  const cart = await requireCart(token);
  // Checks the zone (active) or pickup (switched on), and the zoneId rules, the way checkout will.
  await quoteDelivery({ method: input.method, zoneId: input.zoneId ?? null, subtotal: 0 });
  await CartModel.updateOne(
    { _id: cart._id },
    {
      $set: {
        delivery: {
          method: input.method,
          zoneId: input.zoneId ? new Types.ObjectId(input.zoneId) : null,
        },
        expiresAt: expiry(),
      },
    },
  );
  return reload(cart._id);
}

// --- quote ------------------------------------------------------------------------------------

export interface CartIssue {
  code: CartIssueCode;
  /** The line it is about; null for the whole cart (delivery). */
  variantId: Types.ObjectId | null;
  seenUnitPrice: number | null;
  unitPrice: number | null;
  /** Only for NOT_ENOUGH_STOCK: how many can be bought. */
  quantityLeft: number | null;
  /** Only for DISCOUNT_UNAVAILABLE: why. */
  discountRefusal: DiscountRefusal | null;
}

export interface CartQuoteLine {
  line: CartLineRecord;
  /** Null when the variant no longer exists. */
  view: SaleView | null;
  /** Today's price; null when the item is not for sale. */
  unitPrice: number | null;
  /** The live session's price applies. */
  live: boolean;
  lineTotal: number;
  issues: CartIssue[];
}

export interface CartQuote {
  cart: CartRecord;
  lines: CartQuoteLine[];
  itemCount: number;
  /** Lines that are for sale, at today's prices. */
  subtotal: number;
  /** Taken off by the cart's discount code (0 without one, or when it cannot be used). */
  discount: number;
  /** The code that applies now, with its id (checkout counts its use). */
  appliedDiscount: { id: Types.ObjectId; code: string } | null;
  delivery: DeliveryQuote | null;
  /** The live session's offer, when its prices apply to this cart now. */
  live: LiveOffer | null;
  total: number;
  paymentMethods: PaymentMethod[];
  issues: CartIssue[];
  /** Has items, a delivery choice and no issues. */
  readyForCheckout: boolean;
}

const issue = (
  code: CartIssueCode,
  variantId: Types.ObjectId | null,
  extra: Partial<CartIssue> = {},
): CartIssue => ({
  code,
  variantId,
  seenUnitPrice: null,
  unitPrice: null,
  quantityLeft: null,
  discountRefusal: null,
  ...extra,
});

function quoteLine(
  line: CartLineRecord,
  view: SaleView | undefined,
  offer: LiveOffer | null,
): CartQuoteLine {
  if (!view?.sellable) {
    return {
      line,
      view: view ?? null,
      unitPrice: null,
      live: false,
      lineTotal: 0,
      issues: [issue(CartIssueCode.UNAVAILABLE, line.variantId)],
    };
  }
  const { price: unitPrice, live } = unitPriceFor(view, offer);
  const issues: CartIssue[] = [];
  if (unitPrice !== line.seenUnitPrice) {
    issues.push(
      issue(CartIssueCode.PRICE_CHANGED, line.variantId, {
        seenUnitPrice: line.seenUnitPrice,
        unitPrice,
      }),
    );
  }
  const left = availableOf(view.variant);
  if (left <= 0) issues.push(issue(CartIssueCode.OUT_OF_STOCK, line.variantId));
  else if (line.quantity > left) {
    issues.push(issue(CartIssueCode.NOT_ENOUGH_STOCK, line.variantId, { quantityLeft: left }));
  }
  return { line, view, unitPrice, live, lineTotal: unitPrice * line.quantity, issues };
}

/** Lines of a live product asking for more than is left at the live price (all sizes together). */
function liveIssues(lines: CartQuoteLine[], offer: LiveOffer | null): void {
  if (!offer) return;
  const wanted = new Map<string, number>();
  for (const l of lines.filter((x) => x.live)) {
    const key = l.view!.product._id.toHexString();
    wanted.set(key, (wanted.get(key) ?? 0) + l.line.quantity);
  }
  for (const l of lines.filter((x) => x.live)) {
    const key = l.view!.product._id.toHexString();
    const left = liveLeft(offer.products.get(key)!);
    if (left !== null && wanted.get(key)! > left) {
      l.issues.push(issue(CartIssueCode.LIVE_SOLD_OUT, l.line.variantId, { quantityLeft: left }));
    }
  }
}

/**
 * Everything worked out again from today's data (rule 2): prices, stock, delivery and payment
 * methods, with every change since the buyer added an item. Reserves nothing. Checkout (Feature 10)
 * quotes the same way inside its transaction (pass `session`) and refuses a cart with issues.
 */
export async function quoteCartRecord(
  cart: CartRecord,
  session?: ClientSession,
): Promise<CartQuote> {
  const { lines, offer } = await pricedLines(cart, session);
  liveIssues(lines, offer);
  const anyLive = lines.some((l) => l.live);
  const subtotal = lines.reduce((sum, l) => sum + l.lineTotal, 0);
  const issues = lines.flatMap((l) => l.issues);

  // The code is checked again on every quote: it may have ended, been used up or switched off.
  let discount = 0;
  let appliedDiscount: CartQuote['appliedDiscount'] = null;
  if (cart.discountCode && lines.length > 0) {
    const check = await checkDiscount(cart.discountCode, itemsFor(lines, offer), session);
    if (check.ok) {
      discount = check.amount;
      appliedDiscount = { id: check.discount._id, code: check.discount.code };
    } else {
      issues.push(
        issue(CartIssueCode.DISCOUNT_UNAVAILABLE, null, { discountRefusal: check.reason }),
      );
    }
  }

  let delivery: DeliveryQuote | null = null;
  if (cart.delivery) {
    try {
      // Free delivery and the pay-on-delivery maximum look at what the items cost after the discount.
      delivery = await quoteDelivery(
        {
          method: cart.delivery.method,
          zoneId: cart.delivery.zoneId,
          subtotal: subtotal - discount,
        },
        session,
      );
    } catch (err) {
      const code = err instanceof AppError ? err.code : null;
      if (code !== ErrorCode.DELIVERY_ZONE_UNAVAILABLE && code !== ErrorCode.PICKUP_UNAVAILABLE)
        throw err;
      issues.push(issue(CartIssueCode.DELIVERY_UNAVAILABLE, null));
    }
  }

  const paymentMethods: PaymentMethod[] = [];
  if (lines.length > 0) {
    // Only ways to pay whose gateway exists: online needs the payment gateway, pay on delivery the SMS.
    const ordering = orderingStatus();
    if (ordering.onlinePayment) paymentMethods.push(PaymentMethod.ONLINE);
    // A live session can switch pay on delivery off for its prices.
    const liveAllowsPod = !anyLive || offer!.session.payOnDeliveryEnabled;
    if (ordering.payOnDelivery && delivery?.payOnDeliveryAllowed && liveAllowsPod) {
      paymentMethods.push(PaymentMethod.PAY_ON_DELIVERY);
    }
    if (!ordering.ordersOpen) issues.push(issue(CartIssueCode.ORDERS_CLOSED, null));
    else if (delivery && paymentMethods.length === 0) {
      issues.push(issue(CartIssueCode.NO_PAYMENT_METHOD, null));
    }
  }
  return {
    cart,
    lines,
    itemCount: cart.lines.reduce((sum, l) => sum + l.quantity, 0),
    subtotal,
    discount,
    appliedDiscount,
    delivery,
    live: anyLive ? offer : null,
    total: subtotal - discount + (delivery?.fee ?? 0),
    paymentMethods,
    issues,
    readyForCheckout: lines.length > 0 && delivery !== null && issues.length === 0,
  };
}

export async function quoteCart(token: unknown): Promise<CartQuote> {
  return quoteCartRecord(await requireCart(token));
}

/**
 * The buyer has seen the new prices: they become the prices the cart was quoted at, so the price
 * changes stop being issues. Stock and availability issues stay until the buyer fixes them.
 */
export async function acceptCartChanges(token: unknown, meta: CartMeta): Promise<CartRecord> {
  await cartLimits.writesByIp.hit(ipOf(meta));
  let cart = await requireCart(token);
  for (let attempt = 0; attempt < 10; attempt++) {
    const views = await loadSaleViews(cart.lines.map((l) => l.variantId));
    const offer = await offerOf(cart);
    const lines = cart.lines.map((l) => {
      const view = views.get(l.variantId.toHexString());
      return view?.sellable ? { ...l, seenUnitPrice: unitPriceFor(view, offer).price } : l;
    });
    // Only if the lines did not change meanwhile (an item added in another tab is not accepted blind).
    const result = await CartModel.updateOne(
      { _id: cart._id, lines: cart.lines },
      { $set: { lines, expiresAt: expiry() } },
    );
    if (result.matchedCount === 1) return reload(cart._id);
    cart = await reload(cart._id);
  }
  throw new AppError(ErrorCode.TOO_MANY_REQUESTS, TOO_MANY);
}
