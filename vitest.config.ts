import { createRequire } from 'node:module';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);

export default defineConfig(({ mode }) => ({
  resolve: {
    // graphql 17 ships a separate "development" build. Vite would pick it for our code while
    // libraries in node_modules load the normal build, giving two graphql copies ("another realm").
    // Point our code at the same file Node resolves.
    alias: { graphql: require.resolve('graphql') },
  },
  test: {
    // `yarn test:load` (vitest --mode load) runs only the load tests.
    include:
      mode === 'load' ? ['test/load/**/*.load.ts'] : ['src/**/*.test.ts', 'test/**/*.test.ts'],
    globalSetup: ['test/setup/mongo.ts'],
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      // Each test file connects to its own database on the in-memory replica set (see test/helpers/db.ts).
      MONGODB_URI: 'mongodb://127.0.0.1:1/unused_test',
      JWT_ACCESS_SECRET: 'test-only-jwt-secret-0123456789abcdef',
      BCRYPT_COST: '4',
      OTP_SECRET: 'test-only-otp-secret-0123456789abcdef',
      MOCK_PAYMENT_WEBHOOK_SECRET: 'test-only-mock-payment-secret-0123456789',
      // Tests talk plain HTTP; the production defaults (none + secure) are covered in cookies.test.ts.
      COOKIE_SAMESITE: 'lax',
      COOKIE_SECURE: 'false',
      // Each test file points storage at its own temp folder (test/helpers/storage.ts).
      STORAGE_DRIVER: 'local',
      LOCAL_STORAGE_DIR: '.storage-test-unused',
      // `yarn test:s3` (vitest --mode s3): run the S3 adapter test against the local SeaweedFS.
      ...(mode === 's3' ? { S3_TEST_ENDPOINT: 'http://localhost:8333' } : {}),
      // The load test gives every buyer its own IP through X-Forwarded-For.
      ...(mode === 'load' ? { TRUST_PROXY: '1' } : {}),
    },
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
}));
