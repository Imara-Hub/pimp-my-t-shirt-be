import mongoose, { Schema, type Types } from 'mongoose';
import { SIZES, type Size } from '../../shared/catalogue.js';
import { DeliveryMethod } from '../../shared/delivery.js';
import { localizedTextSchema, type LocalizedText } from '../../shared/localized.js';
import { PaymentMethod } from '../../shared/cart.js';
import { OrderChannel, OrderStatus, PaymentStatus } from '../../shared/orders.js';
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
  /** Feature 16. */
  discount: number;
  deliveryFee: number;
  total: number;
  amountPaid: number;
  reservationId: Types.ObjectId;
  /** Pay on delivery only. */
  phoneConfirmationId: Types.ObjectId | null;
  /** When the stock hold runs out unless the order is confirmed. */
  holdExpiresAt: Date;
  confirmedAt: Date | null;
  expiredAt: Date | null;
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

const orderSchema = new Schema<OrderRecord>(
  {
    number: { type: String, required: true, unique: true },
    publicCode: { type: String, required: true, unique: true },
    clientRequestId: { type: String, required: true, unique: true },
    cartTokenHash: { type: String, required: true },
    channel: { type: String, enum: Object.values(OrderChannel), required: true },
    status: { type: String, enum: Object.values(OrderStatus), required: true },
    paymentStatus: { type: String, enum: Object.values(PaymentStatus), required: true },
    paymentMethod: { type: String, enum: Object.values(PaymentMethod), required: true },
    paymentPhone: { type: String, default: null },
    refundDueAt: { type: Date, default: null },
    paidAt: { type: Date, default: null },
    language: { type: String, enum: ['sw', 'en'], required: true },
    customerId: { type: Schema.Types.ObjectId, required: true },
    customer: {
      type: new Schema<OrderCustomerRecord>(
        {
          name: { type: String, required: true },
          phone: { type: String, required: true },
          email: { type: String, default: null },
        },
        { _id: false },
      ),
      required: true,
    },
    lines: { type: [lineSchema], required: true },
    delivery: { type: deliverySchema, required: true },
    subtotal: { type: Number, required: true, min: 0 },
    discount: { type: Number, required: true, min: 0 },
    deliveryFee: { type: Number, required: true, min: 0 },
    total: { type: Number, required: true, min: 0 },
    amountPaid: { type: Number, required: true, min: 0 },
    reservationId: { type: Schema.Types.ObjectId, required: true, unique: true },
    phoneConfirmationId: { type: Schema.Types.ObjectId, default: null },
    holdExpiresAt: { type: Date, required: true },
    confirmedAt: { type: Date, default: null },
    expiredAt: { type: Date, default: null },
    statusHistory: {
      type: [
        new Schema<OrderStatusChange>(
          {
            from: { type: String, default: null },
            to: { type: String, required: true },
            at: { type: Date, required: true },
            by: { type: String, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
  },
  { timestamps: true, versionKey: false },
);
// Staff list of orders whose money must be given back.
orderSchema.index({ paymentStatus: 1, _id: -1 });
// A customer's order history, newest first.
orderSchema.index({ customerId: 1, createdAt: -1, _id: -1 });

export const OrderModel = mongoose.model<OrderRecord>('Order', orderSchema, 'orders');
export const ORDER_ENTITY = 'Order';
