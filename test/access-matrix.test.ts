/**
 * Every staff-only operation, called as each role and as nobody (spec section 5). When a feature adds
 * an operation, add it to OPERATIONS; the last test fails until every root field is listed here.
 */
import { graphql, type GraphQLSchema } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/graphql/context.js';
import { buildSchema } from '../src/graphql/schema.js';
import '../src/lib/locks.js';
import '../src/modules/auth/model.js';
import { ALL_STAFF_ROLES, type StaffRole } from '../src/shared/roles.js';
import { insertStaff } from './helpers/auth.js';
import { principal, testContext } from './helpers/context.js';
import { connectTestDb, disconnectTestDb } from './helpers/db.js';

const ALL: StaffRole[] = [...ALL_STAFF_ROLES];
const UNKNOWN_ID = '64b000000000000000000000';

interface Operation {
  field: string;
  /** Roles the spec allows (OWNER is always allowed). Empty = public. */
  roles: StaffRole[];
  source: string;
}

const OPERATIONS: Operation[] = [
  { field: 'Query.health', roles: [], source: '{ health { status } }' },
  { field: 'Query.me', roles: ALL, source: '{ me { id } }' },
  {
    field: 'Query.staffMembers',
    roles: ['OWNER'],
    source: '{ staffMembers { edges { cursor } } }',
  },
  {
    field: 'Query.staffMember',
    roles: ['OWNER'],
    source: `{ staffMember(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.login',
    roles: [],
    source: 'mutation { login(input: { email: "x@example.com", password: "x" }) { accessToken } }',
  },
  {
    field: 'Mutation.refreshSession',
    roles: [],
    source: 'mutation { refreshSession { accessToken } }',
  },
  { field: 'Mutation.logout', roles: [], source: 'mutation { logout }' },
  {
    field: 'Mutation.changePassword',
    roles: ALL,
    source:
      'mutation { changePassword(input: { currentPassword: "x", newPassword: "y" }) { accessToken } }',
  },
  {
    field: 'Mutation.createStaff',
    roles: ['OWNER'],
    source:
      'mutation { createStaff(input: { email: "bad", name: "", role: MANAGER }) { temporaryPassword } }',
  },
  {
    field: 'Mutation.updateStaffRole',
    roles: ['OWNER'],
    source: `mutation { updateStaffRole(id: "${UNKNOWN_ID}", role: MANAGER) { id } }`,
  },
  {
    field: 'Mutation.disableStaff',
    roles: ['OWNER'],
    source: `mutation { disableStaff(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.enableStaff',
    roles: ['OWNER'],
    source: `mutation { enableStaff(id: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.resetStaffPassword',
    roles: ['OWNER'],
    source: `mutation { resetStaffPassword(id: "${UNKNOWN_ID}") { temporaryPassword } }`,
  },
  { field: 'Query.shop', roles: [], source: '{ shop { name { sw en } } }' },
  { field: 'Query.shopSettings', roles: ALL, source: '{ shopSettings { holdMinutes } }' },
  {
    field: 'Mutation.updateShopSettings',
    roles: ['OWNER'],
    // Invalid on purpose, so OWNER gets BAD_USER_INPUT and nothing changes.
    source: 'mutation { updateShopSettings(input: { depositPercent: 150 }) { depositPercent } }',
  },
  {
    field: 'Query.designDownloadUrl',
    roles: ['OWNER', 'MANAGER', 'PRINT_OPERATOR'],
    source: `{ designDownloadUrl(uploadId: "${UNKNOWN_ID}") { url } }`,
  },
  {
    field: 'Mutation.requestImageUpload',
    roles: ['OWNER', 'MANAGER'],
    // Invalid on purpose (size 0): allowed roles get BAD_USER_INPUT, nothing is created.
    source:
      'mutation { requestImageUpload(input: { purpose: PRODUCT_PHOTO, contentType: "image/png", size: 0, fileName: "a.png" }) { uploadId } }',
  },
  {
    field: 'Mutation.completeImageUpload',
    roles: ['OWNER', 'MANAGER'],
    source: `mutation { completeImageUpload(uploadId: "${UNKNOWN_ID}") { id } }`,
  },
  {
    field: 'Mutation.requestDesignUpload',
    roles: [],
    source:
      'mutation { requestDesignUpload(input: { contentType: "text/html", size: 10, fileName: "a.html" }) { uploadId } }',
  },
  {
    field: 'Mutation.completeDesignUpload',
    roles: [],
    source: `mutation { completeDesignUpload(uploadId: "${UNKNOWN_ID}", uploadKey: "x") { id } }`,
  },
  {
    field: 'Query.auditLog',
    roles: ['OWNER', 'MANAGER'],
    source: '{ auditLog { edges { node { action actor { id } } } } }',
  },
];

let schema: GraphQLSchema;
const people = new Map<StaffRole, StaffPrincipal>();

beforeAll(async () => {
  await connectTestDb();
  schema = buildSchema();
  for (const role of ALL) {
    const s = await insertStaff(role);
    people.set(role, principal(role, { id: s._id.toString() }));
  }
});
afterAll(disconnectTestDb);

async function codeFor(source: string, staff: StaffPrincipal | null): Promise<unknown> {
  const result = await graphql({ schema, source, contextValue: testContext(staff) });
  return result.errors?.[0]?.extensions.code;
}

const ACCESS_CODES = ['UNAUTHENTICATED', 'FORBIDDEN', 'PASSWORD_CHANGE_REQUIRED'];

describe.each(OPERATIONS)('$field', ({ roles, source }) => {
  if (roles.length === 0) {
    it('is public: works without login', async () => {
      expect(ACCESS_CODES).not.toContain(await codeFor(source, null));
    });
    return;
  }

  it('anonymous: UNAUTHENTICATED', async () => {
    expect(await codeFor(source, null)).toBe('UNAUTHENTICATED');
  });

  it.each(ALL)('as %s', async (role) => {
    const code = await codeFor(source, people.get(role)!);
    if (role === 'OWNER' || roles.includes(role)) {
      expect(ACCESS_CODES).not.toContain(code);
    } else {
      expect(code).toBe('FORBIDDEN');
    }
  });
});

it('lists every Query and Mutation field', () => {
  const fields = [schema.getQueryType(), schema.getMutationType()]
    .filter((t) => t != null)
    .flatMap((t) => Object.keys(t.getFields()).map((f) => `${t.name}.${f}`))
    .sort();
  expect(OPERATIONS.map((o) => o.field).sort()).toEqual(fields);
});
