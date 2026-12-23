import { defaultFieldResolver, type GraphQLFieldConfig, type GraphQLSchema } from 'graphql';
import { getDirective, MapperKind, mapSchema } from '@graphql-tools/utils';
import { AppError } from './errors.js';
import { ErrorCode } from '../shared/error-codes.js';
import { StaffRole } from '../shared/roles.js';
import type { GraphQLContext } from './context.js';

export class UnguardedFieldError extends Error {
  override name = 'UnguardedFieldError';
}

/** Throws unless the caller is logged-in staff with one of `roles`. OWNER always passes. */
export function assertStaff(ctx: GraphQLContext, roles: readonly StaffRole[]): void {
  if (!ctx.staff) throw new AppError(ErrorCode.UNAUTHENTICATED, 'Login required');
  if (ctx.staff.role !== StaffRole.OWNER && !roles.includes(ctx.staff.role)) {
    throw new AppError(ErrorCode.FORBIDDEN, 'Your role cannot do this');
  }
}

/**
 * Applies @public / @staff (rule 10, default deny):
 * - every Query, Mutation and Subscription field must have exactly one of them, or this throws;
 * - every field with @staff gets its resolver wrapped by `assertStaff`.
 */
export function applyGuards(schema: GraphQLSchema): GraphQLSchema {
  const rootTypes = new Set(
    [schema.getQueryType(), schema.getMutationType(), schema.getSubscriptionType()]
      .filter((t) => t != null)
      .map((t) => t.name),
  );
  const problems: string[] = [];

  const guarded = mapSchema(schema, {
    [MapperKind.OBJECT_FIELD]: (
      field: GraphQLFieldConfig<unknown, GraphQLContext>,
      fieldName: string,
      typeName: string,
    ) => {
      const isPublic = getDirective(schema, field, 'public')?.[0] !== undefined;
      const staff = getDirective(schema, field, 'staff')?.[0] as { roles: StaffRole[] } | undefined;
      const where = `${typeName}.${fieldName}`;

      if (isPublic && staff) {
        problems.push(`${where} has both @public and @staff`);
        return field;
      }
      if (rootTypes.has(typeName) && !isPublic && !staff) {
        problems.push(`${where} has neither @public nor @staff`);
        return field;
      }
      if (!staff) return field;
      if (staff.roles.length === 0) {
        problems.push(`${where} has @staff with no roles`);
        return field;
      }
      return wrapWithStaffGuard(field, staff.roles);
    },
  });

  if (problems.length > 0) {
    throw new UnguardedFieldError(
      `Schema access rules are incomplete:\n  - ${problems.join('\n  - ')}`,
    );
  }
  return guarded;
}

function wrapWithStaffGuard(
  field: GraphQLFieldConfig<unknown, GraphQLContext>,
  roles: readonly StaffRole[],
): GraphQLFieldConfig<unknown, GraphQLContext> {
  const resolve = field.resolve ?? defaultFieldResolver;
  const subscribe = field.subscribe;
  return {
    ...field,
    resolve: (source, args, ctx, info) => {
      assertStaff(ctx, roles);
      return resolve(source, args, ctx, info);
    },
    ...(subscribe
      ? {
          subscribe: (source, args, ctx, info) => {
            assertStaff(ctx, roles);
            return subscribe(source, args, ctx, info);
          },
        }
      : {}),
  };
}
