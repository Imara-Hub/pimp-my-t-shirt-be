import { SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../http/app.js';
import { RefreshSessionModel } from './model.js';
import { disableStaff, resetStaffPassword } from '../staff/service.js';
import { StaffModel } from '../staff/model.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import {
  CHANGE_PASSWORD,
  insertStaff,
  LOGIN,
  loginAs,
  LOGOUT,
  ME,
  REFRESH,
  refreshCookieFrom,
  setCookieHeader,
  TEST_PASSWORD,
  uniqueEmail,
} from '../../../test/helpers/auth.js';

const app = createApp();

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(resetRateLimits);

describe('login', () => {
  it('returns an access token and sets the refresh cookie (httpOnly, /graphql)', async () => {
    const staff = await insertStaff('MANAGER');
    const res = await gql<{
      login: { accessToken: string; staff: { email: string; role: string } };
    }>(app, LOGIN, { input: { email: staff.email.toUpperCase(), password: TEST_PASSWORD } });
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data?.login.staff).toMatchObject({ email: staff.email, role: 'MANAGER' });
    expect(res.body.data?.login.accessToken).toMatch(/^ey/);
    const cookie = setCookieHeader(res)!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Path=\/graphql/);
    expect(JSON.stringify(res.body)).not.toContain(refreshCookieFrom(res)!);
  });

  it('wrong password and unknown email give the same INVALID_CREDENTIALS and no cookie', async () => {
    const staff = await insertStaff('MANAGER');
    const wrong = await gql(app, LOGIN, {
      input: { email: staff.email, password: 'Wrong-Password-1' },
    });
    const unknown = await gql(app, LOGIN, {
      input: { email: uniqueEmail('ghost'), password: 'Wrong-Password-1' },
    });
    for (const res of [wrong, unknown]) {
      expect(errorCode(res)).toBe('INVALID_CREDENTIALS');
      expect(res.body.errors?.[0]?.message).toBe('Wrong email or password');
      expect(setCookieHeader(res)).toBeUndefined();
    }
  });

  it('ACCOUNT_DISABLED only after the right password', async () => {
    const staff = await insertStaff('MANAGER', { status: 'DISABLED' });
    expect(
      errorCode(await gql(app, LOGIN, { input: { email: staff.email, password: TEST_PASSWORD } })),
    ).toBe('ACCOUNT_DISABLED');
    expect(
      errorCode(await gql(app, LOGIN, { input: { email: staff.email, password: 'Nope-nope-1' } })),
    ).toBe('INVALID_CREDENTIALS');
  });

  it('rejects invalid input with BAD_USER_INPUT and field names', async () => {
    const res = await gql(app, LOGIN, { input: { email: 'not-an-email', password: '' } });
    expect(errorCode(res)).toBe('BAD_USER_INPUT');
    const fields = (res.body.errors?.[0]?.extensions?.details as { fields: Record<string, string> })
      .fields;
    expect(Object.keys(fields).sort()).toEqual(['email', 'password']);
  });

  it('blocks an email after 5 failures, even with the right password, with retryAfterSeconds', async () => {
    const staff = await insertStaff('MANAGER');
    for (let i = 0; i < 5; i++) {
      expect(
        errorCode(
          await gql(app, LOGIN, { input: { email: staff.email, password: 'Wrong-pass-' + i } }),
        ),
      ).toBe('INVALID_CREDENTIALS');
    }
    const blocked = await gql(app, LOGIN, {
      input: { email: staff.email, password: TEST_PASSWORD },
    });
    expect(errorCode(blocked)).toBe('TOO_MANY_REQUESTS');
    const details = blocked.body.errors?.[0]?.extensions?.details as { retryAfterSeconds: number };
    expect(details.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('20 wrong passwords sent at once: at most 5 are checked, the rest get TOO_MANY_REQUESTS', async () => {
    const staff = await insertStaff('MANAGER');
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        gql(app, LOGIN, { input: { email: staff.email, password: `Wrong-parallel-${i}` } }),
      ),
    );
    const codes = results.map(errorCode);
    expect(codes.filter((c) => c === 'INVALID_CREDENTIALS').length).toBeLessThanOrEqual(5);
    expect(codes.filter((c) => c === 'TOO_MANY_REQUESTS').length).toBeGreaterThanOrEqual(15);
    expect(codes.every((c) => c === 'INVALID_CREDENTIALS' || c === 'TOO_MANY_REQUESTS')).toBe(true);
  });

  it('blocks an IP after 20 failures across different emails', async () => {
    for (let i = 0; i < 20; i++) {
      await gql(app, LOGIN, { input: { email: uniqueEmail('spray'), password: 'Wrong-pass-1' } });
    }
    const staff = await insertStaff('MANAGER');
    const blocked = await gql(app, LOGIN, {
      input: { email: staff.email, password: TEST_PASSWORD },
    });
    expect(errorCode(blocked)).toBe('TOO_MANY_REQUESTS');
  });

  it('successful logins do not use up the IP limit', async () => {
    const staff = await insertStaff('MANAGER');
    for (let i = 0; i < 25; i++) await loginAs(app, staff.email);
  });

  it('a successful login clears earlier email failures', async () => {
    const staff = await insertStaff('MANAGER');
    for (let i = 0; i < 4; i++) {
      await gql(app, LOGIN, { input: { email: staff.email, password: 'Wrong-pass-' + i } });
    }
    await loginAs(app, staff.email);
    for (let i = 0; i < 4; i++) {
      await gql(app, LOGIN, { input: { email: staff.email, password: 'Wrong-pass-' + i } });
    }
    await expect(loginAs(app, staff.email)).resolves.toBeDefined();
  });

  it('records lastLoginAt', async () => {
    const staff = await insertStaff('ORDER_STAFF');
    await loginAs(app, staff.email);
    const stored = await StaffModel.findById(staff._id).lean();
    expect(stored?.lastLoginAt).toBeInstanceOf(Date);
  });
});

describe('access tokens', () => {
  it('a valid token gives me', async () => {
    const staff = await insertStaff('PRINT_OPERATOR');
    const { accessToken } = await loginAs(app, staff.email);
    const res = await gql<{ me: { id: string; role: string } }>(
      app,
      ME,
      {},
      { token: accessToken },
    );
    expect(res.body.data?.me).toMatchObject({ id: staff._id.toString(), role: 'PRINT_OPERATOR' });
  });

  it('no token: UNAUTHENTICATED', async () => {
    expect(errorCode(await gql(app, ME))).toBe('UNAUTHENTICATED');
  });

  it('a tampered token: UNAUTHENTICATED', async () => {
    const staff = await insertStaff('MANAGER');
    const { accessToken } = await loginAs(app, staff.email);
    const [h, p, s] = accessToken.split('.');
    const tampered = `${h}.${p}.${s!.slice(0, -2)}${s!.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(errorCode(await gql(app, ME, {}, { token: tampered }))).toBe('UNAUTHENTICATED');
  });

  it('a token signed with another secret or with alg "none": UNAUTHENTICATED', async () => {
    const staff = await insertStaff('MANAGER');
    const forged = await new SignJWT({ tv: 0 })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(staff._id.toString())
      .setIssuer('pimp-my-t-shirt-be')
      .setAudience('admin-dashboard')
      .setExpirationTime('10m')
      .sign(new TextEncoder().encode('another-secret-another-secret-123'));
    expect(errorCode(await gql(app, ME, {}, { token: forged }))).toBe('UNAUTHENTICATED');

    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'none' })}.${b64({ sub: staff._id.toString(), tv: 0, iss: 'pimp-my-t-shirt-be', aud: 'admin-dashboard', exp: 9999999999 })}.`;
    expect(errorCode(await gql(app, ME, {}, { token: unsigned }))).toBe('UNAUTHENTICATED');
  });

  it('an expired token: TOKEN_EXPIRED', async () => {
    const staff = await insertStaff('MANAGER');
    const expired = await new SignJWT({ tv: 0 })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(staff._id.toString())
      .setIssuer('pimp-my-t-shirt-be')
      .setAudience('admin-dashboard')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(process.env.JWT_ACCESS_SECRET));
    expect(errorCode(await gql(app, ME, {}, { token: expired }))).toBe('TOKEN_EXPIRED');
  });

  it('public fields still work with a bad token', async () => {
    const res = await gql<{ health: { status: string } }>(
      app,
      '{ health { status } }',
      {},
      { token: 'garbage' },
    );
    expect(res.body.errors).toBeUndefined();
  });

  it('a role change applies to the next request without a new token', async () => {
    const staff = await insertStaff('MANAGER');
    const { accessToken } = await loginAs(app, staff.email);
    await StaffModel.updateOne({ _id: staff._id }, { $set: { role: 'PRINT_OPERATOR' } });
    const res = await gql<{ me: { role: string } }>(app, ME, {}, { token: accessToken });
    expect(res.body.data?.me.role).toBe('PRINT_OPERATOR');
  });
});

describe('refresh rotation', () => {
  it('returns a new access token and a new refresh token', async () => {
    const staff = await insertStaff('MANAGER');
    const first = await loginAs(app, staff.email);
    const res = await gql<{ refreshSession: { accessToken: string } }>(
      app,
      REFRESH,
      {},
      { refreshToken: first.refreshToken },
    );
    expect(res.body.errors).toBeUndefined();
    const next = refreshCookieFrom(res);
    expect(next).toBeTruthy();
    expect(next).not.toBe(first.refreshToken);
    const me = await gql(app, ME, {}, { token: res.body.data!.refreshSession.accessToken });
    expect(me.body.errors).toBeUndefined();
  });

  it('REUSE of an old refresh token: REFRESH_TOKEN_REUSED and the newest token dies too', async () => {
    const staff = await insertStaff('MANAGER');
    const first = await loginAs(app, staff.email);
    const r1 = await gql(app, REFRESH, {}, { refreshToken: first.refreshToken });
    const second = refreshCookieFrom(r1)!;

    const reuse = await gql(app, REFRESH, {}, { refreshToken: first.refreshToken });
    expect(errorCode(reuse)).toBe('REFRESH_TOKEN_REUSED');
    expect(setCookieHeader(reuse)).toMatch(/pmt_rt=;/); // cookie cleared

    expect(errorCode(await gql(app, REFRESH, {}, { refreshToken: second }))).toBe(
      'REFRESH_TOKEN_INVALID',
    );
    const family = await RefreshSessionModel.find({ staffId: staff._id }).lean();
    expect(family.every((s) => s.revokedAt)).toBe(true);
    expect(family.some((s) => s.revokedReason === 'REUSE_DETECTED')).toBe(true);
  });

  it('reuse ends only that login, not the same person on another device', async () => {
    const staff = await insertStaff('MANAGER');
    const laptop = await loginAs(app, staff.email);
    const phone = await loginAs(app, staff.email);
    await gql(app, REFRESH, {}, { refreshToken: laptop.refreshToken });
    await gql(app, REFRESH, {}, { refreshToken: laptop.refreshToken }); // reuse on laptop
    const phoneRefresh = await gql(app, REFRESH, {}, { refreshToken: phone.refreshToken });
    expect(phoneRefresh.body.errors).toBeUndefined();
  });

  it('two refreshes with the same token at once: at most one succeeds', async () => {
    const staff = await insertStaff('MANAGER');
    const { refreshToken } = await loginAs(app, staff.email);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => gql(app, REFRESH, {}, { refreshToken })),
    );
    const ok = results.filter((r) => !r.body.errors);
    expect(ok.length).toBeLessThanOrEqual(1);
    const codes = results.filter((r) => r.body.errors).map(errorCode);
    expect(codes.every((c) => c === 'REFRESH_TOKEN_REUSED' || c === 'REFRESH_TOKEN_INVALID')).toBe(
      true,
    );
  });

  it('missing, unknown, expired or past-max-age refresh tokens: REFRESH_TOKEN_INVALID', async () => {
    expect(errorCode(await gql(app, REFRESH))).toBe('REFRESH_TOKEN_INVALID');
    expect(errorCode(await gql(app, REFRESH, {}, { refreshToken: 'made-up-token' }))).toBe(
      'REFRESH_TOKEN_INVALID',
    );

    const staff = await insertStaff('MANAGER');
    const expired = await loginAs(app, staff.email);
    await RefreshSessionModel.updateMany(
      { staffId: staff._id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    expect(errorCode(await gql(app, REFRESH, {}, { refreshToken: expired.refreshToken }))).toBe(
      'REFRESH_TOKEN_INVALID',
    );

    const old = await loginAs(app, staff.email);
    await RefreshSessionModel.updateMany(
      { staffId: staff._id, revokedAt: null },
      { $set: { familyExpiresAt: new Date(Date.now() - 1000) } },
    );
    expect(errorCode(await gql(app, REFRESH, {}, { refreshToken: old.refreshToken }))).toBe(
      'REFRESH_TOKEN_INVALID',
    );
  });

  it('an account disabled while its refresh token is still live: always REFRESH_TOKEN_INVALID, never REUSED', async () => {
    const staff = await insertStaff('MANAGER');
    const { refreshToken } = await loginAs(app, staff.email);
    // Disabled without going through disableStaff, so the refresh token is still active.
    await StaffModel.updateOne({ _id: staff._id }, { $set: { status: 'DISABLED' } });
    expect(errorCode(await gql(app, REFRESH, {}, { refreshToken }))).toBe('REFRESH_TOKEN_INVALID');
    expect(errorCode(await gql(app, REFRESH, {}, { refreshToken }))).toBe('REFRESH_TOKEN_INVALID');
    const stored = await RefreshSessionModel.findOne({ staffId: staff._id }).lean();
    expect(stored?.revokedReason).toBeNull();
  });

  it('keeps the 30-day limit across rotations', async () => {
    const staff = await insertStaff('MANAGER');
    const first = await loginAs(app, staff.email);
    const original = await RefreshSessionModel.findOne({ staffId: staff._id }).lean();
    const r = await gql(app, REFRESH, {}, { refreshToken: first.refreshToken });
    const rotated = await RefreshSessionModel.findOne({
      staffId: staff._id,
      revokedAt: null,
    }).lean();
    expect(r.body.errors).toBeUndefined();
    expect(rotated?.familyId).toBe(original?.familyId);
    expect(rotated?.familyExpiresAt.getTime()).toBe(original?.familyExpiresAt.getTime());
  });

  it('stores only a hash of the refresh token', async () => {
    const staff = await insertStaff('MANAGER');
    const { refreshToken } = await loginAs(app, staff.email);
    const stored = await RefreshSessionModel.findOne({ staffId: staff._id }).lean();
    expect(stored?.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(refreshToken);
  });
});

describe('logout', () => {
  it('revokes the refresh token and clears the cookie; always true', async () => {
    const staff = await insertStaff('MANAGER');
    const { refreshToken } = await loginAs(app, staff.email);
    const res = await gql<{ logout: boolean }>(app, LOGOUT, {}, { refreshToken });
    expect(res.body.data?.logout).toBe(true);
    expect(setCookieHeader(res)).toMatch(/pmt_rt=;/);
    expect(errorCode(await gql(app, REFRESH, {}, { refreshToken }))).toBe('REFRESH_TOKEN_INVALID');
    expect((await gql<{ logout: boolean }>(app, LOGOUT)).body.data?.logout).toBe(true);
  });
});

describe('disabling and password reset end sessions immediately', () => {
  it('disabled: the current access token and refresh token stop working', async () => {
    const owner = await insertStaff('OWNER');
    const staff = await insertStaff('ORDER_STAFF');
    const s = await loginAs(app, staff.email);
    await disableStaff(owner._id.toString(), staff._id.toString());
    expect(errorCode(await gql(app, ME, {}, { token: s.accessToken }))).toBe('UNAUTHENTICATED');
    expect(errorCode(await gql(app, REFRESH, {}, { refreshToken: s.refreshToken }))).toBe(
      'REFRESH_TOKEN_INVALID',
    );
  });

  it('reset: old tokens stop working and the new temporary password must be changed', async () => {
    const owner = await insertStaff('OWNER');
    const staff = await insertStaff('MANAGER');
    const s = await loginAs(app, staff.email);
    const { temporaryPassword } = await resetStaffPassword(
      owner._id.toString(),
      staff._id.toString(),
    );
    expect(errorCode(await gql(app, ME, {}, { token: s.accessToken }))).toBe('UNAUTHENTICATED');
    expect(errorCode(await gql(app, REFRESH, {}, { refreshToken: s.refreshToken }))).toBe(
      'REFRESH_TOKEN_INVALID',
    );
    const fresh = await loginAs(app, staff.email, temporaryPassword);
    expect(fresh.res.body.data).toMatchObject({ login: { staff: { mustChangePassword: true } } });
  });
});

describe('changePassword', () => {
  it('needs the right current password', async () => {
    const staff = await insertStaff('MANAGER');
    const { accessToken } = await loginAs(app, staff.email);
    const res = await gql(
      app,
      CHANGE_PASSWORD,
      { input: { currentPassword: 'Wrong-current-1', newPassword: 'Brand-New-Pass-9' } },
      { token: accessToken },
    );
    expect(errorCode(res)).toBe('INVALID_CREDENTIALS');
  });

  it.each([
    ['too short', 'short1'],
    ['one repeated character', 'aaaaaaaaaaaa'],
    ['over 72 bytes', 'é'.repeat(40)],
    ['same as the current one', TEST_PASSWORD],
  ])('rejects a new password that is %s with WEAK_PASSWORD', async (_label, newPassword) => {
    const staff = await insertStaff('MANAGER');
    const { accessToken } = await loginAs(app, staff.email);
    const res = await gql(
      app,
      CHANGE_PASSWORD,
      { input: { currentPassword: TEST_PASSWORD, newPassword } },
      { token: accessToken },
    );
    expect(errorCode(res)).toBe('WEAK_PASSWORD');
  });

  it('ends every other session, keeps this one with a new token, and clears mustChangePassword', async () => {
    const staff = await insertStaff('MANAGER', { mustChangePassword: true });
    const other = await loginAs(app, staff.email);
    const current = await loginAs(app, staff.email);

    const res = await gql<{
      changePassword: { accessToken: string; staff: { mustChangePassword: boolean } };
    }>(
      app,
      CHANGE_PASSWORD,
      { input: { currentPassword: TEST_PASSWORD, newPassword: 'Brand-New-Pass-9' } },
      { token: current.accessToken },
    );
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data?.changePassword.staff.mustChangePassword).toBe(false);
    const newRefresh = refreshCookieFrom(res)!;

    // Old access tokens (both devices) and old refresh tokens are dead.
    expect(errorCode(await gql(app, ME, {}, { token: other.accessToken }))).toBe('UNAUTHENTICATED');
    expect(errorCode(await gql(app, ME, {}, { token: current.accessToken }))).toBe(
      'UNAUTHENTICATED',
    );
    expect(errorCode(await gql(app, REFRESH, {}, { refreshToken: other.refreshToken }))).toBe(
      'REFRESH_TOKEN_INVALID',
    );
    // The new ones work, and so does the new password.
    expect(
      (await gql(app, ME, {}, { token: res.body.data!.changePassword.accessToken })).body.errors,
    ).toBeUndefined();
    expect((await gql(app, REFRESH, {}, { refreshToken: newRefresh })).body.errors).toBeUndefined();
    await expect(loginAs(app, staff.email, 'Brand-New-Pass-9')).resolves.toBeDefined();
    expect(
      errorCode(await gql(app, LOGIN, { input: { email: staff.email, password: TEST_PASSWORD } })),
    ).toBe('INVALID_CREDENTIALS');
  });

  it('a pending temporary password allows me and changePassword only', async () => {
    const staff = await insertStaff('OWNER', { mustChangePassword: true });
    const { accessToken } = await loginAs(app, staff.email);
    expect((await gql(app, ME, {}, { token: accessToken })).body.errors).toBeUndefined();
    expect(
      errorCode(
        await gql(app, '{ staffMembers { edges { cursor } } }', {}, { token: accessToken }),
      ),
    ).toBe('PASSWORD_CHANGE_REQUIRED');
  });
});
