import request from 'supertest';
import type { Express } from 'express';

export interface GraphQLResponse<T = Record<string, unknown>> {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: { data?: T | null; errors?: { message: string; extensions?: Record<string, unknown> }[] };
}

export interface GqlOptions {
  /** Access token for `Authorization: Bearer`. */
  token?: string | null;
  /** Raw refresh token, sent as the pmt_rt cookie. */
  refreshToken?: string | null;
}

export async function gql<T = Record<string, unknown>>(
  app: Express,
  query: string,
  variables?: Record<string, unknown>,
  options: GqlOptions = {},
): Promise<GraphQLResponse<T>> {
  let req = request(app)
    .post('/graphql')
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json');
  if (options.token) req = req.set('Authorization', `Bearer ${options.token}`);
  if (options.refreshToken) req = req.set('Cookie', `pmt_rt=${options.refreshToken}`);
  const res = await req.send({ query, variables });
  return {
    status: res.status,
    headers: res.headers,
    body: res.body as GraphQLResponse<T>['body'],
  };
}

export const errorCode = (res: GraphQLResponse<unknown>): unknown =>
  res.body.errors?.[0]?.extensions?.code;

/** The per-field messages of a BAD_USER_INPUT error (thrown by a service or returned by GraphQL). */
export function fieldsOf(err: unknown): Record<string, string> {
  const e = err as {
    extensions?: { details?: { fields?: Record<string, string> } };
    details?: { fields?: Record<string, string> };
  };
  return e.extensions?.details?.fields ?? e.details?.fields ?? {};
}
