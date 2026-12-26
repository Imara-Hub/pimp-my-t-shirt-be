import type { GraphQLContext } from '../../graphql/context.js';
import { AppError } from '../../graphql/errors.js';
import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { actorFrom, requireStaff } from '../../graphql/require-staff.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { StaffModel, type StaffRecord } from '../staff/model.js';
import { ownerSignUpOpen } from '../staff/seed.js';
import * as authService from './service.js';

const meta = (ctx: GraphQLContext): authService.ClientMeta => ({
  ip: ctx.http.ip,
  userAgent: ctx.http.userAgent,
});

/** Puts the refresh token in the cookie and returns only what the body may contain. */
function respond(ctx: GraphQLContext, issued: authService.IssuedSession) {
  ctx.http.setRefreshCookie(issued.refreshToken, issued.refreshTokenExpiresAt);
  return {
    accessToken: issued.accessToken,
    accessTokenExpiresAt: issued.accessTokenExpiresAt,
    staff: issued.staff,
  };
}

export const authResolvers: Resolvers = {
  Query: {
    ownerSignUpOpen: () => ownerSignUpOpen(),
    me: async (_parent, _args, ctx) => {
      const staff = await StaffModel.findById(requireStaff(ctx).id).lean<StaffRecord>();
      if (!staff) throw new AppError(ErrorCode.UNAUTHENTICATED, 'Login required');
      return staff;
    },
  },
  Mutation: {
    signUpOwner: async (_parent, { input }, ctx) =>
      respond(ctx, await authService.signUpOwner(input, meta(ctx))),
    login: async (_parent, { input }, ctx) =>
      respond(ctx, await authService.login(input, meta(ctx))),
    refreshSession: async (_parent, _args, ctx) => {
      try {
        return respond(ctx, await authService.refresh(ctx.http.refreshToken, meta(ctx)));
      } catch (err) {
        // A dead refresh token should not stay in the browser.
        ctx.http.clearRefreshCookie();
        throw err;
      }
    },
    logout: async (_parent, _args, ctx) => {
      await authService.logout(ctx.http.refreshToken);
      ctx.http.clearRefreshCookie();
      return true;
    },
    changePassword: async (_parent, { input }, ctx) =>
      respond(ctx, await authService.changePassword(actorFrom(ctx), input, meta(ctx))),
  },
};
