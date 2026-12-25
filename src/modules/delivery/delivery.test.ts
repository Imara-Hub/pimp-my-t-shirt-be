import { isInputObjectType } from 'graphql';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildSchema } from '../../graphql/schema.js';
import { createApp } from '../../http/app.js';
import { AuditEntryModel } from '../audit/model.js';
import { ShopSettingsModel } from '../settings/model.js';
import { updateSettings } from '../settings/service.js';
import { StaffModel } from '../staff/model.js';
import { DeliveryZoneModel } from './model.js';
import * as delivery from './service.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { connectTestDb, disconnectTestDb } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';

const app = createApp();
let actor: ReturnType<typeof actorOf>;
let owner: ReturnType<typeof actorOf>;

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await DeliveryZoneModel.deleteMany({});
  await ShopSettingsModel.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  actor = actorOf(await insertStaff('MANAGER'));
  owner = actorOf(await insertStaff('OWNER'));
});

const text = (en: string) => ({ sw: `${en} (sw)`, en });

const zone = (fee = 5_000, extra: Record<string, unknown> = {}) =>
  delivery.createZone(actor, {
    name: text(`Zone ${Math.random()}`),
    fee,
    estimatedDays: { min: 1, max: 2 },
    ...extra,
  });

const quote = (input: delivery.QuoteDeliveryInput) => delivery.quoteDelivery(input);

// --- done when --------------------------------------------------------------------------------

describe('done when: the fee always comes from the server', () => {
  it('the quote uses the stored fee, and a fee sent by a client is refused', async () => {
    const z = await zone(7_000);
    expect((await quote({ method: 'DELIVERY', zoneId: z._id, subtotal: 20_000 })).fee).toBe(7_000);
    await expect(
      quote({ method: 'DELIVERY', zoneId: z._id, subtotal: 20_000, fee: 0 } as never),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
  });

  it('a fee change applies to the next quote', async () => {
    const z = await zone(7_000);
    await delivery.updateZone(actor, z._id, { fee: 9_500 });
    expect(
      (await quote({ method: 'DELIVERY', zoneId: z._id.toHexString(), subtotal: 1 })).fee,
    ).toBe(9_500);
  });

  it('no GraphQL input anywhere has a fee or delivery amount the server would trust', () => {
    // Only staff set fees: zone management, the design fee of a custom quote (its delivery fee
    // still comes from the zone) and a printed design's print fee. No other input has one.
    const schema = buildSchema();
    const staffZoneInputs = new Set([
      'CreateDeliveryZoneInput',
      'UpdateDeliveryZoneInput',
      'QuoteCustomOrderInput',
      'CreatePrintedProductInput',
      'UpdateProductInput',
    ]);
    const offenders: string[] = [];
    for (const type of Object.values(schema.getTypeMap())) {
      if (!isInputObjectType(type) || staffZoneInputs.has(type.name)) continue;
      for (const field of Object.values(type.getFields())) {
        if (/fee|deliveryPrice|shipping/i.test(field.name))
          offenders.push(`${type.name}.${field.name}`);
      }
    }
    expect(offenders).toEqual([]);
    const devQuote = schema.getQueryType()!.getFields().devQuoteDelivery!;
    expect(devQuote.args.map((a) => a.name).sort()).toEqual(['method', 'subtotal', 'zoneId']);
  });
});

// --- quotes -----------------------------------------------------------------------------------

describe('quoteDelivery', () => {
  it('pickup is free and needs no zone', async () => {
    expect(await quote({ method: 'PICKUP', subtotal: 50_000 })).toMatchObject({
      method: 'PICKUP',
      zone: null,
      fee: 0,
      standardFee: 0,
      freeDeliveryApplied: false,
      estimatedDays: null,
      payOnDeliveryAllowed: true,
      payOnDeliveryBlock: null,
    });
  });

  it('a shop whose settings were saved before delivery existed gets the defaults', async () => {
    const z = await zone(4_000);
    await ShopSettingsModel.collection.updateOne(
      { _id: 'shop' as never },
      { $setOnInsert: { name: { sw: 'Duka', en: 'Shop' } } },
      { upsert: true },
    );
    await ShopSettingsModel.collection.updateOne(
      { _id: 'shop' as never },
      {
        $unset: { pickupEnabled: '', freeDeliveryMinAmount: '' },
      },
    );
    // Pickup stays on and delivery is never free, as before this feature.
    expect((await quote({ method: 'PICKUP', subtotal: 1 })).fee).toBe(0);
    expect((await quote({ method: 'DELIVERY', zoneId: z._id, subtotal: 10_000_000 })).fee).toBe(
      4_000,
    );
    // The first change after that keeps working.
    await updateSettings(owner, { freeDeliveryMinAmount: 50_000 });
    expect((await quote({ method: 'DELIVERY', zoneId: z._id, subtotal: 50_000 })).fee).toBe(0);
  });

  it('pickup can be switched off', async () => {
    await updateSettings(owner, { pickupEnabled: false });
    await expect(quote({ method: 'PICKUP', subtotal: 1 })).rejects.toMatchObject({
      code: 'PICKUP_UNAVAILABLE',
    });
  });

  it('free delivery from the threshold up, never below', async () => {
    const z = await zone(6_000);
    await updateSettings(owner, { freeDeliveryMinAmount: 100_000 });
    const at = async (subtotal: number) => quote({ method: 'DELIVERY', zoneId: z._id, subtotal });
    expect(await at(99_999)).toMatchObject({
      fee: 6_000,
      standardFee: 6_000,
      freeDeliveryApplied: false,
    });
    expect(await at(100_000)).toMatchObject({
      fee: 0,
      standardFee: 6_000,
      freeDeliveryApplied: true,
    });
    expect(await at(250_000)).toMatchObject({ fee: 0, freeDeliveryApplied: true });
    // Switched off again: never free.
    await updateSettings(owner, { freeDeliveryMinAmount: null });
    expect((await at(250_000)).fee).toBe(6_000);
  });

  it('a zone with no fee is not reported as free delivery', async () => {
    const z = await zone(0);
    await updateSettings(owner, { freeDeliveryMinAmount: 10 });
    expect(await quote({ method: 'DELIVERY', zoneId: z._id, subtotal: 50 })).toMatchObject({
      fee: 0,
      freeDeliveryApplied: false,
    });
  });

  it('returns the zone and its estimate', async () => {
    const z = await zone(5_000, { estimatedDays: { min: 2, max: 4 } });
    const q = await quote({ method: 'DELIVERY', zoneId: z._id, subtotal: 1 });
    expect(q.estimatedDays).toEqual({ min: 2, max: 4 });
    expect(q.zone!._id.equals(z._id)).toBe(true);
  });

  it('refuses inactive and unknown zones', async () => {
    const z = await zone();
    await delivery.updateZone(actor, z._id, { active: false });
    await expect(quote({ method: 'DELIVERY', zoneId: z._id, subtotal: 1 })).rejects.toMatchObject({
      code: 'DELIVERY_ZONE_UNAVAILABLE',
    });
    await expect(
      quote({ method: 'DELIVERY', zoneId: new Types.ObjectId(), subtotal: 1 }),
    ).rejects.toMatchObject({ code: 'DELIVERY_ZONE_UNAVAILABLE' });
  });

  it('refuses bad input', async () => {
    const z = await zone();
    for (const input of [
      { method: 'DELIVERY', subtotal: 1 },
      { method: 'PICKUP', zoneId: z._id, subtotal: 1 },
      { method: 'DELIVERY', zoneId: 'nope', subtotal: 1 },
      { method: 'DELIVERY', zoneId: z._id, subtotal: -1 },
      { method: 'DELIVERY', zoneId: z._id, subtotal: 1.5 },
      { method: 'POST', subtotal: 1 },
    ]) {
      await expect(quote(input as never), JSON.stringify(input)).rejects.toMatchObject({
        code: 'BAD_USER_INPUT',
      });
    }
  });

  it('pay on delivery follows the shop switch, the zone switch and the maximum', async () => {
    const on = await zone(5_000);
    const off = await zone(5_000, { payOnDelivery: false });
    const block = async (zoneId: Types.ObjectId | null, subtotal: number) =>
      (
        await quote(
          zoneId ? { method: 'DELIVERY', zoneId, subtotal } : { method: 'PICKUP', subtotal },
        )
      ).payOnDeliveryBlock;

    expect(await block(on._id, 10_000)).toBeNull();
    expect(await block(off._id, 10_000)).toBe('ZONE_DISABLED');
    expect(await block(null, 10_000)).toBeNull();

    // The maximum counts the delivery fee too: 95 000 + 5 000 = 100 000 is allowed, 1 more is not.
    await updateSettings(owner, { payOnDeliveryMaxAmount: 100_000 });
    expect(await block(on._id, 95_000)).toBeNull();
    expect(await block(on._id, 95_001)).toBe('OVER_MAXIMUM');
    expect(await block(null, 100_001)).toBe('OVER_MAXIMUM');

    await updateSettings(owner, { payOnDeliveryEnabled: false });
    expect(await block(on._id, 1)).toBe('SHOP_DISABLED');
    expect(await block(null, 1)).toBe('SHOP_DISABLED');
  });
});

// --- zones ------------------------------------------------------------------------------------

describe('delivery zones', () => {
  it('are created and changed with audit entries', async () => {
    const z = await zone(5_000, { description: text('Kinondoni, Ilala') });
    expect(z).toMatchObject({ fee: 5_000, active: true, payOnDelivery: true, sortOrder: 0 });
    await delivery.updateZone(actor, z._id, { fee: 6_000, payOnDelivery: false });
    const entries = await AuditEntryModel.find({ entityId: z._id.toHexString() })
      .sort({ _id: 1 })
      .lean();
    expect(entries.map((e) => e.action)).toEqual(['delivery_zone.create', 'delivery_zone.update']);
    expect(entries[1]).toMatchObject({
      before: { fee: 5_000, payOnDelivery: true },
      after: { fee: 6_000, payOnDelivery: false },
    });
  });

  it('null clears the description; leaving a field out keeps it', async () => {
    const z = await zone(5_000, { description: text('Kinondoni') });
    const after = await delivery.updateZone(actor, z._id, { description: null });
    expect(after).toMatchObject({ description: null, fee: 5_000, payOnDelivery: true });
  });

  it('an empty update changes nothing and writes no audit entry', async () => {
    const z = await zone();
    await delivery.updateZone(actor, z._id, {});
    expect(await AuditEntryModel.countDocuments({ action: 'delivery_zone.update' })).toBe(0);
  });

  it('refuses bad zones', async () => {
    const base = { name: text('Z'), fee: 1_000, estimatedDays: { min: 1, max: 2 } };
    for (const [input, field] of [
      [{ ...base, fee: -1 }, 'fee'],
      [{ ...base, fee: 10.5 }, 'fee'],
      [{ ...base, fee: 1_000_001 }, 'fee'],
      [{ ...base, estimatedDays: { min: 3, max: 1 } }, 'estimatedDays.max'],
      [{ ...base, estimatedDays: { min: -1, max: 1 } }, 'estimatedDays.min'],
      [{ ...base, name: { sw: '', en: 'Z' } }, 'name.sw'],
    ] as const) {
      await expect(delivery.createZone(actor, input), field).rejects.toMatchObject({
        code: 'BAD_USER_INPUT',
        extensions: { details: { fields: { [field]: expect.any(String) as unknown } } },
      });
    }
    await expect(
      delivery.updateZone(actor, new Types.ObjectId(), { fee: 1 }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('the storefront sees active zones in order, pickup and the free-delivery amount', async () => {
    await zone(3_000, { name: text('Second'), sortOrder: 2 });
    await zone(2_000, { name: text('First'), sortOrder: 1, payOnDelivery: false });
    await zone(1_000, { name: text('Hidden'), active: false });
    await updateSettings(owner, {
      freeDeliveryMinAmount: 150_000,
      pickupAddress: { sw: 'Kariakoo, Dar es Salaam', en: 'Kariakoo, Dar es Salaam' },
    });
    const res = await gql<{ deliveryOptions: Record<string, unknown> }>(
      app,
      `{ deliveryOptions {
        zones { name { en } fee estimatedDays { min max } payOnDeliveryAvailable }
        pickup { enabled address { en } payAtPickupAvailable }
        freeDeliveryMinAmount } }`,
    );
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data!.deliveryOptions).toEqual({
      zones: [
        {
          name: { en: 'First' },
          fee: 2_000,
          estimatedDays: { min: 1, max: 2 },
          payOnDeliveryAvailable: false,
        },
        {
          name: { en: 'Second' },
          fee: 3_000,
          estimatedDays: { min: 1, max: 2 },
          payOnDeliveryAvailable: true,
        },
      ],
      pickup: {
        enabled: true,
        address: { en: 'Kariakoo, Dar es Salaam' },
        payAtPickupAvailable: true,
      },
      freeDeliveryMinAmount: 150_000,
    });

    await updateSettings(owner, { pickupEnabled: false, payOnDeliveryEnabled: false });
    const after = await gql<{ deliveryOptions: { zones: unknown[]; pickup: unknown } }>(
      app,
      '{ deliveryOptions { zones { payOnDeliveryAvailable } pickup { enabled address { en } payAtPickupAvailable } } }',
    );
    expect(after.body.data!.deliveryOptions).toEqual({
      zones: [{ payOnDeliveryAvailable: false }, { payOnDeliveryAvailable: false }],
      pickup: { enabled: false, address: null, payAtPickupAvailable: false },
    });
  });

  it('staff see inactive zones; ORDER_STAFF cannot change them', async () => {
    await zone(1_000, { active: false });
    const orders = await insertStaff('ORDER_STAFF');
    const token = (await loginAs(app, orders.email)).accessToken;
    const list = await gql<{ deliveryZones: { active: boolean }[] }>(
      app,
      '{ deliveryZones { active } }',
      {},
      { token },
    );
    expect(list.body.data!.deliveryZones).toEqual([{ active: false }]);
    const create = await gql(
      app,
      'mutation { createDeliveryZone(input: { name: { sw: "a", en: "a" }, fee: 1, estimatedDays: { min: 1, max: 1 } }) { id } }',
      {},
      { token },
    );
    expect(errorCode(create)).toBe('FORBIDDEN');
  });
});
