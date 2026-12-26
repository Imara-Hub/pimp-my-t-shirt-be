import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../http/app.js';
import { CustomOrderModel } from '../custom-orders/model.js';
import { OrderModel } from '../orders/model.js';
import { salesReport } from '../reports/service.js';
import { StaffModel } from '../staff/model.js';
import { shopDay } from '../../lib/dates.js';
import { customOrderCounts, orderCounts, refundDueCount, todaySales } from './service.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { insertStaff, loginAs } from '../../../test/helpers/auth.js';

const app = createApp();

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await OrderModel.collection.deleteMany({});
  await CustomOrderModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
});

/** Only the fields the counts read (the order flow itself is tested in the orders module). */
const rawOrders = (rows: { status: string; paymentStatus?: string }[]) =>
  OrderModel.collection.insertMany(
    rows.map((r, i) => ({
      _id: new Types.ObjectId(),
      number: `W-T${i}`,
      publicCode: `T${i}`,
      clientRequestId: `req-${i}`,
      reservationId: new Types.ObjectId(),
      paymentStatus: 'UNPAID',
      ...r,
    })),
  );
const rawCustom = (rows: { status: string; paymentStatus: string }[]) =>
  CustomOrderModel.collection.insertMany(
    rows.map((r, i) => ({
      _id: new Types.ObjectId(),
      number: `C-T${i}`,
      publicCode: `C${i}`,
      ...r,
    })),
  );

async function tokenFor(role: 'OWNER' | 'MANAGER' | 'ORDER_STAFF' | 'PRINT_OPERATOR') {
  const staff = await insertStaff(role);
  return (await loginAs(app, staff.email)).accessToken;
}

describe('dashboard summary', () => {
  it('counts orders by the step they wait at, and refunds due', async () => {
    await rawOrders([
      { status: 'PENDING' },
      { status: 'CONFIRMED' },
      { status: 'CONFIRMED', paymentStatus: 'PAID' },
      { status: 'PACKED' },
      { status: 'READY_FOR_PICKUP' },
      { status: 'SHIPPED' },
      { status: 'DELIVERY_FAILED' },
      { status: 'DELIVERED', paymentStatus: 'PAID' },
      { status: 'CANCELLED', paymentStatus: 'REFUND_DUE' },
    ]);
    expect(await orderCounts()).toEqual({
      pending: 1,
      toPack: 2,
      packed: 1,
      readyForPickup: 1,
      shipped: 1,
      deliveryFailed: 1,
    });
    expect(await refundDueCount()).toBe(1);
  });

  it('counts custom orders: to quote, waiting for the buyer or the deposit, to print, printing', async () => {
    await rawCustom([
      { status: 'SUBMITTED', paymentStatus: 'UNPAID' },
      { status: 'CHANGES_REQUESTED', paymentStatus: 'UNPAID' },
      { status: 'QUOTED', paymentStatus: 'UNPAID' },
      { status: 'APPROVED', paymentStatus: 'UNPAID' },
      { status: 'APPROVED', paymentStatus: 'PAID_TO_ORDER' },
      { status: 'IN_PRINTING', paymentStatus: 'PAID_TO_ORDER' },
      { status: 'PRINTED', paymentStatus: 'PAID_TO_ORDER' },
    ]);
    expect(await customOrderCounts()).toEqual({
      toQuote: 2,
      waitingForBuyer: 1,
      waitingForDeposit: 1,
      toPrint: 1,
      printing: 1,
    });
  });

  it("today's totals are the sales report's for the shop day", async () => {
    const now = new Date();
    const day = shopDay(now);
    const next = shopDay(new Date(now.getTime() + 86_400_000));
    expect(await todaySales(now)).toEqual(
      (await salesReport({ from: day, to: next }, 'DAY')).totals,
    );
  });

  it('each part is only for the roles allowed to see it', async () => {
    const ALL =
      '{ dashboardSummary { orders { toPack } refundDue lowStock customOrders { toQuote } today { sales } liveNow { id } } }';
    const manager = await gql(app, ALL, {}, { token: await tokenFor('MANAGER') });
    expect(manager.body.errors).toBeUndefined();
    expect(manager.body.data).toMatchObject({ dashboardSummary: { refundDue: 0, liveNow: null } });

    const orderStaff = await tokenFor('ORDER_STAFF');
    expect(
      (
        await gql(
          app,
          '{ dashboardSummary { orders { toPack } lowStock customOrders { toQuote } } }',
          {},
          { token: orderStaff },
        )
      ).body.errors,
    ).toBeUndefined();
    for (const part of ['refundDue', 'today { sales }', 'liveNow { id }']) {
      const res = await gql(app, `{ dashboardSummary { ${part} } }`, {}, { token: orderStaff });
      expect(errorCode(res), part).toBe('FORBIDDEN');
    }

    const printer = await tokenFor('PRINT_OPERATOR');
    expect(
      (
        await gql(
          app,
          '{ dashboardSummary { lowStock customOrders { toPrint } } }',
          {},
          { token: printer },
        )
      ).body.errors,
    ).toBeUndefined();
    const res = await gql(
      app,
      '{ dashboardSummary { orders { toPack } } }',
      {},
      { token: printer },
    );
    expect(errorCode(res)).toBe('FORBIDDEN');

    expect(errorCode(await gql(app, '{ dashboardSummary { lowStock } }'))).toBe('UNAUTHENTICATED');
  });
});
