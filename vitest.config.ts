import { defineConfig } from 'vitest/config';

const FULL = { lines: 100, functions: 100, branches: 100, statements: 100 };

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // SPEC §15.1 coverage gates.
      thresholds: {
        lines: 85,
        'src/logging/redact.ts': FULL,
        'src/validation/**': FULL,
        'src/permissions/**': FULL,
      },
    },
  },
});
