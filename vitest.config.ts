import { createRequire } from 'node:module';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);

export default defineConfig({
  resolve: {
    // graphql 17 ships a separate "development" build. Vite would pick it for our code while
    // libraries in node_modules load the normal build, giving two graphql copies ("another realm").
    // Point our code at the same file Node resolves.
    alias: { graphql: require.resolve('graphql') },
  },
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    globalSetup: ['test/setup/mongo.ts'],
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      // Each test file connects to its own database on the in-memory replica set (see test/helpers/db.ts).
      MONGODB_URI: 'mongodb://127.0.0.1:1/unused_test',
      JWT_ACCESS_SECRET: 'test-only-jwt-secret-0123456789abcdef',
      BCRYPT_COST: '4',
      // Tests talk plain HTTP; the production defaults (none + secure) are covered in cookies.test.ts.
      COOKIE_SAMESITE: 'lax',
      COOKIE_SECURE: 'false',
    },
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
