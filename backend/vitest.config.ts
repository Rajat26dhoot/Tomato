import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 60000,
    hookTimeout: 30000,
    env: {
      NODE_ENV: 'test',
      ENABLE_EVAL_HOOKS: 'true',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      OFFER_TIMEOUT_MS: '2500',
      RIDER_OFFLINE_MS: '60000',
      SWEEPER_INTERVAL_MS: '1000',
    },
    sequence: {
      concurrent: false,
    },
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
  },
});
