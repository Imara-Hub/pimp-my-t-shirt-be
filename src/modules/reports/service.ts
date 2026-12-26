import type { Types } from 'mongoose';
import { z } from 'zod';
import { toCsv } from '../../lib/csv.js';
import { shopDay, shopDayStart, shopDaysBetween } from '../../lib/dates.js';
import { parseInput } from '../../lib/validate.js';
import type { LocalizedText } from '../../shared/localized.js';
import { DeliveryMethod } from '../../shared/delivery.js';
import { OrderStatus, PaymentStatus } from '../../shared/orders.js';
import { PaymentMethod } from '../../shared/cart.js';
import {
  ItemGroup,
  MAX_REPORT_DAYS,
  PICKUP_KEY,
  ReportCsv,
  SalesGroup,
} from '../../shared/reports.js';
import { ProductModel, VariantModel, type ProductRecord } from '../catalogue/model.js';
import { LiveSessionModel, type LiveSessionRecord } from '../live/model.js';
import { liveResults } from '../live/service.js';
import { OrderModel, type OrderRecord } from '../orders/model.js';

// --- the period ---------------------------------------------------------------------------------

const zDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
  .refine((d) => {
    // 2027-02-30 is not a date (Date would roll it over, or be invalid).
    const t = Date.parse(`${d}T00:00:00Z`);
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
  }, 'is not a date');

const PeriodInput = z
  .object({ from: zDay, to: zDay })
  .refine((p) => p.to > p.from, { path: ['to'], message: 'must be after from' })
  .refine(
    (p) =>
      (Date.parse(`${p.to}T00:00:00Z`) - Date.parse(`${p.from}T00:00:00Z`)) / 86_400_000 <=
      MAX_REPORT_DAYS,
    { path: ['to'], message: `at most ${MAX_REPORT_DAYS} days` },
  );

/** Shop days `from` (inclusive) to `to` (exclusive), in Dar es Salaam (rule 18). */
export interface Period {
  from: string;
  to: string;
  start: Date;
  end: Date;
}

export function parsePeriod(raw: unknown): Period {
  const p = parseInput(PeriodInput, raw);
  return { ...p, start: shopDayStart(p.from), end: shopDayStart(p.to) };
}

// --- which orders count -------------------------------------------------------------------------

/**
 * Sold: confirmed or later, not cancelled or returned. Units and sales come from these. Money
 * received and refunded is counted on every order placed in the period (a cancelled order that was
 * paid and refunded shows both).
 */
const NOT_SOLD: readonly OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.EXPIRED,
  OrderStatus.CANCELLED,
  OrderStatus.RETURNED,
];
export const isSold = (status: OrderStatus): boolean => !NOT_SOLD.includes(status);

type ReportOrder = Pick<
  OrderRecord,
  | '_id'
  | 'status'
  | 'paymentStatus'
  | 'paymentMethod'
  | 'channel'
  | 'delivery'
  | 'lines'
  | 'subtotal'
  | 'discount'
  | 'deliveryFee'
  | 'designFee'
  | 'total'
  | 'amountPaid'
  | 'amountRefunded'
  | 'createdAt'
>;

const PROJECTION = {
  status: 1,
  paymentStatus: 1,
  paymentMethod: 1,
  channel: 1,
  'delivery.method': 1,
  'delivery.zoneId': 1,
  'delivery.zoneName': 1,
  lines: 1,
  subtotal: 1,
  discount: 1,
  deliveryFee: 1,
  designFee: 1,
  total: 1,
  amountPaid: 1,
  amountRefunded: 1,
  createdAt: 1,
};

/** Every order placed in the period, streamed (one at a time, not all in memory). */
async function eachOrder(period: Period, visit: (o: ReportOrder) => void): Promise<void> {
  const cursor = OrderModel.find({ createdAt: { $gte: period.start, $lt: period.end } }, PROJECTION)
    .lean<ReportOrder>()
    .cursor();
  for await (const o of cursor) visit(o);
}

// --- sales by day, channel, payment method, zone --------------------------------------------

export interface SalesRow {
  key: string;
  label: LocalizedText | null;
  /** Sold orders. */
  orders: number;
  units: number;
  /** Items before the discount. */
  itemsRevenue: number;
  discounts: number;
  deliveryFees: number;
  designFees: number;
  /** What the sold orders come to: items - discounts + delivery + design fees. */
  sales: number;
  /** Money that came in, on every order placed in the period. */
  received: number;
  /** Money given back. */
  refunded: number;
  /** received - refunded. */
  netReceived: number;
  /** Money that came in and must still be given back (REFUND_DUE). */
  refundDue: number;
  /** Still to collect on sold orders (pay on delivery, custom order balances). */
  unpaid: number;
  /** The part of `unpaid` on pay-on-delivery orders. */
  unpaidPayOnDelivery: number;
}

const emptySales = (key: string, label: LocalizedText | null): SalesRow => ({
  key,
  label,
  orders: 0,
  units: 0,
  itemsRevenue: 0,
  discounts: 0,
  deliveryFees: 0,
  designFees: 0,
  sales: 0,
  received: 0,
  refunded: 0,
  netReceived: 0,
  refundDue: 0,
  unpaid: 0,
  unpaidPayOnDelivery: 0,
});

function addOrder(row: SalesRow, o: ReportOrder): void {
  const paid = o.amountPaid ?? 0;
  const refunded = o.amountRefunded ?? 0;
  row.received += paid;
  row.refunded += refunded;
  row.netReceived += paid - refunded;
  if (o.paymentStatus === PaymentStatus.REFUND_DUE) row.refundDue += paid - refunded;
  if (!isSold(o.status)) return;
  const designFee = o.designFee ?? 0;
  const discount = o.discount ?? 0;
  row.orders += 1;
  row.units += o.lines.reduce((n, l) => n + l.quantity, 0);
  row.itemsRevenue += o.subtotal;
  row.discounts += discount;
  row.deliveryFees += o.deliveryFee;
  row.designFees += designFee;
  row.sales += o.total;
  const due = Math.max(0, o.total - paid);
  row.unpaid += due;
  if (o.paymentMethod === PaymentMethod.PAY_ON_DELIVERY) row.unpaidPayOnDelivery += due;
}

const PICKUP_LABEL: LocalizedText = { sw: 'Kuchukua dukani', en: 'Shop pickup' };

function salesKey(group: SalesGroup, o: ReportOrder): { key: string; label: LocalizedText | null } {
  switch (group) {
    case SalesGroup.DAY:
      return { key: shopDay(o.createdAt), label: null };
    case SalesGroup.CHANNEL:
      return { key: o.channel, label: null };
    case SalesGroup.PAYMENT_METHOD:
      return { key: o.paymentMethod, label: null };
    case SalesGroup.ZONE:
      return o.delivery.method === DeliveryMethod.PICKUP || !o.delivery.zoneId
        ? { key: PICKUP_KEY, label: PICKUP_LABEL }
        : { key: o.delivery.zoneId.toHexString(), label: o.delivery.zoneName ?? null };
  }
}

export interface SalesReport {
  period: Period;
  totals: SalesRow;
  rows: SalesRow[];
}

const SalesArgs = z.object({ groupBy: z.enum(SalesGroup) });

/** OWNER, MANAGER. Days come in order (every day of the period, empty ones too); others by sales. */
export async function salesReport(rawPeriod: unknown, rawGroup: unknown): Promise<SalesReport> {
  const period = parsePeriod(rawPeriod);
  const { groupBy } = parseInput(SalesArgs, { groupBy: rawGroup });
  const totals = emptySales('TOTAL', null);
  const rows = new Map<string, SalesRow>();
  if (groupBy === SalesGroup.DAY) {
    for (const day of shopDaysBetween(period.from, period.to)) rows.set(day, emptySales(day, null));
  }
  await eachOrder(period, (o) => {
    const { key, label } = salesKey(groupBy, o);
    let row = rows.get(key);
    if (!row) rows.set(key, (row = emptySales(key, label)));
    addOrder(row, o);
    addOrder(totals, o);
  });
  const list = [...rows.values()];
  if (groupBy === SalesGroup.DAY) list.sort((a, b) => a.key.localeCompare(b.key));
  else list.sort((a, b) => b.sales - a.sales || a.key.localeCompare(b.key));
  return { period, totals, rows: list };
}

// --- sales by product, size, colour; best sellers -------------------------------------------

export interface ItemRow {
  key: string;
  label: LocalizedText | null;
  /** The product, when grouped by product. */
  productId: Types.ObjectId | null;
  /** Sold orders with this item. */
  orders: number;
  units: number;
  /** Line totals, before order discounts (they are not split per line). */
  itemsRevenue: number;
  /** Cost of the units whose cost was known when sold (snapshot). */
  itemsCost: number;
  /** Units sold without a known cost (left out of itemsCost). */
  unitsWithoutCost: number;
  /** Units sold at a live session's price. */
  liveUnits: number;
}

export interface ItemReport {
  period: Period;
  totals: ItemRow;
  rows: ItemRow[];
}

const emptyItem = (
  key: string,
  label: LocalizedText | null,
  productId: Types.ObjectId | null = null,
): ItemRow => ({
  key,
  label,
  productId,
  orders: 0,
  units: 0,
  itemsRevenue: 0,
  itemsCost: 0,
  unitsWithoutCost: 0,
  liveUnits: 0,
});

type Line = OrderRecord['lines'][number];

function addLine(row: ItemRow, l: Line): void {
  row.units += l.quantity;
  row.itemsRevenue += l.lineTotal;
  if (l.unitCost === null || l.unitCost === undefined) row.unitsWithoutCost += l.quantity;
  else row.itemsCost += l.unitCost * l.quantity;
  if (l.live) row.liveUnits += l.quantity;
}

function itemKey(group: ItemGroup, l: Line) {
  switch (group) {
    case ItemGroup.PRODUCT:
      return { key: l.productId.toHexString(), label: l.productName, productId: l.productId };
    case ItemGroup.SIZE:
      return { key: l.size, label: null, productId: null };
    case ItemGroup.COLOUR:
      // Colours belong to products: the same name across products is one row.
      return { key: l.colourName.en.trim().toLowerCase(), label: l.colourName, productId: null };
  }
}

const ItemArgs = z.object({
  groupBy: z.enum(ItemGroup),
  first: z.number().int().min(1).max(500).nullish(),
});

/** OWNER, MANAGER. Most units first; `first` keeps the top rows (best sellers). */
export async function itemSalesReport(
  rawPeriod: unknown,
  rawGroup: unknown,
  rawFirst?: unknown,
): Promise<ItemReport> {
  const period = parsePeriod(rawPeriod);
  const { groupBy, first } = parseInput(ItemArgs, { groupBy: rawGroup, first: rawFirst });
  const totals = emptyItem('TOTAL', null);
  const rows = new Map<string, ItemRow>();
  await eachOrder(period, (o) => {
    if (!isSold(o.status)) return;
    totals.orders += 1;
    const seen = new Set<string>();
    for (const l of o.lines) {
      const { key, label, productId } = itemKey(groupBy, l);
      let row = rows.get(key);
      // The newest name wins (orders come oldest first).
      if (!row) rows.set(key, (row = emptyItem(key, label, productId)));
      else if (label) row.label = label;
      addLine(row, l);
      addLine(totals, l);
      if (!seen.has(key)) {
        row.orders += 1;
        seen.add(key);
      }
    }
  });
  const list = [...rows.values()].sort(
    (a, b) => b.units - a.units || b.itemsRevenue - a.itemsRevenue || a.key.localeCompare(b.key),
  );
  return { period, totals, rows: first ? list.slice(0, first) : list };
}

// --- live sessions ------------------------------------------------------------------------------

/** OWNER, MANAGER. Sessions that went live in the period, oldest first, for comparing them. */
export async function liveSessionReport(rawPeriod: unknown): Promise<LiveSessionRecord[]> {
  const period = parsePeriod(rawPeriod);
  return LiveSessionModel.find({ startedAt: { $gte: period.start, $lt: period.end } })
    .sort({ startedAt: 1 })
    .limit(500)
    .lean<LiveSessionRecord[]>();
}

// --- stock value --------------------------------------------------------------------------------

export interface StockValueRow {
  productId: Types.ObjectId;
  productName: LocalizedText;
  /** On the shelf for online sales (reserved units included: they have not left yet). */
  units: number;
  /** Units × cost, for the units whose cost is known. */
  costValue: number;
  /** Units × today's selling price. */
  retailValue: number;
  unitsWithoutCost: number;
}

export interface StockValueReport {
  totals: Omit<StockValueRow, 'productId' | 'productName'>;
  rows: StockValueRow[];
}

/** OWNER, MANAGER. Today's online stock at cost and at selling price, largest cost value first. */
export async function stockValueReport(): Promise<StockValueReport> {
  const variants = await VariantModel.find(
    { onHand: { $gt: 0 } },
    { productId: 1, onHand: 1, cost: 1, price: 1 },
  ).lean();
  const products = new Map(
    (
      await ProductModel.find(
        { _id: { $in: [...new Set(variants.map((v) => v.productId.toHexString()))] } },
        { name: 1, price: 1, cost: 1 },
      ).lean<Pick<ProductRecord, '_id' | 'name' | 'price' | 'cost'>[]>()
    ).map((p) => [p._id.toHexString(), p]),
  );
  const totals = { units: 0, costValue: 0, retailValue: 0, unitsWithoutCost: 0 };
  const rows = new Map<string, StockValueRow>();
  for (const v of variants) {
    const product = products.get(v.productId.toHexString());
    if (!product) continue;
    let row = rows.get(v.productId.toHexString());
    if (!row) {
      row = {
        productId: v.productId,
        productName: product.name,
        units: 0,
        costValue: 0,
        retailValue: 0,
        unitsWithoutCost: 0,
      };
      rows.set(v.productId.toHexString(), row);
    }
    const cost = v.cost ?? product.cost;
    const price = v.price ?? product.price;
    for (const target of [row, totals]) {
      target.units += v.onHand;
      target.retailValue += v.onHand * price;
      if (cost === null || cost === undefined) target.unitsWithoutCost += v.onHand;
      else target.costValue += v.onHand * cost;
    }
  }
  return {
    totals,
    rows: [...rows.values()].sort(
      (a, b) =>
        b.costValue - a.costValue ||
        b.units - a.units ||
        a.productName.en.localeCompare(b.productName.en),
    ),
  };
}

// --- CSV export ---------------------------------------------------------------------------------

export interface CsvFile {
  filename: string;
  content: string;
}

const CsvArgs = z.object({ report: z.enum(ReportCsv), language: z.enum(['sw', 'en']).nullish() });

const SALES_HEADER = [
  'key',
  'label',
  'orders',
  'units',
  'items_revenue',
  'discounts',
  'delivery_fees',
  'design_fees',
  'sales',
  'received',
  'refunded',
  'net_received',
  'refund_due',
  'unpaid',
  'unpaid_pay_on_delivery',
];
const ITEM_HEADER = [
  'key',
  'label',
  'orders',
  'units',
  'items_revenue',
  'items_cost',
  'units_without_cost',
  'live_units',
];

const SALES_CSV: Partial<Record<ReportCsv, SalesGroup>> = {
  SALES_BY_DAY: SalesGroup.DAY,
  SALES_BY_CHANNEL: SalesGroup.CHANNEL,
  SALES_BY_PAYMENT_METHOD: SalesGroup.PAYMENT_METHOD,
  SALES_BY_ZONE: SalesGroup.ZONE,
};
const ITEM_CSV: Partial<Record<ReportCsv, ItemGroup>> = {
  SALES_BY_PRODUCT: ItemGroup.PRODUCT,
  SALES_BY_SIZE: ItemGroup.SIZE,
  SALES_BY_COLOUR: ItemGroup.COLOUR,
};

/**
 * OWNER, MANAGER. One report as CSV, with a TOTAL row last for the sales reports. Stock value is
 * today's and takes no period.
 */
export async function reportCsv(rawArgs: {
  report: unknown;
  from?: unknown;
  to?: unknown;
  language?: unknown;
}): Promise<CsvFile> {
  const { report, language } = parseInput(CsvArgs, {
    report: rawArgs.report,
    language: rawArgs.language,
  });
  const lang = language ?? 'sw';
  const text = (t: LocalizedText | null) => (t ? t[lang] : null);
  const name = (from: string, to: string) => `${report.toLowerCase()}_${from}_${to}.csv`;
  const salesGroup = SALES_CSV[report];
  const itemGroup = ITEM_CSV[report];

  if (salesGroup) {
    const r = await salesReport({ from: rawArgs.from, to: rawArgs.to }, salesGroup);
    const line = (x: SalesRow) => [
      x.key,
      text(x.label),
      x.orders,
      x.units,
      x.itemsRevenue,
      x.discounts,
      x.deliveryFees,
      x.designFees,
      x.sales,
      x.received,
      x.refunded,
      x.netReceived,
      x.refundDue,
      x.unpaid,
      x.unpaidPayOnDelivery,
    ];
    return {
      filename: name(r.period.from, r.period.to),
      content: toCsv(SALES_HEADER, [...r.rows.map(line), line(r.totals)]),
    };
  }
  if (itemGroup) {
    const r = await itemSalesReport({ from: rawArgs.from, to: rawArgs.to }, itemGroup);
    const line = (x: ItemRow) => [
      x.key,
      text(x.label),
      x.orders,
      x.units,
      x.itemsRevenue,
      x.itemsCost,
      x.unitsWithoutCost,
      x.liveUnits,
    ];
    return {
      filename: name(r.period.from, r.period.to),
      content: toCsv(ITEM_HEADER, [...r.rows.map(line), line(r.totals)]),
    };
  }
  if (report === ReportCsv.LIVE_SESSIONS) {
    const period = parsePeriod({ from: rawArgs.from, to: rawArgs.to });
    const sessions = await liveSessionReport({ from: period.from, to: period.to });
    const rows = [];
    for (const s of sessions) {
      const r = await liveResults(s);
      rows.push([
        s.code,
        s.title[lang],
        s.startedAt ? s.startedAt.toISOString() : null,
        s.endedAt ? s.endedAt.toISOString() : null,
        r.visits,
        r.ordersPlaced,
        r.orders,
        r.units,
        r.revenue,
        r.paidRevenue,
        r.unpaidRevenue,
      ]);
    }
    return {
      filename: name(period.from, period.to),
      content: toCsv(
        [
          'code',
          'title',
          'started_at',
          'ended_at',
          'visits',
          'orders_placed',
          'orders',
          'live_units',
          'revenue',
          'paid_revenue',
          'unpaid_revenue',
        ],
        rows,
      ),
    };
  }
  const r = await stockValueReport();
  const today = shopDay(new Date());
  return {
    filename: `stock_value_${today}.csv`,
    content: toCsv(
      ['product_id', 'product', 'units', 'cost_value', 'retail_value', 'units_without_cost'],
      [
        ...r.rows.map((x) => [
          x.productId.toHexString(),
          x.productName[lang],
          x.units,
          x.costValue,
          x.retailValue,
          x.unitsWithoutCost,
        ]),
        [
          'TOTAL',
          null,
          r.totals.units,
          r.totals.costValue,
          r.totals.retailValue,
          r.totals.unitsWithoutCost,
        ],
      ],
    ),
  };
}
