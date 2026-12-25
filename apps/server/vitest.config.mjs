import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    globalSetup: ['src/testing/generate-initial-region.ts'],
    setupFiles: ['src/testing/load-initial-region.ts'],
  },
});
