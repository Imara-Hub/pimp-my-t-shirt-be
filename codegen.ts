import type { CodegenConfig } from '@graphql-codegen/cli';

const config: CodegenConfig = {
  schema: ['src/graphql/base.graphql', 'src/modules/**/schema.graphql'],
  generates: {
    'src/graphql/generated/resolvers-types.ts': {
      plugins: ['typescript', 'typescript-resolvers'],
      config: {
        contextType: '../context.js#GraphQLContext',
        useTypeImports: true,
        useIndexSignature: true,
        enumsAsTypes: true,
        scalars: { DateTime: 'Date' },
        mappers: {
          Staff: '../../modules/staff/model.js#StaffRecord',
        },
      },
    },
  },
};

export default config;
