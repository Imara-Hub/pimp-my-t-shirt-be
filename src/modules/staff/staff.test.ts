import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../http/app.js';
import '../auth/model.js';
import { StaffModel } from './model.js';
import { seedOwner } from './seed.js';
import * as staffService from './service.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { gql } from '../../../test/helpers/graphql.js';
import { insertStaff, loginAs, uniqueEmail } from '../../../test/helpers/auth.js';

const app = createApp();

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await StaffModel.deleteMany({});
  await resetRateLimits();
});

const fieldsOf = (err: unknown) =>
  (err as { extensions: { details: { fields: Record<string, string> } } }).extensions.details
    .fields;

const CREATE = `mutation Create($input: CreateStaffInput!) {
  createStaff(input: $input) { temporaryPassword staff { id email name role status mustChangePassword } }
}`;

describe('createStaff', () => {
  it('creates an account with a one-time temporary password that must be changed', async () => {
    const owner = await insertStaff('OWNER');
    const { accessToken } = await loginAs(app, owner.email);
    const email = uniqueEmail('new');
    const res = await gql<{
      createStaff: {
        temporaryPassword: string;
        staff: { email: string; role: string; mustChangePassword: boolean };
      };
    }>(
      app,
      CREATE,
      { input: { email: `  ${email.toUpperCase()} `, name: ' Neema ', role: 'ORDER_STAFF' } },
      { token: accessToken },
    );
    expect(res.body.errors).toBeUndefined();
    const payload = res.body.data!.createStaff;
    expect(payload.staff).toMatchObject({ email, role: 'ORDER_STAFF', mustChangePassword: true });
    expect(payload.temporaryPassword).toMatch(/^[A-Za-z2-9]{16}$/);

    const stored = await StaffModel.findOne({ email }).select('+passwordHash').lean();
    expect(stored?.name).toBe('Neema');
    expect(stored?.passwordHash).not.toContain(payload.temporaryPassword);
    expect(stored?.createdBy?.toString()).toBe(owner._id.toString());

    const login = await loginAs(app, email, payload.temporaryPassword);
    expect(login.res.body.data).toMatchObject({ login: { staff: { mustChangePassword: true } } });
  });

  it('EMAIL_TAKEN for a duplicate email, ignoring case', async () => {
    const owner = await insertStaff('OWNER');
    const existing = await insertStaff('MANAGER');
    await expect(
      staffService.createStaff(owner._id.toString(), {
        email: existing.email.toUpperCase(),
        name: 'X',
        role: 'MANAGER',
      }),
    ).rejects.toMatchObject({ code: 'EMAIL_TAKEN' });
  });

  it('BAD_USER_INPUT for a bad email or empty name', async () => {
    const owner = await insertStaff('OWNER');
    const err = await staffService
      .createStaff(owner._id.toString(), { email: 'nope', name: '', role: 'MANAGER' })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BAD_USER_INPUT' });
    expect(Object.keys(fieldsOf(err)).sort()).toEqual(['email', 'name']);
  });

  it('never returns the password hash over GraphQL', async () => {
    const owner = await insertStaff('OWNER');
    const { accessToken } = await loginAs(app, owner.email);
    const res = await gql(
      app,
      '{ staffMembers { edges { node { id } } } }',
      {},
      { token: accessToken },
    );
    const introspect = await gql<{ __type: { fields: { name: string }[] } }>(
      app,
      '{ __type(name: "Staff") { fields { name } } }',
    );
    expect(introspect.body.data?.__type.fields.map((f) => f.name)).not.toContain('passwordHash');
    expect(JSON.stringify(res.body)).not.toContain('$2b$');
  });
});

describe('staffMembers and staffMember', () => {
  it('lists newest first with cursor pagination and filters', async () => {
    const owner = await insertStaff('OWNER');
    const a = await insertStaff('MANAGER');
    const b = await insertStaff('ORDER_STAFF', { status: 'DISABLED' });
    const c = await insertStaff('MANAGER');

    const page1 = await staffService.listStaff({ first: 2 });
    expect(page1.edges.map((e) => e.node._id.toString())).toEqual([
      c._id.toString(),
      b._id.toString(),
    ]);
    expect(page1.pageInfo.hasNextPage).toBe(true);
    const page2 = await staffService.listStaff({ first: 2, after: page1.pageInfo.endCursor });
    expect(page2.edges.map((e) => e.node._id.toString())).toEqual([
      a._id.toString(),
      owner._id.toString(),
    ]);
    expect(page2.pageInfo.hasNextPage).toBe(false);

    const managers = await staffService.listStaff({ first: 10, role: 'MANAGER' });
    expect(managers.edges).toHaveLength(2);
    const disabled = await staffService.listStaff({ first: 10, status: 'DISABLED' });
    expect(disabled.edges.map((e) => e.node._id.toString())).toEqual([b._id.toString()]);
  });

  it('rejects a bad cursor, a bad id and first over 100', async () => {
    await expect(staffService.listStaff({ first: 2, after: 'garbage' })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    await expect(staffService.listStaff({ first: 101 })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    await expect(staffService.getStaff('123')).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
  });

  it('staffMember returns null for an unknown id', async () => {
    expect(await staffService.getStaff('64b000000000000000000000')).toBeNull();
  });
});

describe('roles, disabling and enabling', () => {
  it('updateStaffRole changes the role', async () => {
    const owner = await insertStaff('OWNER');
    const s = await insertStaff('ORDER_STAFF');
    const updated = await staffService.updateStaffRole(
      owner._id.toString(),
      s._id.toString(),
      'MANAGER',
    );
    expect(updated.role).toBe('MANAGER');
  });

  it('disable then enable', async () => {
    const owner = await insertStaff('OWNER');
    const s = await insertStaff('MANAGER');
    expect((await staffService.disableStaff(owner._id.toString(), s._id.toString())).status).toBe(
      'DISABLED',
    );
    const enabled = await staffService.enableStaff(owner._id.toString(), s._id.toString());
    expect(enabled.status).toBe('ACTIVE');
    await expect(loginAs(app, s.email)).resolves.toBeDefined();
  });

  it('NOT_FOUND for an unknown staff id', async () => {
    const owner = await insertStaff('OWNER');
    await expect(
      staffService.disableStaff(owner._id.toString(), '64b000000000000000000000'),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('the last active OWNER', () => {
  it('cannot be disabled or demoted', async () => {
    const owner = await insertStaff('OWNER');
    await insertStaff('OWNER', { status: 'DISABLED' }); // a disabled owner does not count
    await expect(
      staffService.disableStaff(owner._id.toString(), owner._id.toString()),
    ).rejects.toMatchObject({
      code: 'LAST_OWNER',
    });
    await expect(
      staffService.updateStaffRole(owner._id.toString(), owner._id.toString(), 'MANAGER'),
    ).rejects.toMatchObject({ code: 'LAST_OWNER' });
    const stored = await StaffModel.findById(owner._id).lean();
    expect(stored).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });
  });

  it('can be disabled or demoted when another active OWNER exists', async () => {
    const a = await insertStaff('OWNER');
    const b = await insertStaff('OWNER');
    await expect(
      staffService.updateStaffRole(a._id.toString(), b._id.toString(), 'MANAGER'),
    ).resolves.toMatchObject({
      role: 'MANAGER',
    });
  });

  it('two OWNERs disabling each other at the same moment: exactly one succeeds', async () => {
    for (let round = 0; round < 5; round++) {
      await StaffModel.deleteMany({});
      const a = await insertStaff('OWNER');
      const b = await insertStaff('OWNER');
      const results = await Promise.allSettled([
        staffService.disableStaff(a._id.toString(), b._id.toString()),
        staffService.disableStaff(b._id.toString(), a._id.toString()),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ code: 'LAST_OWNER' });
      expect(await StaffModel.countDocuments({ role: 'OWNER', status: 'ACTIVE' })).toBe(1);
    }
  });

  it('parallel demotions of every OWNER leave one OWNER', async () => {
    const owners = await Promise.all([1, 2, 3].map(() => insertStaff('OWNER')));
    await Promise.allSettled(
      owners.map((o) =>
        staffService.updateStaffRole(owners[0]!._id.toString(), o._id.toString(), 'MANAGER'),
      ),
    );
    expect(await StaffModel.countDocuments({ role: 'OWNER', status: 'ACTIVE' })).toBe(1);
  });
});

describe('seedOwner', () => {
  it('creates the first OWNER once; running again changes nothing', async () => {
    const input = { email: 'Boss@Example.com', name: 'Boss', password: 'Very-Strong-Pass-1' };
    const first = await seedOwner(input);
    expect(first).toMatchObject({
      created: true,
      owner: { email: 'boss@example.com', role: 'OWNER', mustChangePassword: false },
    });
    expect(await seedOwner({ ...input, email: 'other@example.com' })).toEqual({ created: false });
    expect(await StaffModel.countDocuments()).toBe(1);
    await expect(loginAs(app, 'boss@example.com', 'Very-Strong-Pass-1')).resolves.toBeDefined();
  });

  it('refuses a weak password or a bad email', async () => {
    const err = await seedOwner({ email: 'x', name: 'Boss', password: 'short' }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: 'BAD_USER_INPUT' });
    expect(Object.keys(fieldsOf(err)).sort()).toEqual(['email', 'password']);
    expect(await StaffModel.countDocuments()).toBe(0);
  });
});
