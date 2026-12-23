import { graphql, type GraphQLSchema } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { IResolvers } from '@graphql-tools/utils';
import { baseResolvers } from '../src/graphql/base.resolvers.js';
import type { GraphQLContext, StaffPrincipal } from '../src/graphql/context.js';
import { UnguardedFieldError } from '../src/graphql/guards.js';
import { buildSchema, loadTypeDefs } from '../src/graphql/schema.js';
import { logger } from '../src/lib/logger.js';

function schemaWith(sdl: string, resolvers: IResolvers = {}): GraphQLSchema {
  return buildSchema({
    typeDefs: [...loadTypeDefs(), sdl],
    resolvers: [baseResolvers as IResolvers, resolvers],
  });
}

function ctx(staff: StaffPrincipal | null): GraphQLContext {
  return { requestId: 'test-request', log: logger, staff };
}

async function run(schema: GraphQLSchema, source: string, staff: StaffPrincipal | null) {
  return graphql({ schema, source, contextValue: ctx(staff) });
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
    type Product { name: String!, cost: Int @staff(roles: [MANAGER]) }
    extend type Query {
      managerOnly: String @staff(roles: [MANAGER])
      ordersDesk: String @staff(roles: [ORDER_STAFF, MANAGER])
      product: Product @public
    }
    `,
    {
      Query: {
        managerOnly: () => 'secret',
        ordersDesk: () => 'orders',
        product: () => ({ name: 'Tee', cost: 5000 }),
      },
    },
  );

  const owner: StaffPrincipal = { id: 'o', role: 'OWNER' };
  const manager: StaffPrincipal = { id: 'm', role: 'MANAGER' };
  const orderStaff: StaffPrincipal = { id: 's', role: 'ORDER_STAFF' };
  const printer: StaffPrincipal = { id: 'p', role: 'PRINT_OPERATOR' };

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
    const anon = await run(schema, '{ product { name cost } }', null);
    expect(codeOf(anon)).toBe('UNAUTHENTICATED');
    expect(anon.data).toEqual({ product: { name: 'Tee', cost: null } });

    const staff = await run(schema, '{ product { name cost } }', manager);
    expect(staff.data).toEqual({ product: { name: 'Tee', cost: 5000 } });
  });

  it('public fields work without login', async () => {
    const r = await run(schema, '{ product { name } }', null);
    expect(r.errors).toBeUndefined();
  });
});
