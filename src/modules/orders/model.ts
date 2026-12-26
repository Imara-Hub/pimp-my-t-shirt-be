import mongoose, { Schema, type Types } from 'mongoose';
import { SIZES, type Size } from '../../shared/catalogue.js';
import { DeliveryMethod } from '../../shared/delivery.js';
import { localizedTextSchema, type LocalizedText } from '../../shared/localized.js';
import { PaymentMethod } from '../../shared/cart.js';
import {
  CollectionMethod,
  OrderChannel,
  OrderStatus,
  PaymentStatus,
  RefundMethod,
} from '../../shared/orders.js';
import type { EstimatedDays } from '../delivery/model.js';

/** Snapshot of a line when the order was placed (rule 3): later edits never change it. */
export interface OrderLineRecord {
  variantId: Types.ObjectId;
  productId: Types.ObjectId;
  sku: string;
  productName: LocalizedText;
  colourName: LocalizedText;
  size: Size;
  unitPrice: number;
  /** For reports; staff with cost access only. */
  unitCost: number | null;
  quantity: number;
  lineTotal: number;
  /** Sold at a live session's price (Feature 14). */
  live: boolean;
}

export interface DeliveryAddress {
  area: string;
  street: string | null;
  landmark: string | null;
  notes: string | null;
}

export interface OrderDeliveryRecord {
  method: DeliveryMethod;
  zoneId: Types.ObjectId | null;
  zoneName: LocalizedText | null;
  fee: number;
  standardFee: number;
  freeDeliveryApplied: boolean;
  estimatedDays: EstimatedDays | null;
  address: DeliveryAddress | null;
  /** The shop's pickup address at the time, for pickup orders. */
  pickupAddress: LocalizedText | null;
}

export interface OrderCustomerRecord {
  name: string;
  phone: string;
  email: string | null;
}

export interface OrderStatusChange {
  from: OrderStatus | null;
  to: OrderStatus;
  at: Date;
  /** 'SYSTEM', 'BUYER' or a staff id. */
  by: string;
}

export interface OrderNoteRecord {
  _id: Types.ObjectId;
  text: string;
  /** Staff id. */
  by: Types.ObjectId;
  at: Date;
}

export interface OrderCourierRecord {
  name: string;
  trackingReference: string | null;
}

/** Money staff collected at delivery or pickup. */
export interface OrderCollectionRecord {
  _id: Types.ObjectId;
  amount: number;
  method: CollectionMethod;
  reference: string | null;
  by: Types.ObjectId;
  at: Date;
}

/** Money given back to the buyer (recorded by the OWNER). */
export interface OrderRefundRecord {
  _id: Types.ObjectId;
  amount: number;
  method: RefundMethod;
  reference: string;
  note: string | null;
  by: Types.ObjectId;
  at: Date;
}

/** Returned shirts put back on the shelf after staff marked them sellable. */
export interface OrderRestockRecord {
  variantId: Types.ObjectId;
  quantity: number;
  by: Types.ObjectId;
  at: Date;
}

export interface OrderRecord {
  _id: Types.ObjectId;
  /** For staff: W-000001. */
  number: string;
  /** For the buyer: 8 readable characters (stored without the dash). */
  publicCode: string;
  clientRequestId: string;
  /** sha256 of the cart token the order came from: a repeated request must come from it. */
  cartTokenHash: string;
  channel: OrderChannel;
  /** The live session whose prices the order got (channel TIKTOK_LIVE); null otherwise. */
  liveSessionId: Types.ObjectId | null;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentMethod: PaymentMethod;
  /** Pay online: the mobile-money number the prompt goes to (the buyer's own unless given). */
  paymentPhone: string | null;
  /** Set when money arrived that must be given back (e.g. paid after the hold ran out, no stock). */
  refundDueAt: Date | null;
  /** When the order became PAID. */
  paidAt: Date | null;
  language: 'sw' | 'en';
  customerId: Types.ObjectId;
  customer: OrderCustomerRecord;
  lines: OrderLineRecord[];
  delivery: OrderDeliveryRecord;
  subtotal: number;
  /** Taken off the items by a discount code (Feature 16), whole TZS. */
  discount: number;
  /** The code used (snapshot), and the discount it came from (its use is given back on expiry). */
  discountCode: string | null;
  discountId: Types.ObjectId | null;
  deliveryFee: number;
  /** Custom orders: the design fee, once per order (0 otherwise). */
  designFee: number;
  /** subtotal - discount + deliveryFee + designFee. */
  total: number;
  /** Custom orders (Feature 15): the custom order this order prints; null otherwise. */
  customOrderId: Types.ObjectId | null;
  /**
   * What an online payment asks for, when it is not the total: the deposit of a custom order (the
   * balance is collected at delivery or pickup). Null means the total.
   */
  onlineAmount: number | null;
  amountPaid: number;
  reservationId: Types.ObjectId;
  /** Pay on delivery only. */
  phoneConfirmationId: Types.ObjectId | null;
  /** When the stock hold runs out unless the order is confirmed. */
  holdExpiresAt: Date;
  confirmedAt: Date | null;
  expiredAt: Date | null;
  shippedAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  returnedAt: Date | null;
  courier: OrderCourierRecord | null;
  notes: OrderNoteRecord[];
  collections: OrderCollectionRecord[];
  refunds: OrderRefundRecord[];
  amountRefunded: number;
  restocked: OrderRestockRecord[];
  statusHistory: OrderStatusChange[];
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<OrderLineRecord>(
  {
    variantId: { type: Schema.Types.ObjectId, required: true },
    productId: { type: Schema.Types.ObjectId, required: true },
    sku: { type: String, required: true },
    productName: { type: localizedTextSchema, required: true },
    colourName: { type: localizedTextSchema, required: true },
    size: { type: String, enum: SIZES, required: true },
    unitPrice: { type: Number, required: true, min: 0 },
    unitCost: { type: Number, default: null },
    quantity: { type: Number, required: true, min: 1 },
    lineTotal: { type: Number, required: true, min: 0 },
    live: { type: Boolean, required: true, default: false },
  },
  { _id: false },
);

const addressSchema = new Schema<DeliveryAddress>(
  {
    area: { type: String, required: true },
    street: { type: String, default: null },
    landmark: { type: String, default: null },
    notes: { type: String, default: null },
  },
  { _id: false },
);

const deliverySchema = new Schema<OrderDeliveryRecord>(
  {
    method: { type: String, enum: Object.values(DeliveryMethod), required: true },
    zoneId: { type: Schema.Types.ObjectId, default: null },
    zoneName: { type: localizedTextSchema, default: null },
    fee: { type: Number, required: true, min: 0 },
    standardFee: { type: Number, required: true, min: 0 },
    freeDeliveryApplied: { type: Boolean, required: true },
    estimatedDays: {
      type: new Schema({ min: Number, max: Number }, { _id: false }),
      default: null,
    },
    address: { type: addressSchema, default: null },
    pickupAddress: { type: localizedTextSchema, default: null },
  },
  { _id: false },
);

/** The buyer's details on an order (also used by custom orders). */
export const orderCustomerSchema = new Schema<OrderCustomerRecord>(
  {
    name: { type: String, required: true },
    phone: { type: String, required: true },
    email: { type: String, default: null },
  },
  { _id: false },
);

/** One status change in a history (orders and custom orders). */
export const statusChangeSchema = new Schema<OrderStatusChange>(
  {
    from: { type: String, default: null },
    to: { type: String, required: true },
    at: { type: Date, required: true },
    by: { type: String, required: true },
  },
  { _id: false },
);

const orderSchema = new Schema<OrderRecord>(
  {
    number: { type: String, required: true, unique: true },
    publicCode: { type: String, required: true, unique: true },
    clientRequestId: { type: String, required: true, unique: true },
    cartTokenHash: { type: String, required: true },
    channel: { type: String, enum: Object.values(OrderChannel), required: true },
    liveSessionId: { type: Schema.Types.ObjectId, default: null },
    status: { type: String, enum: Object.values(OrderStatus), required: true },
    paymentStatus: { type: String, enum: Object.values(PaymentStatus), required: true },
    paymentMethod: { type: String, enum: Object.values(PaymentMethod), required: true },
    paymentPhone: { type: String, default: null },
    refundDueAt: { type: Date, default: null },
    paidAt: { type: Date, default: null },
    language: { type: String, enum: ['sw', 'en'], required: true },
    customerId: { type: Schema.Types.ObjectId, required: true },
    customer: {
      type: orderCustomerSchema,
      required: true,
    },
    lines: { type: [lineSchema], required: true },
    delivery: { type: deliverySchema, required: true },
    subtotal: { type: Number, required: true, min: 0 },
    discount: { type: Number, required: true, min: 0 },
    discountCode: { type: String, default: null },
    discountId: { type: Schema.Types.ObjectId, default: null },
    deliveryFee: { type: Number, required: true, min: 0 },
    designFee: { type: Number, required: true, default: 0, min: 0 },
    total: { type: Number, required: true, min: 0 },
    customOrderId: { type: Schema.Types.ObjectId, default: null },
    onlineAmount: { type: Number, default: null, min: 1 },
    amountPaid: { type: Number, required: true, min: 0 },
    reservationId: { type: Schema.Types.ObjectId, required: true, unique: true },
    phoneConfirmationId: { type: Schema.Types.ObjectId, default: null },
    holdExpiresAt: { type: Date, required: true },
    confirmedAt: { type: Date, default: null },
    expiredAt: { type: Date, default: null },
    shippedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, default: null },
    returnedAt: { type: Date, default: null },
    courier: {
      type: new Schema<OrderCourierRecord>(
        {
          name: { type: String, required: true },
          trackingReference: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    notes: {
      type: [
        new Schema<OrderNoteRecord>({
          text: { type: String, required: true },
          by: { type: Schema.Types.ObjectId, required: true },
          at: { type: Date, required: true },
        }),
      ],
      default: [],
    },
    collections: {
      type: [
        new Schema<OrderCollectionRecord>({
          amount: { type: Number, required: true, min: 1 },
          method: { type: String, enum: Object.values(CollectionMethod), required: true },
          reference: { type: String, default: null },
          by: { type: Schema.Types.ObjectId, required: true },
          at: { type: Date, required: true },
        }),
      ],
      default: [],
    },
    refunds: {
      type: [
        new Schema<OrderRefundRecord>({
          amount: { type: Number, required: true, min: 1 },
          method: { type: String, enum: Object.values(RefundMethod), required: true },
          reference: { type: String, required: true },
          note: { type: String, default: null },
          by: { type: Schema.Types.ObjectId, required: true },
          at: { type: Date, required: true },
        }),
      ],
      default: [],
    },
    amountRefunded: { type: Number, required: true, default: 0, min: 0 },
    restocked: {
      type: [
        new Schema<OrderRestockRecord>(
          {
            variantId: { type: Schema.Types.ObjectId, required: true },
            quantity: { type: Number, required: true, min: 1 },
            by: { type: Schema.Types.ObjectId, required: true },
            at: { type: Date, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    statusHistory: { type: [statusChangeSchema], default: [] },
  },
  { timestamps: true, versionKey: false },
);
// Staff list of orders whose money must be given back.
orderSchema.index({ paymentStatus: 1, _id: -1 });
// Staff order list: newest first, by status, payment method, channel or buyer phone.
orderSchema.index({ status: 1, _id: -1 });
orderSchema.index({ paymentMethod: 1, _id: -1 });
orderSchema.index({ channel: 1, _id: -1 });
// Live session results.
orderSchema.index(
  { liveSessionId: 1, _id: -1 },
  { partialFilterExpression: { liveSessionId: { $type: 'objectId' } } },
);
orderSchema.index({ 'customer.phone': 1, _id: -1 });
// Reports read every order placed in a period (Feature 17).
orderSchema.index({ createdAt: 1 });
// A customer's order history, newest first.
orderSchema.index({ customerId: 1, createdAt: -1, _id: -1 });

orderSchema.index(
  { customOrderId: 1 },
  { partialFilterExpression: { customOrderId: { $type: 'objectId' } } },
);

export const OrderModel = mongoose.model<OrderRecord>('Order', orderSchema, 'orders');
export const ORDER_ENTITY = 'Order';

/**
 * A checkout in progress for one clientRequestId (POS mode: the POS hold is taken before the order
 * transaction, so a repeat must wait for the first attempt instead of taking stock again). Deleted
 * when the attempt ends; one left by a crashed server is taken over after CHECKOUT_CLAIM_MS.
 */
export interface CheckoutClaimRecord {
  _id: string; // the clientRequestId
  at: Date;
}
const checkoutClaimSchema = new Schema<CheckoutClaimRecord>(
  { _id: { type: String, required: true }, at: { type: Date, required: true } },
  { versionKey: false },
);
checkoutClaimSchema.index({ at: 1 }, { expireAfterSeconds: 3600 });
export const CheckoutClaimModel = mongoose.model<CheckoutClaimRecord>(
  'CheckoutClaim',
  checkoutClaimSchema,
  'checkout_claims',
);
/** A checkout takes at most the POS answer (15 s) and a transaction; older claims are stale. */
export const CHECKOUT_CLAIM_MS = 60_000;
