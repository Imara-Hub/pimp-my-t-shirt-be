import mongoose, { Schema, type Types } from 'mongoose';
import {
  CustomOrderStatus,
  CustomPaymentStatus,
  PayChoice,
  PrintPosition,
  PrintSize,
} from '../../shared/custom-orders.js';
import type { DeliveryMethod } from '../../shared/delivery.js';
import { SIZES, type Size } from '../../shared/catalogue.js';
import type { DeliveryAddress } from '../orders/model.js';
import { localizedTextSchema, type LocalizedText } from '../../shared/localized.js';

export interface CustomSizeRecord {
  size: Size;
  quantity: number;
}

export interface CustomPrintRecord {
  position: PrintPosition;
  size: PrintSize;
}

/** One version of the price and preview. A new quote is a new version: approvals name a version. */
export interface CustomQuoteRecord {
  version: number;
  /** Whole TZS per shirt (the blank shirt), and per shirt for the printing. */
  shirtUnitPrice: number;
  printUnitPrice: number;
  /** Once per order. */
  designFee: number;
  /** From the delivery service when quoted (rule 2). */
  deliveryFee: number;
  units: number;
  total: number;
  /** What the buyer pays now when choosing the deposit (deposit percent of the total, rounded up). */
  depositAmount: number;
  /** Private upload (CUSTOM_PREVIEW) the buyer approves. */
  previewUploadId: Types.ObjectId;
  note: string | null;
  expiresAt: Date;
  quotedBy: Types.ObjectId;
  quotedAt: Date;
}

export interface CustomApprovalRecord {
  version: number;
  payChoice: PayChoice;
  /** What the online payment asks for: depositAmount or total of that version. */
  amountDue: number;
  at: Date;
}

export interface CustomDeliveryRecord {
  method: DeliveryMethod;
  zoneId: Types.ObjectId | null;
  address: DeliveryAddress | null;
  pickupAddress: LocalizedText | null;
}

export interface CustomOrderRecord {
  _id: Types.ObjectId;
  /** For staff: C-000001. */
  number: string;
  /** For the buyer: 8 readable characters (stored without the dash). */
  publicCode: string;
  status: CustomOrderStatus;
  language: 'sw' | 'en';
  customer: { name: string; phone: string; email: string | null };
  productId: Types.ObjectId;
  colourId: Types.ObjectId;
  /** Snapshots for staff and the buyer (rule 3). */
  productName: LocalizedText;
  colourName: LocalizedText;
  sizes: CustomSizeRecord[];
  prints: CustomPrintRecord[];
  designUploadId: Types.ObjectId;
  notes: string | null;
  delivery: CustomDeliveryRecord;
  quotes: CustomQuoteRecord[];
  /** The approval of the current quote; cleared by a new quote. */
  approval: CustomApprovalRecord | null;
  /** What the buyer asked to change (CHANGES_REQUESTED). */
  changeRequest: string | null;
  rejectReason: string | null;
  cancelReason: string | null;
  paymentStatus: CustomPaymentStatus;
  /** The normal order made when the payment arrived. */
  orderId: Types.ObjectId | null;
  statusHistory: { from: CustomOrderStatus | null; to: CustomOrderStatus; at: Date; by: string }[];
  createdAt: Date;
  updatedAt: Date;
}

/** The current quote (the last version), or null before the first. */
export const currentQuote = (c: Pick<CustomOrderRecord, 'quotes'>): CustomQuoteRecord | null =>
  c.quotes.length ? c.quotes[c.quotes.length - 1]! : null;

const sizeSchema = new Schema<CustomSizeRecord>(
  {
    size: { type: String, enum: SIZES, required: true },
    quantity: { type: Number, required: true, min: 1 },
  },
  { _id: false },
);
const printSchema = new Schema<CustomPrintRecord>(
  {
    position: { type: String, enum: Object.values(PrintPosition), required: true },
    size: { type: String, enum: Object.values(PrintSize), required: true },
  },
  { _id: false },
);
const quoteSchema = new Schema<CustomQuoteRecord>(
  {
    version: { type: Number, required: true },
    shirtUnitPrice: { type: Number, required: true, min: 0 },
    printUnitPrice: { type: Number, required: true, min: 0 },
    designFee: { type: Number, required: true, min: 0 },
    deliveryFee: { type: Number, required: true, min: 0 },
    units: { type: Number, required: true, min: 1 },
    total: { type: Number, required: true, min: 0 },
    depositAmount: { type: Number, required: true, min: 0 },
    previewUploadId: { type: Schema.Types.ObjectId, required: true },
    note: { type: String, default: null },
    expiresAt: { type: Date, required: true },
    quotedBy: { type: Schema.Types.ObjectId, required: true },
    quotedAt: { type: Date, required: true },
  },
  { _id: false },
);
const approvalSchema = new Schema<CustomApprovalRecord>(
  {
    version: { type: Number, required: true },
    payChoice: { type: String, enum: Object.values(PayChoice), required: true },
    amountDue: { type: Number, required: true, min: 0 },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const customOrderSchema = new Schema<CustomOrderRecord>(
  {
    number: { type: String, required: true },
    publicCode: { type: String, required: true },
    status: { type: String, enum: Object.values(CustomOrderStatus), required: true },
    language: { type: String, enum: ['sw', 'en'], required: true },
    customer: {
      type: new Schema(
        {
          name: { type: String, required: true },
          phone: { type: String, required: true },
          email: { type: String, default: null },
        },
        { _id: false },
      ),
      required: true,
    },
    productId: { type: Schema.Types.ObjectId, required: true },
    colourId: { type: Schema.Types.ObjectId, required: true },
    productName: { type: localizedTextSchema, required: true },
    colourName: { type: localizedTextSchema, required: true },
    sizes: { type: [sizeSchema], required: true },
    prints: { type: [printSchema], required: true },
    designUploadId: { type: Schema.Types.ObjectId, required: true },
    notes: { type: String, default: null },
    delivery: { type: Schema.Types.Mixed, required: true },
    quotes: { type: [quoteSchema], default: [] },
    approval: { type: approvalSchema, default: null },
    changeRequest: { type: String, default: null },
    rejectReason: { type: String, default: null },
    cancelReason: { type: String, default: null },
    paymentStatus: { type: String, enum: Object.values(CustomPaymentStatus), required: true },
    orderId: { type: Schema.Types.ObjectId, default: null },
    statusHistory: {
      type: [
        new Schema(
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
customOrderSchema.index({ number: 1 }, { unique: true });
customOrderSchema.index({ publicCode: 1 }, { unique: true });
// Staff lists (by status, newest first), print queue, and the order link.
customOrderSchema.index({ status: 1, _id: -1 });
customOrderSchema.index({ paymentStatus: 1, _id: -1 });
customOrderSchema.index(
  { orderId: 1 },
  { partialFilterExpression: { orderId: { $type: 'objectId' } } },
);
customOrderSchema.index({ 'customer.phone': 1, _id: -1 });

export const CUSTOM_ORDER_ENTITY = 'custom_order';

export const CustomOrderModel = mongoose.model<CustomOrderRecord>(
  'CustomOrder',
  customOrderSchema,
  'custom_orders',
);
