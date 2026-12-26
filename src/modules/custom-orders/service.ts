import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import type { RequestMeta } from '../../graphql/context.js';
import { AppError, notFound } from '../../graphql/errors.js';
import type { StaffActor } from '../../graphql/require-staff.js';
import { formatSequence, normalizeCode, randomCode } from '../../lib/codes.js';
import { nextSequence } from '../../lib/counters.js';
import { type Connection, newestFirst } from '../../lib/pagination.js';
import { isSameMobile, normalizeTzMobile, zTzMobile } from '../../lib/phone.js';
import { AttemptLimiter, ipKey } from '../../lib/rate-limit.js';
import { assertTransition } from '../../lib/state-machine.js';
import { withTransaction } from '../../lib/transactions.js';
import type { PosHoldAnswer } from '../pos/client.js';
import { withPosHold } from '../pos/holds.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { PaymentMethod } from '../../shared/cart.js';
import { SIZES, type Size } from '../../shared/catalogue.js';
import {
  CUSTOM_ACTIONS_PER_IP,
  CUSTOM_LIMIT_WINDOW_SECONDS,
  CUSTOM_ORDER_TRANSITIONS,
  CUSTOM_SUBMITS_PER_IP,
  CustomOrderStatus,
  CustomPaymentStatus,
  DEFAULT_QUOTE_DAYS,
  MAX_CUSTOM_UNITS,
  MAX_PRINTS,
  MAX_QUOTE_DAYS,
  PayChoice,
  PREVIEW_LINK_SECONDS,
  PrintPosition,
  PrintSize,
} from '../../shared/custom-orders.js';
import { DeliveryMethod } from '../../shared/delivery.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { BuyerTemplate, SHOP_TIME_ZONE, StaffTemplate } from '../../shared/notifications.js';
import {
  ORDER_REFERENCE_PREFIX,
  OrderChannel,
  OrderStatus,
  PaymentStatus,
  PUBLIC_CODE_LENGTH,
} from '../../shared/orders.js';
import { zAddress, zEmail, zMoneyTzs, zObjectId, zPageArgs, zText } from '../../shared/schemas.js';
import { auditSnapshot, recordAudit } from '../audit/service.js';
import { variantCost } from '../catalogue/pricing.js';
import { loadSaleViews, type SaleView } from '../catalogue/service.js';
import { ProductModel, VariantModel, type ProductRecord } from '../catalogue/model.js';
import { recordCustomerFromOrder } from '../customers/service.js';
import { quoteDelivery } from '../delivery/service.js';
import { alertStaff, notifyBuyer, type BuyerSubject } from '../notifications/service.js';
import { onOrderMoved, onOrderMoving, onOrderRevive } from '../orders/hooks.js';
import { OrderModel, type OrderLineRecord, type OrderRecord } from '../orders/model.js';
import { requireOnlinePayment } from '../orders/ordering.js';
import { cancelOrder } from '../orders/processing.js';
import { newOrderRecord } from '../orders/service.js';
import { clearStalePrompt, startPayment } from '../payments/service.js';
import { getSettings } from '../settings/service.js';
import { commitReservation, reserveStock } from '../stock/service.js';
import type { SignedDownload } from '../../providers/storage/types.js';
import { UploadPurpose } from '../uploads/rules.js';
import { attachUpload, checkUploadKey, privateDownloadUrl } from '../uploads/service.js';
import {
  CUSTOM_ORDER_ENTITY,
  CustomOrderModel,
  currentQuote,
  type CustomOrderRecord,
  type CustomQuoteRecord,
} from './model.js';

const TOO_MANY = 'Too many requests. Try again later.';
const BUYER = 'BUYER';
const CUSTOM_SEQUENCE = 'custom_order';
const CUSTOM_NUMBER_PREFIX = 'C';

export const customLimits = {
  submitsByIp: new AttemptLimiter(
    'custom_submit_ip',
    CUSTOM_SUBMITS_PER_IP,
    CUSTOM_LIMIT_WINDOW_SECONDS,
    TOO_MANY,
  ),
  actionsByIp: new AttemptLimiter(
    'custom_action_ip',
    CUSTOM_ACTIONS_PER_IP,
    CUSTOM_LIMIT_WINDOW_SECONDS,
    TOO_MANY,
  ),
};

const notFoundCustom = () => notFound('Custom order');

// --- buyer: submitting a design -----------------------------------------------------------------

const SubmitInput = z
  .object({
    productId: zObjectId,
    colourId: zObjectId,
    sizes: z
      .array(z.object({ size: z.enum(SIZES), quantity: z.number().int().min(1) }).strict())
      .min(1)
      .max(SIZES.length)
      .refine((s) => new Set(s.map((x) => x.size)).size === s.length, 'each size once')
      .refine(
        (s) => s.reduce((n, x) => n + x.quantity, 0) <= MAX_CUSTOM_UNITS,
        `at most ${MAX_CUSTOM_UNITS} shirts`,
      ),
    prints: z
      .array(z.object({ position: z.enum(PrintPosition), size: z.enum(PrintSize) }).strict())
      .min(1)
      .max(MAX_PRINTS)
      .refine((p) => new Set(p.map((x) => x.position)).size === p.length, 'each position once'),
    designUploadId: zObjectId,
    /** The key requestDesignUpload gave: proof that the design is the buyer's. */
    uploadKey: z.string().min(1).max(100),
    notes: zText(1000).nullish(),
    customer: z.object({ name: zText(100), phone: zTzMobile, email: zEmail.nullish() }).strict(),
    delivery: z
      .object({
        method: z.enum(DeliveryMethod),
        zoneId: zObjectId.nullish(),
        address: zAddress.nullish(),
      })
      .strict()
      .superRefine((d, ctx) => {
        if (d.method === DeliveryMethod.DELIVERY && !d.address) {
          ctx.addIssue({ code: 'custom', path: ['address'], message: 'is required for delivery' });
        }
      }),
    language: z.enum(['sw', 'en']).default('sw'),
  })
  .strict();

/**
 * The variants for the chosen colour and sizes, each one for sale now; SHIRT_UNAVAILABLE (with the
 * sizes that are not) otherwise. In size order.
 */
async function shirtsFor(
  productId: Types.ObjectId,
  colourId: Types.ObjectId,
  sizes: readonly { size: Size; quantity: number }[],
  session?: ClientSession,
): Promise<{ product: ProductRecord; views: { view: SaleView; quantity: number }[] }> {
  const options = session ? { session } : {};
  const product = await ProductModel.findById(productId, null, options).lean<ProductRecord>();
  if (!product || !product.colours.some((c) => c._id.equals(colourId))) {
    throw new AppError(ErrorCode.SHIRT_UNAVAILABLE, 'This shirt is not available', {
      sizes: sizes.map((s) => s.size),
    });
  }
  const variants = await VariantModel.find(
    { productId, colourId, size: { $in: sizes.map((s) => s.size) } },
    { _id: 1, size: 1 },
    options,
  ).lean<{ _id: Types.ObjectId; size: Size }[]>();
  const views = await loadSaleViews(
    variants.map((v) => v._id),
    session,
  );
  const out: { view: SaleView; quantity: number }[] = [];
  const missing: string[] = [];
  for (const s of [...sizes].sort((a, b) => SIZES.indexOf(a.size) - SIZES.indexOf(b.size))) {
    const variant = variants.find((v) => v.size === s.size);
    const view = variant ? views.get(variant._id.toHexString()) : undefined;
    if (!view?.sellable) missing.push(s.size);
    else out.push({ view, quantity: s.quantity });
  }
  if (missing.length) {
    throw new AppError(ErrorCode.SHIRT_UNAVAILABLE, 'This shirt is not available', {
      sizes: missing,
    });
  }
  return { product, views: out };
}

const unitsOf = (c: Pick<CustomOrderRecord, 'sizes'>) =>
  c.sizes.reduce((n, s) => n + s.quantity, 0);

/**
 * Public: a buyer sends a design to be quoted. Checks the shirt is for sale, the delivery choice
 * exists, and that the design upload is theirs (its uploadKey) and finished. Staff are alerted.
 */
export async function submitCustomOrder(
  rawInput: unknown,
  meta: RequestMeta,
): Promise<CustomOrderRecord> {
  await customLimits.submitsByIp.hit(ipKey(meta.ip));
  // Custom orders are paid online only: none are taken before the payment gateway is in.
  requireOnlinePayment();
  const input = parseInput(SubmitInput, rawInput);
  const productId = new Types.ObjectId(input.productId);
  const colourId = new Types.ObjectId(input.colourId);
  const { product } = await shirtsFor(productId, colourId, input.sizes);
  // Same zone and pickup checks as checkout; the fee itself is worked out when quoting.
  const delivery = await quoteDelivery({
    method: input.delivery.method,
    zoneId: input.delivery.zoneId ?? null,
    subtotal: 0,
  });
  await checkUploadKey(input.designUploadId, input.uploadKey);
  const settings = await getSettings();
  const colour = product.colours.find((c) => c._id.equals(colourId))!;

  return withTransaction(async (session) => {
    const id = new Types.ObjectId();
    await attachUpload(
      {
        uploadId: input.designUploadId,
        purpose: UploadPurpose.CUSTOMER_DESIGN,
        owner: { type: CUSTOM_ORDER_ENTITY, id: id.toHexString() },
      },
      session,
    );
    const seq = await nextSequence(CUSTOM_SEQUENCE, session);
    const now = new Date();
    const record: Omit<CustomOrderRecord, 'createdAt' | 'updatedAt'> = {
      _id: id,
      number: formatSequence(CUSTOM_NUMBER_PREFIX, seq),
      publicCode: randomCode(PUBLIC_CODE_LENGTH),
      status: CustomOrderStatus.SUBMITTED,
      language: input.language,
      customer: {
        name: input.customer.name,
        phone: input.customer.phone,
        email: input.customer.email ?? null,
      },
      productId,
      colourId,
      productName: product.name,
      colourName: colour.name,
      sizes: input.sizes,
      prints: input.prints,
      designUploadId: new Types.ObjectId(input.designUploadId),
      notes: input.notes ?? null,
      delivery: {
        method: input.delivery.method,
        zoneId: delivery.zone?._id ?? null,
        address:
          input.delivery.method === DeliveryMethod.DELIVERY && input.delivery.address
            ? {
                area: input.delivery.address.area,
                street: input.delivery.address.street ?? null,
                landmark: input.delivery.address.landmark ?? null,
                notes: input.delivery.address.notes ?? null,
              }
            : null,
        pickupAddress:
          input.delivery.method === DeliveryMethod.PICKUP ? settings.pickupAddress : null,
      },
      quotes: [],
      approval: null,
      changeRequest: null,
      rejectReason: null,
      cancelReason: null,
      paymentStatus: CustomPaymentStatus.UNPAID,
      orderId: null,
      statusHistory: [{ from: null, to: CustomOrderStatus.SUBMITTED, at: now, by: BUYER }],
    };
    await CustomOrderModel.create([record], { session });
    await alertStaff(
      StaffTemplate.CUSTOM_SUBMITTED,
      `custom_order:${id.toHexString()}:submitted`,
      { type: CUSTOM_ORDER_ENTITY, id: id.toHexString() },
      { orderNumber: record.number },
      session,
    );
    return (await CustomOrderModel.findById(id, null, { session }).lean<CustomOrderRecord>())!;
  });
}

// --- status changes -----------------------------------------------------------------------------

/**
 * One atomic status change through CUSTOM_ORDER_TRANSITIONS (rule 9). `where` adds conditions
 * (e.g. the quote version) so a parallel change makes this one fail instead of being overwritten.
 */
async function moveCustom(
  custom: CustomOrderRecord,
  to: CustomOrderStatus,
  by: string,
  session: ClientSession,
  update: { set?: Record<string, unknown>; push?: Record<string, unknown> } = {},
  where: Record<string, unknown> = {},
): Promise<CustomOrderRecord> {
  assertTransition(CUSTOM_ORDER_TRANSITIONS, 'custom order', custom.status, to);
  const moved = await CustomOrderModel.findOneAndUpdate(
    {
      _id: custom._id,
      // Still in the status the change was checked against: a parallel change makes this fail.
      status: custom.status,
      ...where,
    },
    {
      $set: { status: to, ...update.set },
      $push: {
        statusHistory: { from: custom.status, to, at: new Date(), by },
        ...update.push,
      },
    },
    { returnDocument: 'after', session },
  ).lean<CustomOrderRecord>();
  if (!moved) {
    throw new AppError(ErrorCode.INVALID_STATUS_TRANSITION, 'The custom order changed meanwhile');
  }
  return moved;
}

async function customIn(id: Types.ObjectId, session?: ClientSession): Promise<CustomOrderRecord> {
  const custom = await CustomOrderModel.findById(
    id,
    null,
    session ? { session } : {},
  ).lean<CustomOrderRecord>();
  if (!custom) throw notFoundCustom();
  return custom;
}

async function orderOf(custom: CustomOrderRecord, session?: ClientSession) {
  if (!custom.orderId) return null;
  return OrderModel.findById(custom.orderId, null, session ? { session } : {}).lean<OrderRecord>();
}

function quoteExpiresText(at: Date, language: 'sw' | 'en'): string {
  return new Intl.DateTimeFormat(language === 'sw' ? 'sw-TZ' : 'en-GB', {
    timeZone: SHOP_TIME_ZONE,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(at);
}

function buyerSubject(custom: CustomOrderRecord, total: number): BuyerSubject {
  return {
    _id: custom._id,
    language: custom.language,
    customer: custom.customer,
    publicCode: custom.publicCode,
    total,
    delivery: { pickupAddress: custom.delivery.pickupAddress },
  };
}

// --- staff: quoting -----------------------------------------------------------------------------

const QuoteInput = z
  .object({
    /** Whole TZS per shirt: the blank shirt and its printing. */
    shirtUnitPrice: zMoneyTzs,
    printUnitPrice: zMoneyTzs,
    /** Once per order. */
    designFee: zMoneyTzs,
    /** A finished CUSTOM_PREVIEW upload: what the buyer approves. */
    previewUploadId: zObjectId,
    note: zText(1000).nullish(),
    expiresInDays: z.number().int().min(1).max(MAX_QUOTE_DAYS).default(DEFAULT_QUOTE_DAYS),
  })
  .strict();

/**
 * Staff (OWNER, MANAGER) quote the shirt, the print and the design fee, with a preview. The delivery
 * fee and the total come from the server (rule 2). Every quote is a new version: quoting again
 * cancels an earlier approval (QUOTED or APPROVED back to QUOTED), so the buyer must approve the new
 * price and preview. Refused with QUOTE_LOCKED once money was paid or a payment is under way.
 */
export async function quoteCustomOrder(
  actor: StaffActor,
  rawId: unknown,
  rawInput: unknown,
): Promise<CustomOrderRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(QuoteInput, rawInput);
  const quoted = await withTransaction(async (session) => {
    const custom = await customIn(id, session);
    assertTransition(
      CUSTOM_ORDER_TRANSITIONS,
      'custom order',
      custom.status,
      CustomOrderStatus.QUOTED,
    );
    const set: Record<string, unknown> = {};
    const push: Record<string, unknown> = {};
    const order = await orderOf(custom, session);
    if (order) {
      // An expired order nobody paid is left behind (a payment arriving for it later is refunded);
      // anything else holds or may hold money for the old price.
      const abandoned =
        order.status === OrderStatus.EXPIRED &&
        order.paymentStatus === PaymentStatus.UNPAID &&
        order.amountPaid === 0;
      if (!abandoned) {
        throw new AppError(ErrorCode.QUOTE_LOCKED, 'This quote was paid or is being paid');
      }
      set.orderId = null;
    }

    const units = unitsOf(custom);
    const subtotal = units * (input.shirtUnitPrice + input.printUnitPrice);
    const delivery = await quoteDelivery(
      { method: custom.delivery.method, zoneId: custom.delivery.zoneId, subtotal },
      session,
    );
    const total = subtotal + input.designFee + delivery.fee;
    if (total < 1) {
      throw new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid input', {
        fields: { shirtUnitPrice: 'the total must be at least 1 TZS' },
      });
    }
    const settings = await getSettings(session);
    const depositAmount = Math.max(1, Math.ceil((total * settings.depositPercent) / 100));
    await attachUpload(
      {
        uploadId: input.previewUploadId,
        purpose: UploadPurpose.CUSTOM_PREVIEW,
        owner: { type: CUSTOM_ORDER_ENTITY, id: id.toHexString() },
      },
      session,
    );
    const now = new Date();
    const quote: CustomQuoteRecord = {
      version: custom.quotes.length + 1,
      shirtUnitPrice: input.shirtUnitPrice,
      printUnitPrice: input.printUnitPrice,
      designFee: input.designFee,
      deliveryFee: delivery.fee,
      units,
      total,
      depositAmount: Math.min(depositAmount, total),
      previewUploadId: new Types.ObjectId(input.previewUploadId),
      note: input.note ?? null,
      expiresAt: new Date(now.getTime() + input.expiresInDays * 24 * 60 * 60 * 1000),
      quotedBy: new Types.ObjectId(actor.staffId),
      quotedAt: now,
    };
    push.quotes = quote;
    const moved = await moveCustom(
      custom,
      CustomOrderStatus.QUOTED,
      actor.staffId,
      session,
      { set: { ...set, approval: null, changeRequest: null }, push },
      { quotes: { $size: custom.quotes.length } },
    );
    await recordAudit(
      {
        actor,
        action: 'custom_order.quote',
        entityType: CUSTOM_ORDER_ENTITY,
        entityId: id,
        before: {
          number: custom.number,
          status: custom.status,
          quote: currentQuote(custom) && auditSnapshot(currentQuote(custom)!),
        },
        after: { number: moved.number, status: moved.status, quote: auditSnapshot(quote) },
      },
      session,
    );
    await notifyBuyer(
      buyerSubject(moved, quote.total),
      BuyerTemplate.CUSTOM_QUOTED,
      `v${quote.version}`,
      session,
      { quoteExpires: quoteExpiresText(quote.expiresAt, moved.language) },
      CUSTOM_ORDER_ENTITY,
    );
    return moved;
  });
  return quoted;
}

// --- buyer: tracking, approving, paying ---------------------------------------------------------

/** The buyer's custom order by its public code and phone; NOT_FOUND for any mismatch. */
async function buyerCustom(publicCode: unknown, rawPhone: unknown): Promise<CustomOrderRecord> {
  const code = typeof publicCode === 'string' ? normalizeCode(publicCode) : '';
  const custom = code
    ? await CustomOrderModel.findOne({ publicCode: code }).lean<CustomOrderRecord>()
    : null;
  if (!custom || !isSameMobile(custom.customer.phone, rawPhone)) throw notFoundCustom();
  return custom;
}

const BuyerArgs = z.object({ publicCode: z.string().max(20), phone: z.string().max(30) });

/** Public: the buyer follows their custom order (public code and the phone used). */
export async function trackCustomOrder(
  rawArgs: unknown,
  meta: RequestMeta,
): Promise<CustomOrderRecord> {
  await customLimits.actionsByIp.hit(ipKey(meta.ip));
  const args = parseInput(BuyerArgs, rawArgs);
  return buyerCustom(args.publicCode, args.phone);
}

const ApproveInput = BuyerArgs.extend({
  /** The quote version the buyer saw: an older one is QUOTE_CHANGED. */
  version: z.number().int().min(1),
  payChoice: z.enum(PayChoice),
}).strict();

/**
 * Public: the buyer approves exactly the quote version (price and preview) they saw, and chooses to
 * pay it all or the deposit online. QUOTE_CHANGED if staff quoted again meanwhile; QUOTE_EXPIRED
 * after its approval time.
 */
export async function approveCustomQuote(
  rawInput: unknown,
  meta: RequestMeta,
): Promise<CustomOrderRecord> {
  await customLimits.actionsByIp.hit(ipKey(meta.ip));
  const input = parseInput(ApproveInput, rawInput);
  const found = await buyerCustom(input.publicCode, input.phone);
  return withTransaction(async (session) => {
    const custom = await customIn(found._id, session);
    const quote = currentQuote(custom);
    if (quote && quote.version !== input.version) {
      throw new AppError(ErrorCode.QUOTE_CHANGED, 'The quote has changed', {
        version: quote.version,
      });
    }
    assertTransition(
      CUSTOM_ORDER_TRANSITIONS,
      'custom order',
      custom.status,
      CustomOrderStatus.APPROVED,
    );
    if (!quote) throw new AppError(ErrorCode.INVALID_STATUS_TRANSITION, 'Nothing to approve yet');
    const now = new Date();
    if (quote.expiresAt.getTime() <= now.getTime()) {
      throw new AppError(ErrorCode.QUOTE_EXPIRED, 'The quote expired: ask for a new one');
    }
    return moveCustom(
      custom,
      CustomOrderStatus.APPROVED,
      BUYER,
      session,
      {
        set: {
          approval: {
            version: quote.version,
            payChoice: input.payChoice,
            amountDue: input.payChoice === PayChoice.FULL ? quote.total : quote.depositAmount,
            at: now,
          },
        },
      },
      { quotes: { $size: quote.version } },
    );
  });
}

const ChangesInput = BuyerArgs.extend({ message: zText(1000) }).strict();

/** Public: the buyer asks for changes to the quoted design or price (staff then quote again). */
export async function requestCustomChanges(
  rawInput: unknown,
  meta: RequestMeta,
): Promise<CustomOrderRecord> {
  await customLimits.actionsByIp.hit(ipKey(meta.ip));
  const input = parseInput(ChangesInput, rawInput);
  const found = await buyerCustom(input.publicCode, input.phone);
  return withTransaction(async (session) => {
    const custom = await customIn(found._id, session);
    const moved = await moveCustom(
      custom,
      CustomOrderStatus.CHANGES_REQUESTED,
      BUYER,
      session,
      { set: { changeRequest: input.message } },
      { quotes: { $size: custom.quotes.length } },
    );
    await alertStaff(
      StaffTemplate.CUSTOM_SUBMITTED,
      `custom_order:${custom._id.toHexString()}:changes:${custom.quotes.length}`,
      { type: CUSTOM_ORDER_ENTITY, id: custom._id.toHexString() },
      { orderNumber: custom.number },
      session,
    );
    return moved;
  });
}

const PayInput = BuyerArgs.extend({ paymentPhone: zTzMobile.nullish() }).strict();

/**
 * The approved quote as an order (lines with snapshots, delivery fee and design fee from the quote),
 * its stock held for the hold time, inside the caller's transaction. OUT_OF_STOCK if the shirts are
 * gone: nothing is paid then.
 */
async function createOrderFor(
  custom: CustomOrderRecord,
  quote: CustomQuoteRecord,
  amountDue: number,
  paymentPhone: string | null,
  posHold: PosHoldAnswer | null,
  session: ClientSession,
): Promise<OrderRecord> {
  const { views } = await shirtsFor(custom.productId, custom.colourId, custom.sizes, session);
  const unitPrice = quote.shirtUnitPrice + quote.printUnitPrice;
  const colour = custom.colourName;
  const lines: OrderLineRecord[] = views.map(({ view, quantity }) => ({
    variantId: view.variant._id,
    productId: view.product._id,
    sku: view.variant.sku,
    productName: custom.productName,
    colourName: colour,
    size: view.variant.size,
    unitPrice,
    unitCost: variantCost(view.variant, view.product),
    quantity,
    lineTotal: unitPrice * quantity,
    live: false,
  }));
  const subtotal = lines.reduce((n, l) => n + l.lineTotal, 0);
  if (subtotal + quote.deliveryFee + quote.designFee !== quote.total) {
    // Never charge an amount that is not the approved one.
    throw new AppError(ErrorCode.QUOTE_CHANGED, 'The quote has changed', {
      version: quote.version,
    });
  }
  const orderId = new Types.ObjectId();
  const reservation = await reserveStock(
    {
      lines: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
      reference: `${ORDER_REFERENCE_PREFIX}${orderId.toHexString()}`,
      posHold,
    },
    session,
  );
  const now = new Date();
  const customer = await recordCustomerFromOrder(
    {
      phone: custom.customer.phone,
      name: custom.customer.name,
      email: custom.customer.email,
      at: now,
    },
    session,
  );
  const delivery = await quoteDelivery(
    { method: custom.delivery.method, zoneId: custom.delivery.zoneId, subtotal },
    session,
  );
  const record = await newOrderRecord(session, {
    _id: orderId,
    clientRequestId: `custom:${custom._id.toHexString()}:${orderId.toHexString()}`,
    cartTokenHash: `custom:${custom._id.toHexString()}`,
    channel: OrderChannel.WEB,
    liveSessionId: null,
    paymentMethod: PaymentMethod.ONLINE,
    paymentPhone: paymentPhone ?? customer.phone,
    language: custom.language,
    customerId: customer._id,
    customer: custom.customer,
    lines,
    delivery: {
      method: custom.delivery.method,
      zoneId: custom.delivery.zoneId,
      zoneName: delivery.zone?.name ?? null,
      fee: quote.deliveryFee,
      standardFee: delivery.standardFee,
      freeDeliveryApplied: quote.deliveryFee === 0 && delivery.standardFee > 0,
      estimatedDays: delivery.estimatedDays,
      address: custom.delivery.address,
      pickupAddress: custom.delivery.pickupAddress,
    },
    subtotal,
    deliveryFee: quote.deliveryFee,
    designFee: quote.designFee,
    total: quote.total,
    customOrderId: custom._id,
    onlineAmount: amountDue === quote.total ? null : amountDue,
    reservationId: reservation._id,
    phoneConfirmationId: null,
    holdExpiresAt: reservation.expiresAt!,
    at: now,
  });
  await OrderModel.create([record], { session });
  return record;
}

/**
 * Public: the buyer pays the approved quote online, in full or the deposit. The first time this
 * makes the order and holds its stock (OUT_OF_STOCK if the shirts are gone); if the hold ran out
 * without a payment, paying again is still allowed: the stock is reserved again when the money
 * arrives, or the money becomes REFUND_DUE and staff are alerted. QUOTE_EXPIRED after the quote's
 * time. The rest of the price is collected at delivery or pickup.
 */
export async function payCustomOrder(
  rawInput: unknown,
  meta: RequestMeta,
): Promise<CustomOrderRecord> {
  await customLimits.actionsByIp.hit(ipKey(meta.ip));
  requireOnlinePayment();
  const input = parseInput(PayInput, rawInput);
  const found = await buyerCustom(input.publicCode, input.phone);
  // POS mode: the shirts are held in the POS first (kept only if this call makes the order).
  const holdLines =
    found.orderId === null && found.status === CustomOrderStatus.APPROVED
      ? ((
          await shirtsFor(found.productId, found.colourId, found.sizes).catch(() => null)
        )?.views.map(({ view, quantity }) => ({ variantId: view.variant._id, quantity })) ?? [])
      : [];
  const { order } = await withPosHold(
    { lines: holdLines, reference: found.number, prefix: 'c' },
    (session, posHold) => payInTransaction(found._id, input.paymentPhone ?? null, posHold, session),
    (result) => result.created,
  );
  if (
    order.paymentStatus !== PaymentStatus.UNPAID &&
    order.paymentStatus !== PaymentStatus.PENDING
  ) {
    throw new AppError(ErrorCode.ALREADY_PAID, 'This order is already paid');
  }
  if (!(await clearStalePrompt(order))) {
    const fresh = (await OrderModel.findById(order._id).lean<OrderRecord>())!;
    await startPayment(fresh, input.paymentPhone ?? undefined, { allowExpired: true });
  }
  return customIn(found._id);
}

/** payCustomOrder's transaction: the order of the approved quote (made once), its stock held. */
async function payInTransaction(
  customId: Types.ObjectId,
  paymentPhone: string | null,
  posHold: PosHoldAnswer | null,
  session: ClientSession,
): Promise<{ order: OrderRecord; created: boolean }> {
  const custom = await customIn(customId, session);
  const quote = currentQuote(custom);
  if (
    custom.status !== CustomOrderStatus.APPROVED ||
    !quote ||
    custom.approval?.version !== quote.version
  ) {
    throw new AppError(ErrorCode.BAD_REQUEST, 'Approve the quote first');
  }
  if (quote.expiresAt.getTime() <= Date.now()) {
    throw new AppError(ErrorCode.QUOTE_EXPIRED, 'The quote expired: ask for a new one');
  }
  const existing = await orderOf(custom, session);
  if (existing) return { order: existing, created: false };
  const created = await createOrderFor(
    custom,
    quote,
    custom.approval.amountDue,
    paymentPhone,
    posHold,
    session,
  );
  const linked = await CustomOrderModel.updateOne(
    { _id: custom._id, orderId: null, status: CustomOrderStatus.APPROVED },
    { $set: { orderId: created._id } },
    { session },
  );
  if (linked.modifiedCount !== 1) {
    throw new AppError(ErrorCode.PAYMENT_IN_PROGRESS, 'A payment is in progress');
  }
  return { order: created, created: true };
}

// --- staff: printing, rejecting, cancelling ------------------------------------------------------

const PrintStatusInput = z.object({
  status: z.enum([CustomOrderStatus.IN_PRINTING, CustomOrderStatus.PRINTED]),
});

/**
 * Staff (OWNER, MANAGER, PRINT_OPERATOR) move printing on: IN_PRINTING needs the approval and the
 * deposit (the order CONFIRMED and at least partly paid); the shirts then leave the shelf
 * (reservation COMMITTED) and never return to sellable stock. PRINTED lets the order be packed.
 */
export async function updateCustomPrintStatus(
  actor: StaffActor,
  rawId: unknown,
  rawStatus: unknown,
): Promise<CustomOrderRecord> {
  const id = toObjectId(rawId);
  const { status } = parseInput(PrintStatusInput, { status: rawStatus });
  return withTransaction(async (session) => {
    const custom = await customIn(id, session);
    assertTransition(CUSTOM_ORDER_TRANSITIONS, 'custom order', custom.status, status);
    if (status === CustomOrderStatus.IN_PRINTING) {
      const order = await orderOf(custom, session);
      const paid =
        order?.status === OrderStatus.CONFIRMED &&
        (order.paymentStatus === PaymentStatus.PARTIALLY_PAID ||
          order.paymentStatus === PaymentStatus.PAID);
      if (!order || !paid) {
        throw new AppError(ErrorCode.DEPOSIT_NOT_PAID, 'Printing starts after the deposit is paid');
      }
      await commitReservation(order.reservationId, session, actor);
    }
    return moveCustom(custom, status, actor.staffId, session);
  });
}

const ReasonInput = z.object({ reason: zText(500) });

/** Staff (OWNER, MANAGER) turn a design down before anything was paid. */
export async function rejectCustomOrder(
  actor: StaffActor,
  rawId: unknown,
  rawReason: unknown,
): Promise<CustomOrderRecord> {
  const id = toObjectId(rawId);
  const { reason } = parseInput(ReasonInput, { reason: rawReason });
  return withTransaction(async (session) => {
    const custom = await customIn(id, session);
    const moved = await moveCustom(
      custom,
      CustomOrderStatus.REJECTED,
      actor.staffId,
      session,
      { set: { rejectReason: reason } },
      { orderId: null },
    );
    await recordAudit(
      {
        actor,
        action: 'custom_order.reject',
        entityType: CUSTOM_ORDER_ENTITY,
        entityId: id,
        before: { number: custom.number, status: custom.status },
        after: { number: moved.number, status: moved.status, reason },
      },
      session,
    );
    return moved;
  });
}

/**
 * Staff (OWNER, MANAGER) cancel a custom order. If its order is still open it is cancelled the
 * normal way (stock released unless printing started, paid money becomes REFUND_DUE, audited), and
 * the custom order follows. Otherwise the custom order is cancelled here (audited).
 */
export async function cancelCustomOrder(
  actor: StaffActor,
  rawId: unknown,
  rawReason: unknown,
): Promise<CustomOrderRecord> {
  const id = toObjectId(rawId);
  const { reason } = parseInput(ReasonInput, { reason: rawReason });
  const custom = await customIn(id);
  const order = await orderOf(custom);
  if (order && order.status !== OrderStatus.EXPIRED && order.status !== OrderStatus.CANCELLED) {
    assertTransition(
      CUSTOM_ORDER_TRANSITIONS,
      'custom order',
      custom.status,
      CustomOrderStatus.CANCELLED,
    );
    await cancelOrder(actor, order._id, reason);
    return customIn(id);
  }
  return withTransaction(async (session) => {
    const fresh = await customIn(id, session);
    const moved = await moveCustom(
      fresh,
      CustomOrderStatus.CANCELLED,
      actor.staffId,
      session,
      {
        set: { cancelReason: reason },
      },
      { orderId: fresh.orderId },
    );
    await recordAudit(
      {
        actor,
        action: 'custom_order.cancel',
        entityType: CUSTOM_ORDER_ENTITY,
        entityId: id,
        before: { number: fresh.number, status: fresh.status },
        after: { number: moved.number, status: moved.status, reason },
      },
      session,
    );
    return moved;
  });
}

// --- order hooks --------------------------------------------------------------------------------

async function customOfOrder(order: OrderRecord, session: ClientSession) {
  if (!order.customOrderId) return null;
  return CustomOrderModel.findById(order.customOrderId, null, {
    session,
  }).lean<CustomOrderRecord>();
}

// A custom order is packed only once it is printed.
onOrderMoving(async (order, to, session) => {
  if (to !== OrderStatus.PACKED) return;
  const custom = await customOfOrder(order, session);
  if (custom && custom.status !== CustomOrderStatus.PRINTED) {
    throw new AppError(ErrorCode.NOT_PRINTED, 'Print the custom order before packing it');
  }
});

// Paid: the money now sits with the order. Cancelled: the custom order is cancelled with it.
onOrderMoved(async (order, _from, session) => {
  const custom = await customOfOrder(order, session);
  if (!custom || !custom.orderId?.equals(order._id)) return;
  if (order.status === OrderStatus.CONFIRMED) {
    await CustomOrderModel.updateOne(
      { _id: custom._id },
      { $set: { paymentStatus: CustomPaymentStatus.PAID_TO_ORDER } },
      { session },
    );
  }
  if (order.status === OrderStatus.CANCELLED && custom.status !== CustomOrderStatus.CANCELLED) {
    await moveCustom(
      custom,
      CustomOrderStatus.CANCELLED,
      order.statusHistory.at(-1)?.by ?? 'SYSTEM',
      session,
      {
        set: { cancelReason: order.cancelReason },
      },
    );
  }
});

// A late payment brings the order back only if it is still the custom order's current one.
onOrderRevive(async (order, session) => {
  if (!order.customOrderId) return true;
  const custom = await customOfOrder(order, session);
  return (
    !!custom && custom.status === CustomOrderStatus.APPROVED && !!custom.orderId?.equals(order._id)
  );
});

// --- staff: reading -----------------------------------------------------------------------------

const ListArgs = zPageArgs.extend({
  status: z.enum(CustomOrderStatus).nullish(),
  /** C-000012, 12, the public code, or a phone number. */
  search: z.string().trim().max(40).nullish(),
});

function searchFilter(search: string): Record<string, unknown> {
  const digits = search.replace(/\D/g, '');
  const or: Record<string, unknown>[] = [{ publicCode: normalizeCode(search) }];
  if (/^c-?\d+$/i.test(search) || /^\d{1,6}$/.test(search)) {
    or.push({ number: formatSequence(CUSTOM_NUMBER_PREFIX, Number(digits)) });
  }
  const phone = normalizeTzMobile(search);
  if (phone) or.push({ 'customer.phone': phone });
  return { $or: or };
}

export async function listCustomOrders(rawArgs: unknown): Promise<Connection<CustomOrderRecord>> {
  const args = parseInput(ListArgs, rawArgs);
  return newestFirst(
    CustomOrderModel,
    {
      ...(args.status ? { status: args.status } : {}),
      ...(args.search ? searchFilter(args.search) : {}),
    },
    args,
  );
}

export async function getCustomOrder(rawId: unknown): Promise<CustomOrderRecord> {
  return customIn(toObjectId(rawId));
}

/** A short-lived signed link to a quote's preview (buyers reach it only through tracking). */
export async function previewLink(quote: CustomQuoteRecord): Promise<SignedDownload> {
  return privateDownloadUrl(
    quote.previewUploadId,
    [UploadPurpose.CUSTOM_PREVIEW],
    PREVIEW_LINK_SECONDS,
  );
}
