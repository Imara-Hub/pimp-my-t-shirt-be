import request from 'supertest';
import type { Express } from 'express';

export interface GraphQLResponse<T = Record<string, unknown>> {
  status: number;
  body: { data?: T | null; errors?: { message: string; extensions?: Record<string, unknown> }[] };
}

export async function gql<T = Record<string, unknown>>(
  app: Express,
  query: string,
  variables?: Record<string, unknown>,
): Promise<GraphQLResponse<T>> {
  const res = await request(app)
    .post('/graphql')
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json')
    .send({ query, variables });
  return { status: res.status, body: res.body as GraphQLResponse<T>['body'] };
}
