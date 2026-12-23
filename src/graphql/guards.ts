import { defaultFieldResolver, type GraphQLFieldConfig, type GraphQLSchema } from 'graphql';
import { getDirective, MapperKind, mapSchema } from '@graphql-tools/utils';
import { AppError } from './errors.js';
import { ErrorCode } from '../shared/error-codes.js';
import { StaffRole } from '../shared/roles.js';
import type { GraphQLContext } from './context.js';

export class UnguardedFieldError extends Error {
  override name = 'UnguardedFieldError';
}

export interface StaffRule {
  roles: readonly StaffRole[];
  allowPendingPasswordChange?: boolean;
}

/**
 * Throws unless the caller is logged-in staff with one of `roles` (OWNER always passes), and has
 * replaced their temporary password unless the field allows it.
 */
export function assertStaff(ctx: GraphQLContext, rule: StaffRule): void {
  if (!ctx.staff) {
    if (ctx.authError === 'TOKEN_EXPIRED') {
      throw new AppError(ErrorCode.TOKEN_EXPIRED, 'Session expired, refresh it');
    }
    throw new AppError(ErrorCode.UNAUTHENTICATED, 'Login required');
  }
  if (ctx.staff.role !== StaffRole.OWNER && !rule.roles.includes(ctx.staff.role)) {
    throw new AppError(ErrorCode.FORBIDDEN, 'Your role cannot do this');
  }
  if (ctx.staff.mustChangePassword && !rule.allowPendingPasswordChange) {
    throw new AppError(ErrorCode.PASSWORD_CHANGE_REQUIRED, 'Change your temporary password first');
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
      const staff = getDirective(schema, field, 'staff')?.[0] as StaffRule | undefined;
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
      return wrapWithStaffGuard(field, staff);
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
  rule: StaffRule,
): GraphQLFieldConfig<unknown, GraphQLContext> {
  const resolve = field.resolve ?? defaultFieldResolver;
  const subscribe = field.subscribe;
  return {
    ...field,
    resolve: (source, args, ctx, info) => {
      assertStaff(ctx, rule);
      return resolve(source, args, ctx, info);
    },
    ...(subscribe
      ? {
          subscribe: (source, args, ctx, info) => {
            assertStaff(ctx, rule);
            return subscribe(source, args, ctx, info);
          },
        }
      : {}),
  };
}
