import { graphql, type GraphQLSchema } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { IResolvers } from '@graphql-tools/utils';
import { baseResolvers } from '../src/graphql/base.resolvers.js';
import type { GraphQLContext, StaffPrincipal } from '../src/graphql/context.js';
import { principal, testContext } from './helpers/context.js';
import { UnguardedFieldError } from '../src/graphql/guards.js';
import { buildSchema, loadTypeDefs } from '../src/graphql/schema.js';

function schemaWith(sdl: string, resolvers: IResolvers = {}): GraphQLSchema {
  return buildSchema({
    typeDefs: [...loadTypeDefs(), sdl],
    resolvers: [baseResolvers as IResolvers, resolvers],
  });
}

async function run(
  schema: GraphQLSchema,
  source: string,
  staff: StaffPrincipal | null,
  authError: GraphQLContext['authError'] = null,
) {
  return graphql({ schema, source, contextValue: testContext(staff, authError) });
}

const codeOf = (r: Awaited<ReturnType<typeof run>>) => r.errors?.[0]?.extensions.code;

describe('schema guard check (default deny)', () => {
  it('the real application schema builds: every root field is guarded', () => {
    expect(() => buildSchema()).not.toThrow();
  });

  it('refuses a Query field with neither @public nor @staff', () => {
    expect(() => schemaWith('extend type Query { leak: String }')).toThrow(UnguardedFieldError);
    expect(() => schemaWith('extend type Query { leak: String }')).toThrow(
      /Query\.leak has neither/,
    );
  });

  it('refuses a Mutation field with neither directive', () => {
    expect(() => schemaWith('type Mutation { doIt: Boolean }')).toThrow(
      /Mutation\.doIt has neither/,
    );
  });

  it('refuses a field with both directives', () => {
    expect(() =>
      schemaWith('extend type Query { both: String @public @staff(roles: [MANAGER]) }'),
    ).toThrow(/Query\.both has both/);
  });

  it('refuses @staff with an empty role list', () => {
    expect(() => schemaWith('extend type Query { none: String @staff(roles: []) }')).toThrow(
      /Query\.none has @staff with no roles/,
    );
  });

  it('does not require directives on non-root fields', () => {
    expect(() =>
      schemaWith('type Thing { name: String } extend type Query { thing: Thing @public }'),
    ).not.toThrow();
  });
});

describe('@staff guard at runtime', () => {
  const schema = schemaWith(
    `
    type GuardedItem { name: String!, cost: Int @staff(roles: [MANAGER]) }
    extend type Query {
      managerOnly: String @staff(roles: [MANAGER])
      ordersDesk: String @staff(roles: [ORDER_STAFF, MANAGER])
      profile: String @staff(roles: [MANAGER], allowPendingPasswordChange: true)
      guardedItem: GuardedItem @public
    }
    `,
    {
      Query: {
        managerOnly: () => 'secret',
        ordersDesk: () => 'orders',
        profile: () => 'me',
        guardedItem: () => ({ name: 'Tee', cost: 5000 }),
      },
    },
  );

  const owner = principal('OWNER');
  const manager = principal('MANAGER');
  const orderStaff = principal('ORDER_STAFF');
  const printer = principal('PRINT_OPERATOR');
  const pendingManager = principal('MANAGER', { mustChangePassword: true });

  it('UNAUTHENTICATED without a logged-in staff member, and no data', async () => {
    const r = await run(schema, '{ managerOnly }', null);
    expect(codeOf(r)).toBe('UNAUTHENTICATED');
    expect(r.data?.managerOnly ?? null).toBeNull();
  });

  it('FORBIDDEN for a role not in the list', async () => {
    expect(codeOf(await run(schema, '{ managerOnly }', orderStaff))).toBe('FORBIDDEN');
    expect(codeOf(await run(schema, '{ ordersDesk }', printer))).toBe('FORBIDDEN');
  });

  it('allows a listed role', async () => {
    expect((await run(schema, '{ managerOnly }', manager)).data).toEqual({ managerOnly: 'secret' });
    expect((await run(schema, '{ ordersDesk }', orderStaff)).data).toEqual({
      ordersDesk: 'orders',
    });
  });

  it('always allows OWNER', async () => {
    expect((await run(schema, '{ managerOnly }', owner)).data).toEqual({ managerOnly: 'secret' });
  });

  it('hides a staff-only field inside a public type from the public', async () => {
    const anon = await run(schema, '{ guardedItem { name cost } }', null);
    expect(codeOf(anon)).toBe('UNAUTHENTICATED');
    expect(anon.data).toEqual({ guardedItem: { name: 'Tee', cost: null } });

    const staff = await run(schema, '{ guardedItem { name cost } }', manager);
    expect(staff.data).toEqual({ guardedItem: { name: 'Tee', cost: 5000 } });
  });

  it('TOKEN_EXPIRED when the access token has expired', async () => {
    expect(codeOf(await run(schema, '{ managerOnly }', null, 'TOKEN_EXPIRED'))).toBe(
      'TOKEN_EXPIRED',
    );
  });

  it('UNAUTHENTICATED (not TOKEN_EXPIRED) for an invalid token', async () => {
    expect(codeOf(await run(schema, '{ managerOnly }', null, 'INVALID_TOKEN'))).toBe(
      'UNAUTHENTICATED',
    );
  });

  it('PASSWORD_CHANGE_REQUIRED while a temporary password is pending', async () => {
    expect(codeOf(await run(schema, '{ managerOnly }', pendingManager))).toBe(
      'PASSWORD_CHANGE_REQUIRED',
    );
  });

  it('allowPendingPasswordChange fields still work with a pending password', async () => {
    expect((await run(schema, '{ profile }', pendingManager)).data).toEqual({ profile: 'me' });
  });

  it('a wrong role is FORBIDDEN even with a pending password', async () => {
    expect(
      codeOf(
        await run(
          schema,
          '{ managerOnly }',
          principal('PRINT_OPERATOR', { mustChangePassword: true }),
        ),
      ),
    ).toBe('FORBIDDEN');
  });

  it('public fields work without login', async () => {
    const r = await run(schema, '{ guardedItem { name } }', null);
    expect(r.errors).toBeUndefined();
  });
});
