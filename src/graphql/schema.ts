import { join } from 'node:path';
import type { GraphQLSchema } from 'graphql';
import { loadFilesSync } from '@graphql-tools/load-files';
import { mergeResolvers, mergeTypeDefs } from '@graphql-tools/merge';
import { makeExecutableSchema } from '@graphql-tools/schema';
import type { IResolvers } from '@graphql-tools/utils';
import { applyGuards } from './guards.js';
import { scalarResolvers } from './scalars.js';
import { baseResolvers } from './base.resolvers.js';
import { getEnv } from '../config/env.js';
import { devModuleResolvers, moduleResolvers } from '../modules/index.js';

const here = import.meta.dirname;
// Globs need forward slashes, also on Windows.
const toGlob = (p: string) => p.replaceAll('\\', '/');

/** Development-only operations (`dev.graphql`) are left out when NODE_ENV is production. */
export const includeDevOperations = (): boolean => getEnv().NODE_ENV !== 'production';

export function loadTypeDefs(includeDev = includeDevOperations()): string[] {
  return loadFilesSync<string>(
    [
      toGlob(join(here, 'base.graphql')),
      toGlob(join(here, '..', 'modules', '**', 'schema.graphql')),
      ...(includeDev ? [toGlob(join(here, '..', 'modules', '**', 'dev.graphql'))] : []),
    ],
    { extensions: ['graphql'] },
  );
}

/** Builds the executable schema with access guards applied. Throws if any root field is unguarded. */
export function buildSchema(
  options: { typeDefs?: string[]; resolvers?: IResolvers[]; includeDev?: boolean } = {},
): GraphQLSchema {
  const includeDev = options.includeDev ?? includeDevOperations();
  const typeDefs = mergeTypeDefs(options.typeDefs ?? loadTypeDefs(includeDev));
  const resolvers = mergeResolvers([
    scalarResolvers,
    ...(options.resolvers ?? [
      baseResolvers as IResolvers,
      ...(moduleResolvers as IResolvers[]),
      ...(includeDev ? (devModuleResolvers as IResolvers[]) : []),
    ]),
  ]);
  return applyGuards(makeExecutableSchema({ typeDefs, resolvers }));
}
