import { isObjectType } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../http/app.js';
import { buildSchema } from '../../graphql/schema.js';
import { AuditEntryModel, type AuditEntryRecord } from '../audit/model.js';
import { StaffModel } from '../staff/model.js';
import { DEFAULT_SETTINGS, ShopSettingsModel } from './model.js';
import { getSettings, updateSettings } from './service.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, fieldsOf, gql } from '../../../test/helpers/graphql.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';

const app = createApp();

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await ShopSettingsModel.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
});

const settingsEntries = () =>
  AuditEntryModel.find({ action: 'settings.update' }).sort({ _id: 1 }).lean<AuditEntryRecord[]>();

async function badFields(input: Record<string, unknown>): Promise<string[]> {
  const owner = await insertStaff('OWNER');
  const err = await updateSettings(actorOf(owner), input).catch((e: unknown) => e);
  expect(err).toMatchObject({ code: 'BAD_USER_INPUT' });
  return Object.keys(fieldsOf(err));
}

describe('defaults', () => {
  it('the first read creates the settings with the spec defaults', async () => {
    const s = await getSettings();
    expect(s).toMatchObject({
      holdMinutes: 10,
      depositPercent: 50,
      payOnDeliveryEnabled: true,
      payOnDeliveryMaxAmount: null,
      logoUploadId: null,
      logoKey: null,
      pickupAddress: null,
    });
    expect(s.name).toEqual(DEFAULT_SETTINGS.name);
    expect(await ShopSettingsModel.countDocuments()).toBe(1);
  });

  it('20 first reads at once create exactly one document', async () => {
    const all = await Promise.all(Array.from({ length: 20 }, () => getSettings()));
    expect(await ShopSettingsModel.countDocuments()).toBe(1);
    expect(new Set(all.map((s) => s.holdMinutes))).toEqual(new Set([10]));
  });

  it('later reads do not write (updatedAt stays the same)', async () => {
    const first = await getSettings();
    await new Promise((r) => setTimeout(r, 20));
    const second = await getSettings();
    await gql(app, `{ shop { name { sw } } }`);
    const third = await getSettings();
    expect(second.updatedAt.getTime()).toBe(first.updatedAt.getTime());
    expect(third.updatedAt.getTime()).toBe(first.updatedAt.getTime());
  });

  it('reading never writes an audit entry', async () => {
    await getSettings();
    expect(await AuditEntryModel.countDocuments()).toBe(0);
  });
});

describe('updateSettings', () => {
  it('contact phones in local forms are stored in E.164', async () => {
    const owner = await insertStaff('OWNER');
    const after = await updateSettings(actorOf(owner), {
      contacts: { phone: '0712 345 678', whatsapp: '+254 712 345 678' },
    });
    expect(after.contacts).toMatchObject({ phone: '+255712345678', whatsapp: '+254712345678' });
  });

  it('settings saved before a field existed get its default, also after an update', async () => {
    // A shop whose settings were saved before Feature 6 added lowStockThreshold.
    const { lowStockThreshold: _added, ...older } = DEFAULT_SETTINGS;
    await ShopSettingsModel.collection.insertOne({ _id: 'shop' as never, ...older });
    expect((await getSettings()).lowStockThreshold).toBe(3);

    const owner = await insertStaff('OWNER');
    const after = await updateSettings(actorOf(owner), { holdMinutes: 20 });
    expect(after).toMatchObject({ holdMinutes: 20, lowStockThreshold: 3 });
    const [entry] = await settingsEntries();
    expect(entry!.before).toEqual({ holdMinutes: 10 });
    expect(entry!.after).toEqual({ holdMinutes: 20 });
  });

  it('saves the change and audits only the changed fields', async () => {
    const owner = await insertStaff('OWNER');
    const after = await updateSettings(
      { ...actorOf(owner), requestId: 'req-9' },
      {
        holdMinutes: 15,
        payOnDeliveryMaxAmount: 300_000,
        name: { sw: 'Pimp My T-shirt', en: 'Pimp My T-shirt Shop' },
      },
    );
    expect(after).toMatchObject({ holdMinutes: 15, payOnDeliveryMaxAmount: 300_000 });
    const [entry, ...rest] = await settingsEntries();
    expect(rest).toHaveLength(0);
    expect(entry).toMatchObject({
      actorType: 'STAFF',
      actorRole: 'OWNER',
      entityType: 'ShopSettings',
      entityId: 'shop',
      requestId: 'req-9',
      before: { holdMinutes: 10, payOnDeliveryMaxAmount: null, 'name.en': 'Pimp My T-shirt' },
      after: {
        holdMinutes: 15,
        payOnDeliveryMaxAmount: 300_000,
        'name.en': 'Pimp My T-shirt Shop',
      },
    });
    expect(entry!.actorId?.toString()).toBe(owner._id.toString());
  });

  it('changing one contact keeps the others', async () => {
    const owner = await insertStaff('OWNER');
    await updateSettings(actorOf(owner), {
      contacts: { phone: '+255712345678', email: 'shop@example.com' },
    });
    const s = await updateSettings(actorOf(owner), { contacts: { whatsapp: '+255687654321' } });
    expect(s.contacts).toEqual({
      phone: '+255712345678',
      whatsapp: '+255687654321',
      email: 'shop@example.com',
      instagram: null,
      tiktok: null,
    });
  });

  it('null clears an optional field; social handles drop the @', async () => {
    const owner = await insertStaff('OWNER');
    await updateSettings(actorOf(owner), {
      pickupAddress: { sw: 'Kariakoo, Dar es Salaam', en: 'Kariakoo, Dar es Salaam' },
      contacts: { instagram: '@pimpmytshirt' },
    });
    const s = await updateSettings(actorOf(owner), { logoUploadId: null, pickupAddress: null });
    expect(s.logoUploadId).toBeNull();
    expect(s.pickupAddress).toBeNull();
    expect(s.contacts.instagram).toBe('pimpmytshirt');
  });

  it('an empty or unchanged update writes no audit entry', async () => {
    const owner = await insertStaff('OWNER');
    await updateSettings(actorOf(owner), {});
    await updateSettings(actorOf(owner), { holdMinutes: 10, depositPercent: 50 });
    expect(await settingsEntries()).toHaveLength(0);
  });

  it('if the audit write fails, the settings are not changed', async () => {
    const owner = await insertStaff('OWNER');
    await getSettings();
    const spy = vi.spyOn(AuditEntryModel, 'create').mockRejectedValueOnce(new Error('audit down'));
    try {
      await expect(updateSettings(actorOf(owner), { depositPercent: 30 })).rejects.toThrow(
        'audit down',
      );
    } finally {
      spy.mockRestore();
    }
    expect((await getSettings()).depositPercent).toBe(50);
  });

  it.each([
    [{ depositPercent: 150 }, 'depositPercent'],
    [{ depositPercent: 9 }, 'depositPercent'],
    [{ depositPercent: 33.5 }, 'depositPercent'],
    [{ holdMinutes: 4 }, 'holdMinutes'],
    [{ holdMinutes: 61 }, 'holdMinutes'],
    [{ holdMinutes: null }, 'holdMinutes'],
    [{ payOnDeliveryEnabled: null }, 'payOnDeliveryEnabled'],
    [{ payOnDeliveryMaxAmount: -1 }, 'payOnDeliveryMaxAmount'],
    [{ payOnDeliveryMaxAmount: 1500.5 }, 'payOnDeliveryMaxAmount'],
    [{ logoUploadId: 'not-an-id' }, 'logoUploadId'],
    [{ name: { sw: '', en: 'x' } }, 'name.sw'],
    [{ name: null }, 'name'],
    [{ contacts: { phone: '12345' } }, 'contacts.phone'],
    [{ contacts: { whatsapp: '+255 99 123' } }, 'contacts.whatsapp'],
    [{ contacts: { email: 'not-an-email' } }, 'contacts.email'],
    [{ contacts: { tiktok: 'has spaces' } }, 'contacts.tiktok'],
  ])('rejects %j', async (input, field) => {
    expect(await badFields(input)).toContain(field);
    expect(await settingsEntries()).toHaveLength(0);
  });

  it('10 updates at once: all saved, each audit entry starts where the previous one ended', async () => {
    const owner = await insertStaff('OWNER');
    await getSettings();
    const values = Array.from({ length: 10 }, (_, i) => 11 + i);
    await Promise.all(values.map((v) => updateSettings(actorOf(owner), { holdMinutes: v })));
    const entries = await settingsEntries();
    expect(entries).toHaveLength(10);
    let current: unknown = 10;
    for (const e of entries) {
      expect(e.before).toEqual({ holdMinutes: current });
      current = (e.after as { holdMinutes: number }).holdMinutes;
    }
    expect((await getSettings()).holdMinutes).toBe(current);
    expect(new Set(entries.map((e) => (e.after as { holdMinutes: number }).holdMinutes))).toEqual(
      new Set(values),
    );
  });

  it('rejects the removed logoUrl input', async () => {
    const owner = await insertStaff('OWNER');
    await expect(
      updateSettings(actorOf(owner), { logoUrl: 'https://cdn.example.com/logo.png' }),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
  });

  it('rejects unknown fields', async () => {
    const owner = await insertStaff('OWNER');
    await expect(
      updateSettings(actorOf(owner), { holdMinutes: 12, isAdmin: true }),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
  });
});

describe('over GraphQL', () => {
  it('done when: a settings change appears in the audit log', async () => {
    const owner = await insertStaff('OWNER');
    const { accessToken } = await loginAs(app, owner.email);
    const update = await gql(
      app,
      `mutation U($input: UpdateShopSettingsInput!) { updateShopSettings(input: $input) { depositPercent } }`,
      { input: { depositPercent: 40 } },
      { token: accessToken },
    );
    expect(update.body).toEqual({ data: { updateShopSettings: { depositPercent: 40 } } });

    const log = await gql<{
      auditLog: {
        edges: {
          node: { action: string; before: unknown; after: unknown; actor: { email: string } };
        }[];
      };
    }>(
      app,
      `{ auditLog(entityType: "ShopSettings") { edges { node { action before after actor { email } } } } }`,
      {},
      { token: accessToken },
    );
    expect(log.body.data?.auditLog.edges).toEqual([
      {
        node: {
          action: 'settings.update',
          before: { depositPercent: 50 },
          after: { depositPercent: 40 },
          actor: { email: owner.email },
        },
      },
    ]);
  });

  it('the public shop query works without login and exposes no internal settings', async () => {
    const res = await gql(
      app,
      `{ shop { name { sw en } logoUrl contacts { phone } pickupAddress { sw } } }`,
    );
    expect(res.body.errors).toBeUndefined();
    const shopInfo = buildSchema().getType('ShopInfo');
    if (!isObjectType(shopInfo)) throw new Error('ShopInfo missing');
    const fields = Object.keys(shopInfo.getFields());
    expect(fields.sort()).toEqual([
      'contacts',
      'logoThumbnailUrl',
      'logoUrl',
      'name',
      'pickupAddress',
    ]);
    const sneaky = await gql(app, `{ shop { holdMinutes } }`);
    expect(sneaky.body.errors?.[0]?.message).toMatch(/holdMinutes/);
  });

  it('every staff role can read the full settings; only OWNER can change them', async () => {
    const manager = await insertStaff('MANAGER');
    const { accessToken } = await loginAs(app, manager.email);
    const read = await gql(
      app,
      `{ shopSettings { holdMinutes depositPercent } }`,
      {},
      { token: accessToken },
    );
    expect(read.body.data).toEqual({ shopSettings: { holdMinutes: 10, depositPercent: 50 } });
    const write = await gql(
      app,
      `mutation { updateShopSettings(input: { holdMinutes: 20 }) { holdMinutes } }`,
      {},
      { token: accessToken },
    );
    expect(errorCode(write)).toBe('FORBIDDEN');
    expect((await getSettings()).holdMinutes).toBe(10);
  });

  it('a float sent for an Int field is refused by GraphQL', async () => {
    const owner = await insertStaff('OWNER');
    const { accessToken } = await loginAs(app, owner.email);
    const res = await gql(
      app,
      `mutation { updateShopSettings(input: { payOnDeliveryMaxAmount: 1000.5 }) { holdMinutes } }`,
      {},
      { token: accessToken },
    );
    expect(res.body.errors).toBeDefined();
    expect((await getSettings()).payOnDeliveryMaxAmount).toBeNull();
  });
});
