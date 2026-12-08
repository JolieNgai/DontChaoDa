import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['api/**/*.test.js', 'scripts/**/*.test.js'],
    testTimeout: 15_000,
    // API tests share one emulator; run files serially so clearAccounts() in one file
    // cannot wipe users another file is still using.
    fileParallelism: false,
    reporters: process.env.CI ? ['default', 'junit'] : ['default'],
    outputFile: { junit: 'reports/vitest-junit.xml' },
    coverage: {
      provider: 'v8',
      include: ['scripts/**/*.mjs', 'api/**/*.js'],
      exclude: ['**/*.test.js'],
      reporter: ['text', 'lcov'],
      reportsDirectory: 'reports/coverage',
    },
  },
});
