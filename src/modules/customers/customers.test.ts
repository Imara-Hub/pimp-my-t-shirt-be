import type { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../http/app.js';
import { logger } from '../../lib/logger.js';
import { withTransaction } from '../../lib/transactions.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import { MAX_CODE_ATTEMPTS } from '../../shared/customers.js';
import { StaffModel } from '../staff/model.js';
import * as confirmation from './confirmation.js';
import { CustomerModel, PhoneConfirmationModel } from './model.js';
import * as customers from './service.js';
import { insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';

const app = createApp();
const PHONE = '+255712345678';
let sms: ConsoleSms;

beforeAll(connectTestDb);
afterAll(async () => {
  setSms(undefined);
  await disconnectTestDb();
});
beforeEach(async () => {
  await PhoneConfirmationModel.deleteMany({});
  await CustomerModel.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
  sms = new ConsoleSms(false);
  setSms(sms);
});
afterEach(() => vi.restoreAllMocks());

// --- helpers ----------------------------------------------------------------------------------

/** Starts a confirmation as checkout will and returns it with the code from the SMS. */
async function start(phone = '0712 345 678', language: 'sw' | 'en' = 'sw') {
  const started = await withTransaction((session) =>
    confirmation.createPhoneConfirmation(
      { phone, purpose: 'ORDER', reference: `order-${Math.random()}`, language },
      session,
    ),
  );
  await confirmation.sendPhoneCode(started.confirmation, started.code);
  return { id: started.confirmation._id, code: lastCode(started.confirmation.phone) };
}

function lastCode(phone = PHONE): string {
  const [latest] = sms.inbox(phone);
  return /\b(\d{6})\b/.exec(latest!.text)![1]!;
}

const otherCode = (code: string) => ((Number(code) + 1) % 1_000_000).toString().padStart(6, '0');

/** Moves a confirmation's clock: e.g. expiry in the past, or the last send long ago. */
const setFields = (id: Types.ObjectId, fields: Record<string, unknown>) =>
  PhoneConfirmationModel.updateOne({ _id: id }, { $set: fields });

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

// --- done when --------------------------------------------------------------------------------

describe('done when: expired, reused and guessed codes all fail', () => {
  it('an expired code fails, even the right one', async () => {
    const { id, code } = await start();
    await setFields(id, { expiresAt: ago(1) });
    await expect(confirmation.checkPhoneCode(id, code)).rejects.toMatchObject({
      code: 'CODE_EXPIRED',
    });
    expect((await confirmation.getPhoneConfirmation(id)).status).toBe('PENDING');
  });

  it('a used code fails the second time', async () => {
    const { id, code } = await start();
    const done = await confirmation.checkPhoneCode(id, code);
    expect(done.status).toBe('CONFIRMED');
    expect(done.confirmedAt).toBeInstanceOf(Date);
    await expect(confirmation.checkPhoneCode(id, code)).rejects.toMatchObject({
      code: 'CODE_ALREADY_USED',
    });
  });

  it('the right code sent many times at once confirms exactly once', async () => {
    const { id, code } = await start();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => confirmation.checkPhoneCode(id, code)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'CODE_ALREADY_USED' });
    }
  });

  it('fix: a check arriving while the right code is still being confirmed answers CODE_ALREADY_USED', async () => {
    const { id, code } = await start();
    // Every attempt taken, still PENDING: the moment before the winner saves CONFIRMED.
    await PhoneConfirmationModel.updateOne({ _id: id }, { $set: { attempts: MAX_CODE_ATTEMPTS } });
    setTimeout(() => {
      void PhoneConfirmationModel.updateOne(
        { _id: id },
        { $set: { status: 'CONFIRMED', confirmedAt: new Date() } },
      ).exec();
    }, 40);
    await expect(confirmation.checkPhoneCode(id, code)).rejects.toMatchObject({
      code: 'CODE_ALREADY_USED',
    });
  });

  it('fix: when nothing settles, every attempt used up still answers CODE_ATTEMPTS_EXCEEDED', async () => {
    const { id, code } = await start();
    await PhoneConfirmationModel.updateOne({ _id: id }, { $set: { attempts: MAX_CODE_ATTEMPTS } });
    await expect(confirmation.checkPhoneCode(id, code)).rejects.toMatchObject({
      code: 'CODE_ATTEMPTS_EXCEEDED',
    });
  });

  it('guessed codes fail, and the last allowed wrong guess locks it', async () => {
    const { id, code } = await start();
    const wrong = otherCode(code);
    for (let left = MAX_CODE_ATTEMPTS - 1; left > 0; left--) {
      await expect(confirmation.checkPhoneCode(id, wrong)).rejects.toMatchObject({
        code: 'CODE_INVALID',
        extensions: { details: { attemptsLeft: left } },
      });
    }
    await expect(confirmation.checkPhoneCode(id, wrong)).rejects.toMatchObject({
      code: 'CODE_ATTEMPTS_EXCEEDED',
    });
    // Locked: not even the right code works now.
    await expect(confirmation.checkPhoneCode(id, code)).rejects.toMatchObject({
      code: 'CODE_ATTEMPTS_EXCEEDED',
    });
    expect(await confirmation.getPhoneConfirmation(id)).toMatchObject({
      status: 'LOCKED',
      attempts: MAX_CODE_ATTEMPTS,
    });
  });

  it('parallel guesses cannot get more tries than allowed', async () => {
    const { id, code } = await start();
    const guesses = Array.from({ length: 30 }, (_, i) =>
      ((Number(code) + 1 + i) % 1_000_000).toString().padStart(6, '0'),
    );
    await Promise.allSettled(guesses.map((g) => confirmation.checkPhoneCode(id, g)));
    const after = await confirmation.getPhoneConfirmation(id);
    expect(after.attempts).toBe(MAX_CODE_ATTEMPTS);
    expect(after.status).toBe('LOCKED');
  });

  it('a malformed code is refused without using up a try', async () => {
    const { id } = await start();
    for (const bad of ['12345', '1234567', 'abcdef', '']) {
      await expect(confirmation.checkPhoneCode(id, bad)).rejects.toMatchObject({
        code: 'BAD_USER_INPUT',
      });
    }
    expect((await confirmation.getPhoneConfirmation(id)).attempts).toBe(0);
  });
});

// --- codes and SMS ----------------------------------------------------------------------------

describe('codes and SMS', () => {
  it('sends a 6-digit code in Swahili by default, and in English when asked', async () => {
    await start();
    expect(sms.inbox(PHONE)[0]!.text).toMatch(
      /namba yako ya uthibitisho ni \d{6}\. Inaisha baada ya dakika 5/,
    );
    await start('0621234567', 'en');
    expect(sms.inbox('+255621234567')[0]!.text).toMatch(
      /your confirmation code is \d{6}\. It expires in 5 minutes/,
    );
  });

  it('stores only a hash of the code, never the code itself', async () => {
    const { id, code } = await start();
    const raw = await PhoneConfirmationModel.collection.findOne({ _id: id });
    expect(JSON.stringify(raw)).not.toContain(code);
    expect(raw!.codeHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('expires 5 minutes after sending', async () => {
    const before = Date.now();
    const { id } = await start();
    const ms = (await confirmation.getPhoneConfirmation(id)).expiresAt.getTime() - before;
    expect(ms).toBeGreaterThan(4.9 * 60_000);
    expect(ms).toBeLessThan(5.1 * 60_000);
  });

  it('refuses phone numbers that are not Tanzanian mobiles', async () => {
    for (const phone of ['+254712345678', '022 212 3456', '12345']) {
      await expect(start(phone)).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    }
  });

  it('one confirmation per order', async () => {
    const make = () =>
      withTransaction((session) =>
        confirmation.createPhoneConfirmation(
          { phone: PHONE, purpose: 'ORDER', reference: 'order-1' },
          session,
        ),
      );
    await make();
    await expect(make()).rejects.toThrow(/duplicate key/);
  });

  it('a failed SMS gives SMS_SEND_FAILED and logs neither the code nor the full number', async () => {
    const warn = vi.spyOn(logger, 'warn');
    setSms({ send: () => Promise.reject(new Error('gateway down')) });
    const started = await withTransaction((session) =>
      confirmation.createPhoneConfirmation(
        { phone: PHONE, purpose: 'ORDER', reference: 'order-x' },
        session,
      ),
    );
    await expect(
      confirmation.sendPhoneCode(started.confirmation, started.code),
    ).rejects.toMatchObject({
      code: 'SMS_SEND_FAILED',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls[0]![0]);
    expect(logged).not.toContain(started.code);
    expect(logged).not.toContain('712345678');
    expect(logged).toContain('+255 7** *** 678');
  });

  it('requireConfirmed only passes once the code was right', async () => {
    const { id, code } = await start();
    await expect(
      withTransaction((s) => confirmation.requireConfirmed(id, s)),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await confirmation.checkPhoneCode(id, code);
    expect((await withTransaction((s) => confirmation.requireConfirmed(id, s))).status).toBe(
      'CONFIRMED',
    );
  });
});

// --- resends ----------------------------------------------------------------------------------

describe('resending a code', () => {
  it('waits 60 seconds between codes', async () => {
    const { id } = await start();
    await expect(confirmation.resendPhoneCode(id)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      extensions: { details: { retryAfterSeconds: expect.any(Number) as unknown } },
    });
  });

  it('a new code replaces the old one', async () => {
    const { id, code: first } = await start();
    await setFields(id, { lastSentAt: ago(61) });
    await confirmation.resendPhoneCode(id);
    const second = lastCode();
    if (second !== first) {
      await expect(confirmation.checkPhoneCode(id, first)).rejects.toMatchObject({
        code: 'CODE_INVALID',
      });
    }
    expect((await confirmation.checkPhoneCode(id, second)).status).toBe('CONFIRMED');
  });

  it('a new code unlocks a locked confirmation and gives fresh tries', async () => {
    const { id, code } = await start();
    for (let i = 0; i < MAX_CODE_ATTEMPTS; i++) {
      await confirmation.checkPhoneCode(id, otherCode(code)).catch(() => undefined);
    }
    expect((await confirmation.getPhoneConfirmation(id)).status).toBe('LOCKED');
    await setFields(id, { lastSentAt: ago(61) });
    expect(await confirmation.resendPhoneCode(id)).toMatchObject({
      status: 'PENDING',
      attempts: 0,
    });
    expect((await confirmation.checkPhoneCode(id, lastCode())).status).toBe('CONFIRMED');
  });

  it('a new code also works after the old one expired', async () => {
    const { id } = await start();
    await setFields(id, { lastSentAt: ago(400), expiresAt: ago(100) });
    await confirmation.resendPhoneCode(id);
    expect((await confirmation.checkPhoneCode(id, lastCode())).status).toBe('CONFIRMED');
  });

  it('allows 3 new codes at most', async () => {
    const { id } = await start();
    for (let i = 0; i < 3; i++) {
      await setFields(id, { lastSentAt: ago(61) });
      await confirmation.resendPhoneCode(id);
    }
    await setFields(id, { lastSentAt: ago(61) });
    await expect(confirmation.resendPhoneCode(id)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect((await confirmation.getPhoneConfirmation(id)).sends).toBe(4);
  });

  it('parallel resends send one code', async () => {
    const { id } = await start();
    await setFields(id, { lastSentAt: ago(61) });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => confirmation.resendPhoneCode(id)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(sms.inbox(PHONE)).toHaveLength(2);
  });

  it('a failed resend SMS uses up neither a resend nor the wait', async () => {
    const { id } = await start();
    await setFields(id, { lastSentAt: ago(61) });
    setSms({ send: () => Promise.reject(new Error('gateway down')) });
    await expect(confirmation.resendPhoneCode(id)).rejects.toMatchObject({
      code: 'SMS_SEND_FAILED',
    });
    expect((await confirmation.getPhoneConfirmation(id)).sends).toBe(1);
    // The buyer can ask again straight away, and that code arrives and works.
    setSms(sms);
    await confirmation.resendPhoneCode(id);
    expect((await confirmation.getPhoneConfirmation(id)).sends).toBe(2);
    expect((await confirmation.checkPhoneCode(id, lastCode())).status).toBe('CONFIRMED');
  });

  it('a confirmed phone gets no new code', async () => {
    const { id, code } = await start();
    await confirmation.checkPhoneCode(id, code);
    await setFields(id, { lastSentAt: ago(61) });
    await expect(confirmation.resendPhoneCode(id)).rejects.toMatchObject({
      code: 'CODE_ALREADY_USED',
    });
  });

  it('one phone gets at most 5 codes an hour, and a refused resend keeps the current code', async () => {
    for (let i = 0; i < 4; i++) await start();
    const { id, code } = await start(); // the 5th code this hour
    await expect(start()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    await setFields(id, { lastSentAt: ago(61) });
    await expect(confirmation.resendPhoneCode(id)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    // The code the buyer already has still works.
    expect((await confirmation.checkPhoneCode(id, code)).status).toBe('CONFIRMED');
    // Another phone is not affected.
    await expect(start('0754 000 111')).resolves.toBeDefined();
  });
});

// --- customers --------------------------------------------------------------------------------

describe('customer records', () => {
  const record = (input: Parameters<typeof customers.recordCustomerFromOrder>[0]) =>
    withTransaction((session) => customers.recordCustomerFromOrder(input, session));

  it('are created from an order and updated by the next one', async () => {
    const first = new Date('2026-12-01T10:00:00Z');
    const later = new Date('2026-12-20T10:00:00Z');
    const a = await record({ phone: '0712 345 678', name: 'Asha', at: first });
    expect(a).toMatchObject({ phone: PHONE, name: 'Asha', email: null, orderCount: 1 });
    const b = await record({
      phone: '+255712345678',
      name: 'Asha Juma',
      email: 'Asha@Example.com',
      at: later,
    });
    expect(b).toMatchObject({
      phone: PHONE,
      name: 'Asha Juma',
      email: 'asha@example.com',
      orderCount: 2,
      firstOrderAt: first,
      lastOrderAt: later,
    });
    // An order without an email keeps the one we have.
    expect((await record({ phone: PHONE, name: 'Asha Juma' })).email).toBe('asha@example.com');
    expect(await CustomerModel.countDocuments()).toBe(1);
  });

  it('parallel orders from one phone make one customer', async () => {
    await Promise.all(Array.from({ length: 10 }, () => record({ phone: PHONE, name: 'Baraka' })));
    const all = await CustomerModel.find().lean();
    expect(all).toHaveLength(1);
    expect(all[0]!.orderCount).toBe(10);
  });

  it('refuses bad input', async () => {
    await expect(record({ phone: '+254712345678', name: 'x' })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    await expect(record({ phone: PHONE, name: '  ' })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    await expect(record({ phone: PHONE, name: 'x', email: 'nope' })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
  });

  it('staff search by phone (any form) or part of a name, newest buyer first', async () => {
    const day = (d: number) => new Date(Date.UTC(2026, 11, d));
    await record({ phone: '0712000001', name: 'Asha Juma', at: day(1) });
    await record({ phone: '0712000002', name: 'Neema Ashanti', at: day(2) });
    await record({ phone: '0712000003', name: 'Baraka', at: day(3) });
    await record({ phone: '0712000004', name: 'a.b', at: day(4) });
    const names = async (args: Record<string, unknown>) =>
      (await customers.listCustomers({ first: 10, ...args })).edges.map((e) => e.node.name);

    expect(await names({})).toEqual(['a.b', 'Baraka', 'Neema Ashanti', 'Asha Juma']);
    expect(await names({ search: 'ASHA' })).toEqual(['Neema Ashanti', 'Asha Juma']);
    expect(await names({ search: '0712 000 003' })).toEqual(['Baraka']);
    expect(await names({ search: '+255712000003' })).toEqual(['Baraka']);
    // Search text is matched literally, not as a pattern.
    expect(await names({ search: 'a.b' })).toEqual(['a.b']);
    expect(await names({ search: '.*' })).toEqual([]);

    const page = await customers.listCustomers({ first: 2 });
    const next = await customers.listCustomers({ first: 2, after: page.pageInfo.endCursor });
    expect(next.edges.map((e) => e.node.name)).toEqual(['Neema Ashanti', 'Asha Juma']);
    expect(next.pageInfo.hasNextPage).toBe(false);
  });

  it('are visible to ORDER_STAFF over GraphQL, not to PRINT_OPERATOR or the public', async () => {
    const c = await record({ phone: PHONE, name: 'Asha' });
    const query = `query C($id: ID!) { customer(id: $id) { name phone orderCount } }`;
    const vars = { id: c._id.toHexString() };
    const orders = await insertStaff('ORDER_STAFF');
    const printer = await insertStaff('PRINT_OPERATOR');

    const ok = await gql<{ customer: unknown }>(app, query, vars, {
      token: (await loginAs(app, orders.email)).accessToken,
    });
    expect(ok.body.data!.customer).toEqual({ name: 'Asha', phone: PHONE, orderCount: 1 });
    expect(
      errorCode(
        await gql(app, query, vars, { token: (await loginAs(app, printer.email)).accessToken }),
      ),
    ).toBe('FORBIDDEN');
    expect(errorCode(await gql(app, query, vars))).toBe('UNAUTHENTICATED');
  });
});

// --- development-only API ---------------------------------------------------------------------

describe('development-only operations', () => {
  it('confirming a phone never logs anyone in', async () => {
    const started = await gql<{ devStartPhoneConfirmation: { id: string } }>(
      app,
      'mutation { devStartPhoneConfirmation(phone: "0712 345 678") { id phone status } }',
    );
    const id = started.body.data!.devStartPhoneConfirmation.id;
    const inbox = await gql<{ devSmsInbox: { text: string }[] }>(
      app,
      '{ devSmsInbox(phone: "0712345678") { text } }',
    );
    const code = /\d{6}/.exec(inbox.body.data!.devSmsInbox[0]!.text)![0];
    const res = await gql<{ devCheckPhoneCode: { status: string } }>(
      app,
      'mutation C($id: ID!, $code: String!) { devCheckPhoneCode(id: $id, code: $code) { status } }',
      { id, code },
    );
    expect(res.body.data!.devCheckPhoneCode.status).toBe('CONFIRMED');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/token/i);
  });
});
