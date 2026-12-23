import type { StaffActor } from '../../src/graphql/require-staff.js';
import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { hashPassword } from '../../src/lib/password.js';
import { StaffModel, toStaffRecord, type StaffRecord } from '../../src/modules/staff/model.js';
import type { StaffRole, StaffStatus } from '../../src/shared/roles.js';
import { gql, type GraphQLResponse } from './graphql.js';

export const TEST_PASSWORD = 'Correct-Horse-42';

export const uniqueEmail = (label = 'staff') => `${label}-${randomUUID().slice(0, 8)}@example.com`;

/** Inserts a staff member directly (bypasses the API) with TEST_PASSWORD unless given. */
export async function insertStaff(
  role: StaffRole,
  options: {
    password?: string;
    status?: StaffStatus;
    mustChangePassword?: boolean;
    email?: string;
  } = {},
): Promise<StaffRecord> {
  const [doc] = await StaffModel.create([
    {
      email: options.email ?? uniqueEmail(role.toLowerCase()),
      name: `Test ${role}`,
      role,
      status: options.status ?? 'ACTIVE',
      mustChangePassword: options.mustChangePassword ?? false,
      passwordHash: await hashPassword(options.password ?? TEST_PASSWORD),
    },
  ]);
  return toStaffRecord(doc!);
}

/** Reads the raw pmt_rt value from a Set-Cookie header ('' when it was cleared). */
export function refreshCookieFrom(res: GraphQLResponse<unknown>): string | null {
  const header = res.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  const cookie = list.find((c) => c.startsWith('pmt_rt='));
  return cookie ? decodeURIComponent(cookie.slice('pmt_rt='.length).split(';')[0] ?? '') : null;
}

export function setCookieHeader(res: GraphQLResponse<unknown>): string | undefined {
  const header = res.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  return list.find((c) => c.startsWith('pmt_rt='));
}

export const LOGIN = `mutation Login($input: LoginInput!) {
  login(input: $input) { accessToken accessTokenExpiresAt staff { id email role mustChangePassword } }
}`;
export const REFRESH = `mutation { refreshSession { accessToken staff { id } } }`;
export const LOGOUT = `mutation { logout }`;
export const ME = `{ me { id email role status mustChangePassword } }`;
export const CHANGE_PASSWORD = `mutation Change($input: ChangePasswordInput!) {
  changePassword(input: $input) { accessToken staff { id mustChangePassword } }
}`;

export interface LoggedIn {
  accessToken: string;
  refreshToken: string;
  res: GraphQLResponse<{ login: { accessToken: string } }>;
}

export async function loginAs(
  app: Express,
  email: string,
  password = TEST_PASSWORD,
): Promise<LoggedIn> {
  const res = await gql<{ login: { accessToken: string } }>(app, LOGIN, {
    input: { email, password },
  });
  if (!res.body.data?.login) {
    throw new Error(`login failed: ${JSON.stringify(res.body.errors)}`);
  }
  return {
    accessToken: res.body.data.login.accessToken,
    refreshToken: refreshCookieFrom(res)!,
    res,
  };
}

/** A staff record as the actor of a service call (what resolvers build from the request). */
export function actorOf(staff: { _id: { toString(): string }; role: StaffRole }): StaffActor {
  return { type: 'STAFF', staffId: staff._id.toString(), role: staff.role, requestId: null };
}
