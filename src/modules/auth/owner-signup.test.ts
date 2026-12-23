import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetEnvCache } from '../../config/env.js';
import { createApp } from '../../http/app.js';
import { AuditEntryModel } from '../audit/model.js';
import { StaffModel } from '../staff/model.js';
import { seedOwner } from '../staff/seed.js';
import { setupTokenAccepted } from './service.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { insertStaff, ME, refreshCookieFrom, setCookieHeader } from '../../../test/helpers/auth.js';

const app = createApp();
const SIGN_UP = `mutation S($input: SignUpOwnerInput!) {
  signUpOwner(input: $input) { accessToken staff { email role mustChangePassword } }
}`;
const OPEN = '{ ownerSignUpOpen }';
const input = (extra: Record<string, unknown> = {}) => ({
  input: { name: 'Shop Owner', email: 'Owner@Example.com', password: 'Strong-Pass-123', ...extra },
});
type SignUp = { signUpOwner: { accessToken: string; staff: { email: string; role: string } } };

const TOKEN = 'setup-token-for-tests-0123456789abcdef';
const setEnv = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCache();
};

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await StaffModel.deleteMany({});
  await StaffModel.db.collection('setup').deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await resetRateLimits();
});
afterEach(() => setEnv({ SETUP_TOKEN: undefined, NODE_ENV: 'test' }));

describe('signUpOwner', () => {
  it('creates the OWNER and logs in at once, like login; audited', async () => {
    expect((await gql<{ ownerSignUpOpen: boolean }>(app, OPEN)).body.data?.ownerSignUpOpen).toBe(
      true,
    );
    const res = await gql<SignUp>(app, SIGN_UP, input());
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data?.signUpOwner.staff).toEqual({
      email: 'owner@example.com',
      role: 'OWNER',
      mustChangePassword: false,
    });
    expect(setCookieHeader(res)).toMatch(/HttpOnly/);
    expect(JSON.stringify(res.body)).not.toContain(refreshCookieFrom(res)!);
    const me = await gql<{ me: { role: string } }>(
      app,
      ME,
      {},
      { token: res.body.data!.signUpOwner.accessToken },
    );
    expect(me.body.data?.me.role).toBe('OWNER');
    expect(await AuditEntryModel.countDocuments({ action: 'staff.create' })).toBe(1);
    expect((await gql<{ ownerSignUpOpen: boolean }>(app, OPEN)).body.data?.ownerSignUpOpen).toBe(
      false,
    );
  });

  it('works once: a second sign-up gets OWNER_EXISTS, also after the seed script', async () => {
    await gql(app, SIGN_UP, input());
    const again = await gql(app, SIGN_UP, input({ email: 'other@example.com' }));
    expect(errorCode(again)).toBe('OWNER_EXISTS');
    expect(setCookieHeader(again)).toBeUndefined();

    await StaffModel.deleteMany({});
    await StaffModel.db.collection('setup').deleteMany({});
    await seedOwner({ email: 'seeded@example.com', name: 'S', password: 'Strong-Pass-123' });
    expect(errorCode(await gql(app, SIGN_UP, input()))).toBe('OWNER_EXISTS');
  });

  it('never opens again, even if every OWNER is gone', async () => {
    await gql(app, SIGN_UP, input());
    await StaffModel.deleteMany({});
    expect(errorCode(await gql(app, SIGN_UP, input({ email: 'late@example.com' })))).toBe(
      'OWNER_EXISTS',
    );
  });

  it('10 sign-ups at once create exactly one OWNER', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        gql(app, SIGN_UP, input({ email: `o${i}@example.com` })),
      ),
    );
    expect(results.filter((r) => !r.body.errors)).toHaveLength(1);
    for (const r of results.filter((x) => x.body.errors)) expect(errorCode(r)).toBe('OWNER_EXISTS');
    expect(await StaffModel.countDocuments({ role: 'OWNER' })).toBe(1);
  });

  it('other staff existing does not count as an owner', async () => {
    await insertStaff('MANAGER');
    expect((await gql<SignUp>(app, SIGN_UP, input())).body.data?.signUpOwner.staff.role).toBe(
      'OWNER',
    );
  });

  it('checks the input like the seed: weak password and bad email refused', async () => {
    expect(errorCode(await gql(app, SIGN_UP, input({ password: 'short' })))).toBe('BAD_USER_INPUT');
    expect(errorCode(await gql(app, SIGN_UP, input({ email: 'nope' })))).toBe('BAD_USER_INPUT');
    expect(await StaffModel.countDocuments()).toBe(0);
  });

  it('with SETUP_TOKEN set, it is needed and must match', async () => {
    setEnv({ SETUP_TOKEN: TOKEN });
    expect(errorCode(await gql(app, SIGN_UP, input()))).toBe('SETUP_TOKEN_INVALID');
    expect(errorCode(await gql(app, SIGN_UP, input({ setupToken: `${TOKEN}x` })))).toBe(
      'SETUP_TOKEN_INVALID',
    );
    expect(await StaffModel.countDocuments()).toBe(0);
    const ok = await gql<SignUp>(app, SIGN_UP, input({ setupToken: TOKEN }));
    expect(ok.body.data?.signUpOwner.staff.role).toBe('OWNER');
  });

  it('in production the sign-up needs SETUP_TOKEN: closed without one', () => {
    expect(setupTokenAccepted({ NODE_ENV: 'production' }, null)).toBe(false);
    expect(setupTokenAccepted({ NODE_ENV: 'production' }, 'anything')).toBe(false);
    expect(setupTokenAccepted({ NODE_ENV: 'production', SETUP_TOKEN: TOKEN }, TOKEN)).toBe(true);
    expect(setupTokenAccepted({ NODE_ENV: 'production', SETUP_TOKEN: TOKEN }, 'x')).toBe(false);
    expect(setupTokenAccepted({ NODE_ENV: 'development' }, null)).toBe(true);
  });

  it('rate-limited per IP', async () => {
    setEnv({ SETUP_TOKEN: TOKEN });
    for (let i = 0; i < 10; i++) await gql(app, SIGN_UP, input({ setupToken: 'wrong' }));
    expect(errorCode(await gql(app, SIGN_UP, input({ setupToken: TOKEN })))).toBe(
      'TOO_MANY_REQUESTS',
    );
  });
});
