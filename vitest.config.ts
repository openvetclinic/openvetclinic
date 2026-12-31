import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      include: ['shared/**/*.ts', 'server/**/*.ts', 'web/**/*.{ts,tsx}'],
      exclude: ['**/*.d.ts', 'server/main.ts', 'server/run-reminders.ts'],
      reporter: 'text',
      thresholds: { lines: 90, statements: 90 },
    },
  },
});
