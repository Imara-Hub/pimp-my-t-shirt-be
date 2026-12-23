import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { csvCell, toCsv } from '../../lib/csv.js';
import { shopDay, shopDayStart, shopDaysBetween } from '../../lib/dates.js';
import { createApp } from '../../http/app.js';
import { ProductModel, VariantModel } from '../catalogue/model.js';
import { LiveSessionModel } from '../live/model.js';
import { OrderModel } from '../orders/model.js';
import { StaffModel } from '../staff/model.js';
import * as reports from './service.js';
import { insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { connectTestDb, disconnectTestDb } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';

const app = createApp();
const PERIOD = { from: '2027-03-01', to: '2027-03-03' };

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  for (const name of ['orders', 'products', 'variants', 'live_sessions']) {
    await OrderModel.db.collection(name).deleteMany({});
  }
  await StaffModel.deleteMany({});
});

// --- the hand-checked dataset -------------------------------------------------------------------

const zone = new Types.ObjectId();
const zoneName = { sw: 'Kati', en: 'Centre' };
const tee = new Types.ObjectId();
const hoodie = new Types.ObjectId();
const live = new Types.ObjectId();

interface LineSpec {
  product: 'tee' | 'hoodie';
  size: string;
  quantity: number;
  unitPrice: number;
  unitCost: number | null;
  live?: boolean;
}

function line(l: LineSpec) {
  const isTee = l.product === 'tee';
  return {
    variantId: new Types.ObjectId(),
    productId: isTee ? tee : hoodie,
    sku: `${l.product}-${l.size}`,
    productName: isTee ? { sw: 'Fulana', en: 'Tee' } : { sw: 'Hudi', en: 'Hoodie' },
    colourName: isTee ? { sw: 'Nyeusi', en: 'Black' } : { sw: 'Nyeupe', en: 'White' },
    size: l.size,
    unitPrice: l.unitPrice,
    unitCost: l.unitCost,
    quantity: l.quantity,
    lineTotal: l.unitPrice * l.quantity,
    live: l.live ?? false,
  };
}

let seq = 0;
function order(o: {
  at: string;
  channel?: string;
  method?: string;
  status: string;
  paymentStatus: string;
  pickup?: boolean;
  lines: LineSpec[];
  discount?: number;
  designFee?: number;
  paid?: number;
  refunded?: number;
  liveSessionId?: Types.ObjectId;
}) {
  const lines = o.lines.map(line);
  const subtotal = lines.reduce((n, l) => n + l.lineTotal, 0);
  const fee = o.pickup ? 0 : 5_000;
  const discount = o.discount ?? 0;
  const designFee = o.designFee ?? 0;
  seq += 1;
  return {
    number: `W-${String(seq).padStart(6, '0')}`,
    clientRequestId: `request-${seq}`,
    reservationId: new Types.ObjectId(),
    publicCode: `CODE${seq}`,
    channel: o.channel ?? 'WEB',
    liveSessionId: o.liveSessionId ?? null,
    status: o.status,
    paymentStatus: o.paymentStatus,
    paymentMethod: o.method ?? 'ONLINE',
    customer: { name: 'Asha', phone: '+255712000000', email: null },
    lines,
    delivery: o.pickup
      ? { method: 'PICKUP', zoneId: null, zoneName: null, fee: 0 }
      : { method: 'DELIVERY', zoneId: zone, zoneName, fee },
    subtotal,
    discount,
    deliveryFee: fee,
    designFee,
    total: subtotal - discount + fee + designFee,
    amountPaid: o.paid ?? 0,
    amountRefunded: o.refunded ?? 0,
    createdAt: new Date(o.at),
    updatedAt: new Date(o.at),
  };
}

/**
 * Shop days are Africa/Dar_es_Salaam (UTC+3): 21:00 UTC is midnight there.
 *
 * Sold (confirmed or later, not cancelled/returned): O1, O2, O3, O5, O8.
 *   units 2+1+3+1+2 = 9; items 40 000+35 000+45 000+20 000+60 000 = 200 000; discount 4 000;
 *   delivery 5 000+0+5 000+0+5 000 = 15 000; design 15 000; sales 41 000+35 000+50 000+20 000+80 000
 *   = 226 000 (= 200 000 - 4 000 + 15 000 + 15 000).
 * Received (every order in the period): 41 000+50 000+25 000+20 000+30 000+40 000+20 000 = 226 000;
 *   refunded 25 000 (O4); net 201 000; refund due 30 000 (O6) + 20 000 (O10) = 50 000.
 * Unpaid on sold orders: O2 35 000 (pay on delivery) + O8 40 000 (custom balance) = 75 000.
 */
async function seed() {
  await OrderModel.collection.insertMany([
    // Outside: 23:59 on 28 Feb in Dar.
    order({
      at: '2027-02-28T20:59:00Z',
      status: 'DELIVERED',
      paymentStatus: 'PAID',
      paid: 25_000,
      lines: [{ product: 'tee', size: 'M', quantity: 1, unitPrice: 20_000, unitCost: 8_000 }],
    }),
    // O1 (1 Mar): delivered, paid online, 10% code.
    order({
      at: '2027-03-01T08:00:00Z',
      status: 'DELIVERED',
      paymentStatus: 'PAID',
      discount: 4_000,
      paid: 41_000,
      lines: [{ product: 'tee', size: 'M', quantity: 2, unitPrice: 20_000, unitCost: 8_000 }],
    }),
    // O2 (1 Mar, 23:59 in Dar): pay on delivery, pickup, not collected yet, cost unknown.
    order({
      at: '2027-03-01T20:59:00Z',
      method: 'PAY_ON_DELIVERY',
      status: 'CONFIRMED',
      paymentStatus: 'UNPAID',
      pickup: true,
      lines: [{ product: 'hoodie', size: 'XL', quantity: 1, unitPrice: 35_000, unitCost: null }],
    }),
    // O10 (1 Mar): returned, money still to give back.
    order({
      at: '2027-03-01T09:00:00Z',
      status: 'RETURNED',
      paymentStatus: 'REFUND_DUE',
      pickup: true,
      paid: 20_000,
      lines: [{ product: 'tee', size: 'M', quantity: 1, unitPrice: 20_000, unitCost: 8_000 }],
    }),
    // O3 (2 Mar, 00:00 in Dar): TikTok live, shipped, paid.
    order({
      at: '2027-03-01T21:00:00Z',
      channel: 'TIKTOK_LIVE',
      status: 'SHIPPED',
      paymentStatus: 'PAID',
      paid: 50_000,
      liveSessionId: live,
      lines: [
        { product: 'tee', size: 'L', quantity: 3, unitPrice: 15_000, unitCost: 8_000, live: true },
      ],
    }),
    // O4 (2 Mar): paid, cancelled, refunded.
    order({
      at: '2027-03-02T10:00:00Z',
      status: 'CANCELLED',
      paymentStatus: 'REFUNDED',
      paid: 25_000,
      refunded: 25_000,
      lines: [{ product: 'tee', size: 'M', quantity: 1, unitPrice: 20_000, unitCost: 8_000 }],
    }),
    // O5 (2 Mar): pay at pickup, collected.
    order({
      at: '2027-03-02T11:00:00Z',
      method: 'PAY_ON_DELIVERY',
      status: 'PICKED_UP',
      paymentStatus: 'PAID',
      pickup: true,
      paid: 20_000,
      lines: [{ product: 'tee', size: 'M', quantity: 1, unitPrice: 20_000, unitCost: 8_000 }],
    }),
    // O6 (2 Mar): paid after expiry, no stock: refund due.
    order({
      at: '2027-03-02T12:00:00Z',
      status: 'EXPIRED',
      paymentStatus: 'REFUND_DUE',
      paid: 30_000,
      lines: [{ product: 'hoodie', size: 'XL', quantity: 1, unitPrice: 25_000, unitCost: null }],
    }),
    // O7 (2 Mar): still pending.
    order({
      at: '2027-03-02T13:00:00Z',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      lines: [{ product: 'tee', size: 'M', quantity: 1, unitPrice: 20_000, unitCost: 8_000 }],
    }),
    // O8 (2 Mar): custom order, deposit paid.
    order({
      at: '2027-03-02T14:00:00Z',
      status: 'CONFIRMED',
      paymentStatus: 'PARTIALLY_PAID',
      designFee: 15_000,
      paid: 40_000,
      lines: [{ product: 'tee', size: 'M', quantity: 2, unitPrice: 30_000, unitCost: 8_000 }],
    }),
    // Outside: 00:00 on 3 Mar in Dar.
    order({
      at: '2027-03-02T21:00:00Z',
      status: 'DELIVERED',
      paymentStatus: 'PAID',
      paid: 25_000,
      lines: [{ product: 'tee', size: 'M', quantity: 1, unitPrice: 20_000, unitCost: 8_000 }],
    }),
  ]);
}

const money = (r: reports.SalesRow) => {
  const { key: _k, label: _l, ...rest } = r;
  return rest;
};

// --- shop days ------------------------------------------------------------------------------

describe('shop days', () => {
  it('days are Dar es Salaam days (UTC+3)', () => {
    expect(shopDay(new Date('2027-03-01T20:59:59Z'))).toBe('2027-03-01');
    expect(shopDay(new Date('2027-03-01T21:00:00Z'))).toBe('2027-03-02');
    expect(shopDayStart('2027-03-02').toISOString()).toBe('2027-03-01T21:00:00.000Z');
    expect(shopDayStart('2027-01-01').toISOString()).toBe('2026-12-31T21:00:00.000Z');
    expect(shopDaysBetween('2027-02-27', '2027-03-02')).toEqual([
      '2027-02-27',
      '2027-02-28',
      '2027-03-01',
    ]);
  });

  it('a bad period is refused', () => {
    for (const p of [
      { from: '2027-03-02', to: '2027-03-02' },
      { from: '2027-03-02', to: '2027-03-01' },
      { from: '2027-02-30', to: '2027-03-01' },
      { from: '1/3/2027', to: '2027-03-01' },
      { from: '2026-01-01', to: '2027-01-03' },
    ]) {
      expect(() => reports.parsePeriod(p)).toThrow(
        expect.objectContaining({ code: 'BAD_USER_INPUT' }),
      );
    }
    expect(reports.parsePeriod({ from: '2026-01-01', to: '2027-01-02' }).to).toBe('2027-01-02');
  });
});

// --- done when: totals match the hand-checked dataset ----------------------------------------

describe('done when: report totals match a hand-checked seed dataset', () => {
  const TOTALS = {
    orders: 5,
    units: 9,
    itemsRevenue: 200_000,
    discounts: 4_000,
    deliveryFees: 15_000,
    designFees: 15_000,
    sales: 226_000,
    received: 226_000,
    refunded: 25_000,
    netReceived: 201_000,
    refundDue: 50_000,
    unpaid: 75_000,
    unpaidPayOnDelivery: 35_000,
  };

  it('by day', async () => {
    await seed();
    const r = await reports.salesReport(PERIOD, 'DAY');
    expect(money(r.totals)).toEqual(TOTALS);
    expect(r.rows.map((x) => [x.key, money(x)])).toEqual([
      [
        '2027-03-01',
        {
          orders: 2,
          units: 3,
          itemsRevenue: 75_000,
          discounts: 4_000,
          deliveryFees: 5_000,
          designFees: 0,
          sales: 76_000,
          received: 61_000,
          refunded: 0,
          netReceived: 61_000,
          refundDue: 20_000,
          unpaid: 35_000,
          unpaidPayOnDelivery: 35_000,
        },
      ],
      [
        '2027-03-02',
        {
          orders: 3,
          units: 6,
          itemsRevenue: 125_000,
          discounts: 0,
          deliveryFees: 10_000,
          designFees: 15_000,
          sales: 150_000,
          received: 165_000,
          refunded: 25_000,
          netReceived: 140_000,
          refundDue: 30_000,
          unpaid: 40_000,
          unpaidPayOnDelivery: 0,
        },
      ],
    ]);
  });

  it('every day of the period is listed, empty ones too', async () => {
    await seed();
    const r = await reports.salesReport({ from: '2027-03-01', to: '2027-03-05' }, 'DAY');
    expect(r.rows.map((x) => [x.key, x.orders])).toEqual([
      ['2027-03-01', 2],
      ['2027-03-02', 3],
      ['2027-03-03', 1],
      ['2027-03-04', 0],
    ]);
  });

  it('by channel, payment method and zone (each adds up to the same totals)', async () => {
    await seed();
    const pick = (r: reports.SalesReport) =>
      r.rows.map((x) => [x.key, x.orders, x.sales, x.received, x.unpaid]);

    const channel = await reports.salesReport(PERIOD, 'CHANNEL');
    expect(money(channel.totals)).toEqual(TOTALS);
    expect(pick(channel)).toEqual([
      ['WEB', 4, 176_000, 176_000, 75_000],
      ['TIKTOK_LIVE', 1, 50_000, 50_000, 0],
    ]);

    const method = await reports.salesReport(PERIOD, 'PAYMENT_METHOD');
    expect(money(method.totals)).toEqual(TOTALS);
    expect(pick(method)).toEqual([
      ['ONLINE', 3, 171_000, 206_000, 40_000],
      ['PAY_ON_DELIVERY', 2, 55_000, 20_000, 35_000],
    ]);
    expect(method.rows[1]!.unpaidPayOnDelivery).toBe(35_000);

    const zones = await reports.salesReport(PERIOD, 'ZONE');
    expect(money(zones.totals)).toEqual(TOTALS);
    expect(zones.rows.map((x) => [x.key, x.label?.en, x.orders, x.sales, x.received])).toEqual([
      [zone.toHexString(), 'Centre', 3, 171_000, 186_000],
      ['PICKUP', 'Shop pickup', 2, 55_000, 40_000],
    ]);
  });

  it('by product, size and colour; best sellers', async () => {
    await seed();
    const items = (r: reports.ItemReport) =>
      r.rows.map((x) => [
        x.key,
        x.orders,
        x.units,
        x.itemsRevenue,
        x.itemsCost,
        x.unitsWithoutCost,
        x.liveUnits,
      ]);
    const totals = {
      orders: 5,
      units: 9,
      itemsRevenue: 200_000,
      itemsCost: 64_000,
      unitsWithoutCost: 1,
      liveUnits: 3,
    };

    const products = await reports.itemSalesReport(PERIOD, 'PRODUCT');
    expect(products.totals).toMatchObject(totals);
    expect(items(products)).toEqual([
      [tee.toHexString(), 4, 8, 165_000, 64_000, 0, 3],
      [hoodie.toHexString(), 1, 1, 35_000, 0, 1, 0],
    ]);
    expect(products.rows[0]!.label).toEqual({ sw: 'Fulana', en: 'Tee' });

    const sizes = await reports.itemSalesReport(PERIOD, 'SIZE');
    expect(sizes.totals).toMatchObject(totals);
    expect(items(sizes)).toEqual([
      ['M', 3, 5, 120_000, 40_000, 0, 0],
      ['L', 1, 3, 45_000, 24_000, 0, 3],
      ['XL', 1, 1, 35_000, 0, 1, 0],
    ]);

    const colours = await reports.itemSalesReport(PERIOD, 'COLOUR');
    expect(items(colours)).toEqual([
      ['black', 4, 8, 165_000, 64_000, 0, 3],
      ['white', 1, 1, 35_000, 0, 1, 0],
    ]);

    const best = await reports.itemSalesReport(PERIOD, 'PRODUCT', 1);
    expect(best.rows.map((x) => x.key)).toEqual([tee.toHexString()]);
    expect(best.totals.units).toBe(9); // the totals still cover everything
  });

  it('live sessions that went live in the period, with their results', async () => {
    await seed();
    const base = {
      title: { sw: 'Live', en: 'Live' },
      status: 'ENDED',
      visits: 40,
      payOnDeliveryEnabled: true,
    };
    await LiveSessionModel.collection.insertMany([
      {
        _id: live,
        code: 'LIVE01',
        ...base,
        startedAt: new Date('2027-03-01T18:00:00Z'),
        endedAt: new Date('2027-03-01T22:00:00Z'),
      },
      { code: 'LIVE02', ...base, startedAt: new Date('2027-03-05T18:00:00Z'), endedAt: null },
    ]);
    const sessions = await reports.liveSessionReport(PERIOD);
    expect(sessions.map((s) => s.code)).toEqual(['LIVE01']);

    const csv = await reports.reportCsv({ report: 'LIVE_SESSIONS', ...PERIOD, language: 'en' });
    expect(csv.content.split('\r\n')[1]).toBe(
      'LIVE01,Live,2027-03-01T18:00:00.000Z,2027-03-01T22:00:00.000Z,40,1,1,3,50000,50000,0',
    );
  });

  it('CSV: one row per group and the totals last', async () => {
    await seed();
    const csv = await reports.reportCsv({ report: 'SALES_BY_DAY', ...PERIOD });
    expect(csv.filename).toBe('sales_by_day_2027-03-01_2027-03-03.csv');
    expect(csv.content.split('\r\n')).toEqual([
      'key,label,orders,units,items_revenue,discounts,delivery_fees,design_fees,sales,received,refunded,net_received,refund_due,unpaid,unpaid_pay_on_delivery',
      '2027-03-01,,2,3,75000,4000,5000,0,76000,61000,0,61000,20000,35000,35000',
      '2027-03-02,,3,6,125000,0,10000,15000,150000,165000,25000,140000,30000,40000,0',
      'TOTAL,,5,9,200000,4000,15000,15000,226000,226000,25000,201000,50000,75000,35000',
      '',
    ]);
    const products = await reports.reportCsv({ report: 'SALES_BY_PRODUCT', ...PERIOD });
    expect(products.content.split('\r\n')[1]).toBe(
      `${tee.toHexString()},Fulana,4,8,165000,64000,0,3`,
    );
  });
});

// --- stock value --------------------------------------------------------------------------------

describe('stock value', () => {
  it('units at cost and at selling price; unknown costs are counted apart', async () => {
    const a = new Types.ObjectId();
    const b = new Types.ObjectId();
    await ProductModel.collection.insertMany([
      { _id: a, slug: 'tee', name: { sw: 'Fulana', en: 'Tee' }, price: 25_000, cost: 10_000 },
      { _id: b, slug: 'hoodie', name: { sw: 'Hudi', en: 'Hoodie' }, price: 40_000, cost: null },
    ]);
    await VariantModel.collection.insertMany([
      {
        sku: 'T-M',
        size: 'M',
        colourId: new Types.ObjectId(),
        productId: a,
        onHand: 4,
        reserved: 1,
        price: null,
        cost: null,
      },
      {
        sku: 'T-L',
        size: 'L',
        colourId: new Types.ObjectId(),
        productId: a,
        onHand: 2,
        reserved: 0,
        price: 30_000,
        cost: 12_000,
      },
      {
        sku: 'T-XL',
        size: 'XL',
        colourId: new Types.ObjectId(),
        productId: a,
        onHand: 0,
        reserved: 0,
        price: null,
        cost: null,
      },
      {
        sku: 'H-M',
        size: 'M',
        colourId: new Types.ObjectId(),
        productId: b,
        onHand: 3,
        reserved: 0,
        price: null,
        cost: null,
      },
    ]);
    const r = await reports.stockValueReport();
    expect(r.totals).toEqual({
      units: 9,
      costValue: 64_000,
      retailValue: 280_000,
      unitsWithoutCost: 3,
    });
    expect(
      r.rows.map((x) => [
        x.productName.en,
        x.units,
        x.costValue,
        x.retailValue,
        x.unitsWithoutCost,
      ]),
    ).toEqual([
      ['Tee', 6, 64_000, 160_000, 0],
      ['Hoodie', 3, 0, 120_000, 3],
    ]);
    const csv = await reports.reportCsv({ report: 'STOCK_VALUE', language: 'en' });
    expect(csv.content.split('\r\n').at(-2)).toBe('TOTAL,,9,64000,280000,3');
  });
});

// --- CSV safety ---------------------------------------------------------------------------------

describe('CSV', () => {
  it('quotes when needed and never lets a name run as a formula', () => {
    expect(csvCell('Tee, black')).toBe('"Tee, black"');
    expect(csvCell('Say "hi"')).toBe('"Say ""hi"""');
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('+255712')).toBe("'+255712");
    expect(csvCell('-5')).toBe("'-5");
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell(null)).toBe('');
    expect(toCsv(['a', 'b'], [[1, 'x']])).toBe('a,b\r\n1,x\r\n');
  });
});

// --- GraphQL -----------------------------------------------------------------------------------

describe('GraphQL', () => {
  it('OWNER and MANAGER read reports; other staff are refused', async () => {
    await seed();
    const q = `query R($p: ReportPeriodInput!) {
      salesReport(period: $p, groupBy: DAY) { period { from to startsAt } totals { sales netReceived } rows { key } }
      itemSalesReport(period: $p, groupBy: PRODUCT, first: 1) { rows { product { id } units } }
      reportCsv(report: SALES_BY_ZONE, period: $p, language: EN) { filename contentType content }
    }`;
    const boss = (await loginAs(app, (await insertStaff('MANAGER')).email)).accessToken;
    const res = await gql<{
      salesReport: { period: { startsAt: string }; totals: { sales: number; netReceived: number } };
      itemSalesReport: { rows: { product: null; units: number }[] };
      reportCsv: { contentType: string; content: string };
    }>(app, q, { p: PERIOD }, { token: boss });
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data?.salesReport.period.startsAt).toBe('2027-02-28T21:00:00.000Z');
    expect(res.body.data?.salesReport.totals).toEqual({ sales: 226_000, netReceived: 201_000 });
    // The seeded products are not in the catalogue: product is null, the row stays.
    expect(res.body.data?.itemSalesReport.rows).toEqual([{ product: null, units: 8 }]);
    expect(res.body.data?.reportCsv.contentType).toBe('text/csv; charset=utf-8');
    expect(res.body.data?.reportCsv.content).toContain('PICKUP,Shop pickup,2,2,55000');

    const clerk = (await loginAs(app, (await insertStaff('ORDER_STAFF')).email)).accessToken;
    expect(errorCode(await gql(app, q, { p: PERIOD }, { token: clerk }))).toBe('FORBIDDEN');
    expect(errorCode(await gql(app, q, { p: PERIOD }))).toBe('UNAUTHENTICATED');
  });

  it('a CSV that needs a period refuses to run without one', async () => {
    const boss = (await loginAs(app, (await insertStaff('MANAGER')).email)).accessToken;
    const res = await gql(
      app,
      '{ reportCsv(report: SALES_BY_DAY) { filename } }',
      {},
      { token: boss },
    );
    expect(errorCode(res)).toBe('BAD_USER_INPUT');
    const stock = await gql(
      app,
      '{ reportCsv(report: STOCK_VALUE) { filename } }',
      {},
      { token: boss },
    );
    expect(stock.body.errors).toBeUndefined();
  });
});
