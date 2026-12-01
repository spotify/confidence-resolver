import { defineConfig } from 'vitest/config';

// End-to-end tests: `make test-e2e`, with the e2e credential. See e2e/global-setup.ts.
export default defineConfig({
  test: {
    include: ['e2e/**/*.e2e.test.ts'],
    globalSetup: ['e2e/global-setup.ts'],
    testTimeout: 15_000,
  },
});
