import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../http/app.js';
import { withTransaction } from '../../lib/transactions.js';
import { StaffModel } from '../staff/model.js';
import { seedOwner } from '../staff/seed.js';
import * as staffService from '../staff/service.js';
import { changePassword } from '../auth/service.js';
import { AuditEntryModel, AuditImmutableError, type AuditEntryRecord } from './model.js';
import { auditDiff, auditSnapshot, listAudit, recordAudit, SYSTEM_ACTOR } from './service.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import {
  actorOf,
  insertStaff,
  loginAs,
  TEST_PASSWORD,
  uniqueEmail,
} from '../../../test/helpers/auth.js';

const app = createApp();

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
});

async function entriesFor(entityId: unknown): Promise<AuditEntryRecord[]> {
  return AuditEntryModel.find({ entityId: String(entityId) })
    .sort({ _id: 1 })
    .lean<AuditEntryRecord[]>();
}

async function writeEntry(action = 'test.action', entityId = 'e1') {
  await withTransaction((session) =>
    recordAudit({ actor: SYSTEM_ACTOR, action, entityType: 'Test', entityId }, session),
  );
  return AuditEntryModel.findOne({ action, entityId }).orFail();
}

describe('entries cannot be edited or deleted', () => {
  const attempts: [string, () => Promise<unknown>][] = [
    ['updateOne', () => AuditEntryModel.updateOne({}, { $set: { action: 'x' } })],
    ['updateMany', () => AuditEntryModel.updateMany({}, { $set: { action: 'x' } })],
    ['findOneAndUpdate', () => AuditEntryModel.findOneAndUpdate({}, { $set: { action: 'x' } })],
    ['findByIdAndUpdate', () => AuditEntryModel.findByIdAndUpdate(new Types.ObjectId(), {})],
    ['replaceOne', () => AuditEntryModel.replaceOne({}, { action: 'x' })],
    ['findOneAndReplace', () => AuditEntryModel.findOneAndReplace({}, { action: 'x' })],
    ['deleteOne', () => AuditEntryModel.deleteOne({})],
    ['deleteMany', () => AuditEntryModel.deleteMany({})],
    ['findOneAndDelete', () => AuditEntryModel.findOneAndDelete({})],
    ['findByIdAndDelete', () => AuditEntryModel.findByIdAndDelete(new Types.ObjectId())],
    ['bulkWrite', () => AuditEntryModel.bulkWrite([{ deleteMany: { filter: {} } }])],
  ];

  it.each(attempts)('%s is refused and the entry stays as it was', async (_name, attempt) => {
    const entry = await writeEntry();
    await expect(attempt()).rejects.toBeInstanceOf(AuditImmutableError);
    const stored = await AuditEntryModel.findById(entry._id).lean();
    expect(stored?.action).toBe('test.action');
  });

  it('saving a changed document is refused', async () => {
    const entry = await writeEntry();
    entry.action = 'changed';
    await expect(entry.save()).rejects.toBeInstanceOf(AuditImmutableError);
    expect((await AuditEntryModel.findById(entry._id).lean())?.action).toBe('test.action');
  });

  it('deleting a document is refused', async () => {
    const entry = await writeEntry();
    await expect(entry.deleteOne()).rejects.toBeInstanceOf(AuditImmutableError);
    expect(await AuditEntryModel.countDocuments()).toBe(1);
  });

  it('GraphQL has no operation that edits or deletes entries', async () => {
    const owner = await insertStaff('OWNER');
    const { accessToken } = await loginAs(app, owner.email);
    const res = await gql(
      app,
      `{ __type(name: "Mutation") { fields { name } } }`,
      {},
      { token: accessToken },
    );
    const names = (res.body.data as { __type: { fields: { name: string }[] } }).__type.fields.map(
      (f) => f.name,
    );
    expect(names.filter((n) => /audit/i.test(n))).toEqual([]);
  });
});

describe('recordAudit is part of the transaction', () => {
  it('a transaction that fails after writing the entry leaves no entry', async () => {
    await expect(
      withTransaction(async (session) => {
        await recordAudit(
          { actor: SYSTEM_ACTOR, action: 'test.rollback', entityType: 'Test', entityId: 'r1' },
          session,
        );
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');
    expect(await AuditEntryModel.countDocuments({ action: 'test.rollback' })).toBe(0);
  });
});

describe('auditDiff and auditSnapshot', () => {
  it('keeps only changed fields, with dot paths for nested ones', () => {
    const diff = auditDiff(
      { name: { sw: 'A', en: 'A' }, contacts: { phone: '+255700000001', email: null }, hold: 10 },
      {
        name: { sw: 'A', en: 'B' },
        contacts: { phone: '+255700000001', email: 'a@b.co' },
        hold: 10,
      },
    );
    expect(diff).toEqual({
      before: { 'name.en': 'A', 'contacts.email': null },
      after: { 'name.en': 'B', 'contacts.email': 'a@b.co' },
    });
  });

  it('an identical record gives an empty diff', () => {
    expect(auditDiff({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2 } })).toEqual({
      before: {},
      after: {},
    });
  });

  it('never includes password hashes, token versions or timestamps', () => {
    const snap = auditSnapshot({
      _id: new Types.ObjectId(),
      email: 'a@b.co',
      passwordHash: '$2b$secret',
      tokenVersion: 3,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastLoginAt: new Date('2026-01-01T00:00:00Z'),
      createdBy: new Types.ObjectId('64b000000000000000000001'),
    });
    expect(snap).toEqual({
      email: 'a@b.co',
      lastLoginAt: '2026-01-01T00:00:00.000Z',
      createdBy: '64b000000000000000000001',
    });
    expect(
      auditDiff({ passwordHash: 'a', tokenVersion: 1 }, { passwordHash: 'b', tokenVersion: 2 }),
    ).toEqual({ before: {}, after: {} });
  });
});

describe('every staff change is audited', () => {
  const hasNoSecrets = (entry: AuditEntryRecord) => {
    const text = JSON.stringify([entry.before, entry.after]);
    expect(text).not.toMatch(/passwordHash|tokenVersion|\$2[aby]\$/);
  };

  it('createStaff: who, role, the new record, no password data', async () => {
    const owner = await insertStaff('OWNER');
    const { staff, temporaryPassword } = await staffService.createStaff(
      { ...actorOf(owner), requestId: 'req-1' },
      { email: uniqueEmail(), name: 'New Manager', role: 'MANAGER' },
    );
    const [entry] = await entriesFor(staff._id);
    expect(entry).toMatchObject({
      action: 'staff.create',
      actorType: 'STAFF',
      actorRole: 'OWNER',
      entityType: 'Staff',
      before: null,
      after: { email: staff.email, name: 'New Manager', role: 'MANAGER', status: 'ACTIVE' },
      requestId: 'req-1',
    });
    expect(entry!.actorId?.toString()).toBe(owner._id.toString());
    expect(JSON.stringify(entry)).not.toContain(temporaryPassword);
    hasNoSecrets(entry!);
  });

  it('updateStaffRole: only the role, before and after', async () => {
    const owner = await insertStaff('OWNER');
    const s = await insertStaff('ORDER_STAFF');
    await staffService.updateStaffRole(actorOf(owner), s._id.toString(), 'MANAGER');
    const [entry] = await entriesFor(s._id);
    expect(entry).toMatchObject({
      action: 'staff.role_change',
      before: { role: 'ORDER_STAFF' },
      after: { role: 'MANAGER' },
    });
  });

  it('setting the same role again writes no entry', async () => {
    const owner = await insertStaff('OWNER');
    const s = await insertStaff('MANAGER');
    await staffService.updateStaffRole(actorOf(owner), s._id.toString(), 'MANAGER');
    expect(await entriesFor(s._id)).toHaveLength(0);
  });

  it('disableStaff and enableStaff: the status change, no token data', async () => {
    const owner = await insertStaff('OWNER');
    const s = await insertStaff('MANAGER');
    await staffService.disableStaff(actorOf(owner), s._id.toString());
    await staffService.enableStaff(actorOf(owner), s._id.toString());
    const entries = await entriesFor(s._id);
    expect(entries.map((e) => [e.action, e.before, e.after])).toEqual([
      ['staff.disable', { status: 'ACTIVE' }, { status: 'DISABLED' }],
      ['staff.enable', { status: 'DISABLED' }, { status: 'ACTIVE' }],
    ]);
    entries.forEach(hasNoSecrets);
  });

  it('resetStaffPassword: recorded without password data', async () => {
    const owner = await insertStaff('OWNER');
    const s = await insertStaff('MANAGER');
    const { temporaryPassword } = await staffService.resetStaffPassword(
      actorOf(owner),
      s._id.toString(),
    );
    const [entry] = await entriesFor(s._id);
    expect(entry).toMatchObject({
      action: 'staff.password_reset',
      after: { mustChangePassword: true },
    });
    expect(JSON.stringify(entry)).not.toContain(temporaryPassword);
    hasNoSecrets(entry!);
  });

  it('changePassword: recorded with the staff member as actor, no password data', async () => {
    const s = await insertStaff('PRINT_OPERATOR');
    await changePassword(
      actorOf(s),
      { currentPassword: TEST_PASSWORD, newPassword: 'A-brand-new-pass-9' },
      { ip: null, userAgent: null },
    );
    const [entry] = await entriesFor(s._id);
    expect(entry).toMatchObject({ action: 'staff.password_change', actorRole: 'PRINT_OPERATOR' });
    expect(entry!.actorId?.toString()).toBe(s._id.toString());
    expect(JSON.stringify(entry)).not.toContain('A-brand-new-pass-9');
    hasNoSecrets(entry!);
  });

  it('seed-owner: recorded as a SYSTEM action with no actor', async () => {
    const result = await seedOwner({
      email: uniqueEmail('owner'),
      name: 'First Owner',
      password: 'Seed-Owner-Pass-1',
    });
    if (!result.created) throw new Error('expected an owner');
    const [entry] = await entriesFor(result.owner._id);
    expect(entry).toMatchObject({
      action: 'staff.create',
      actorType: 'SYSTEM',
      actorId: null,
      actorRole: null,
      after: { role: 'OWNER' },
    });
  });

  it('a refused change (last OWNER) writes no entry', async () => {
    const owner = await insertStaff('OWNER');
    await expect(
      staffService.disableStaff(actorOf(owner), owner._id.toString()),
    ).rejects.toMatchObject({ code: 'LAST_OWNER' });
    expect(await entriesFor(owner._id)).toHaveLength(0);
  });

  it('if the audit write fails, the staff change is rolled back', async () => {
    const owner = await insertStaff('OWNER');
    const s = await insertStaff('MANAGER');
    const spy = vi.spyOn(AuditEntryModel, 'create').mockRejectedValueOnce(new Error('audit down'));
    try {
      await expect(staffService.disableStaff(actorOf(owner), s._id.toString())).rejects.toThrow(
        'audit down',
      );
    } finally {
      spy.mockRestore();
    }
    expect((await StaffModel.findById(s._id).lean())?.status).toBe('ACTIVE');
  });
});

describe('listing the audit log', () => {
  it('newest first, with cursor pagination', async () => {
    for (let i = 0; i < 5; i++) await writeEntry(`page.${i}`);
    const page1 = await listAudit({ first: 2 });
    expect(page1.edges.map((e) => e.node.action)).toEqual(['page.4', 'page.3']);
    expect(page1.pageInfo.hasNextPage).toBe(true);
    const page2 = await listAudit({ first: 2, after: page1.pageInfo.endCursor });
    expect(page2.edges.map((e) => e.node.action)).toEqual(['page.2', 'page.1']);
    const page3 = await listAudit({ first: 2, after: page2.pageInfo.endCursor });
    expect(page3.edges.map((e) => e.node.action)).toEqual(['page.0']);
    expect(page3.pageInfo.hasNextPage).toBe(false);
  });

  it('filters by entity, actor, action and dates', async () => {
    const owner = await insertStaff('OWNER');
    const a = await insertStaff('MANAGER');
    const b = await insertStaff('ORDER_STAFF');
    await staffService.disableStaff(actorOf(owner), a._id.toString());
    await staffService.updateStaffRole(actorOf(owner), b._id.toString(), 'MANAGER');
    await writeEntry('system.thing');

    const forA = await listAudit({ entityType: 'Staff', entityId: a._id.toString() });
    expect(forA.edges.map((e) => e.node.action)).toEqual(['staff.disable']);
    const byOwner = await listAudit({ actorId: owner._id.toString() });
    expect(byOwner.edges).toHaveLength(2);
    const roleChanges = await listAudit({ action: 'staff.role_change' });
    expect(roleChanges.edges.map((e) => e.node.entityId)).toEqual([b._id.toString()]);
    const future = await listAudit({ from: new Date(Date.now() + 60_000) });
    expect(future.edges).toHaveLength(0);
    const past = await listAudit({ to: new Date(Date.now() + 60_000) });
    expect(past.edges).toHaveLength(3);
  });

  it('rejects a bad cursor, a bad actor id and a page over 100', async () => {
    await expect(listAudit({ after: 'garbage' })).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    await expect(listAudit({ actorId: '123' })).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    await expect(listAudit({ first: 101 })).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
  });

  it('over GraphQL: MANAGER can read it, actors load in one query', async () => {
    const owner = await insertStaff('OWNER');
    const manager = await insertStaff('MANAGER');
    for (let i = 0; i < 3; i++) {
      const s = await insertStaff('ORDER_STAFF');
      await staffService.disableStaff(actorOf(owner), s._id.toString());
      await staffService.enableStaff(actorOf(owner), s._id.toString());
    }
    const { accessToken } = await loginAs(app, manager.email);
    const find = vi.spyOn(StaffModel, 'find');
    const res = await gql<{
      auditLog: { edges: { node: { action: string; actor: { email: string } | null } }[] };
    }>(
      app,
      `{ auditLog(first: 10) { edges { node { action actorRole actor { email } } } } }`,
      {},
      {
        token: accessToken,
      },
    );
    const finds = find.mock.calls.length;
    find.mockRestore();
    expect(res.body.errors).toBeUndefined();
    const edges = res.body.data!.auditLog.edges;
    expect(edges).toHaveLength(6);
    expect(edges.every((e) => e.node.actor?.email === owner.email)).toBe(true);
    expect(finds).toBe(1);
  });

  it('ORDER_STAFF cannot read it', async () => {
    const s = await insertStaff('ORDER_STAFF');
    const { accessToken } = await loginAs(app, s.email);
    const res = await gql(app, `{ auditLog { edges { cursor } } }`, {}, { token: accessToken });
    expect(errorCode(res)).toBe('FORBIDDEN');
  });
});
