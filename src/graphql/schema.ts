import { join } from 'node:path';
import type { GraphQLSchema } from 'graphql';
import { loadFilesSync } from '@graphql-tools/load-files';
import { mergeResolvers, mergeTypeDefs } from '@graphql-tools/merge';
import { makeExecutableSchema } from '@graphql-tools/schema';
import type { IResolvers } from '@graphql-tools/utils';
import { applyGuards } from './guards.js';
import { scalarResolvers } from './scalars.js';
import { baseResolvers } from './base.resolvers.js';
import { moduleResolvers } from '../modules/index.js';

const here = import.meta.dirname;
// Globs need forward slashes, also on Windows.
const toGlob = (p: string) => p.replaceAll('\\', '/');

export function loadTypeDefs(): string[] {
  return loadFilesSync<string>(
    [
      toGlob(join(here, 'base.graphql')),
      toGlob(join(here, '..', 'modules', '**', 'schema.graphql')),
    ],
    { extensions: ['graphql'] },
  );
}

/** Builds the executable schema with access guards applied. Throws if any root field is unguarded. */
export function buildSchema(
  options: { typeDefs?: string[]; resolvers?: IResolvers[] } = {},
): GraphQLSchema {
  const typeDefs = mergeTypeDefs(options.typeDefs ?? loadTypeDefs());
  const resolvers = mergeResolvers([
    scalarResolvers,
    ...(options.resolvers ?? [baseResolvers as IResolvers, ...(moduleResolvers as IResolvers[])]),
  ]);
  return applyGuards(makeExecutableSchema({ typeDefs, resolvers }));
}
