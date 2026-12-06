import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['test/setup/isolated-home.ts'],
    sequence: { concurrent: false },

    // 60s absorbs the slowest Windows DPAPI subprocess runs; a timed-out test's
    // in-flight fetch mock would otherwise leak into the next test.
    testTimeout: 60_000,

    // Subprocess-bound, so capping workers adds no measurable time and avoids contention.
    maxWorkers: 4,
    minWorkers: 1,
  },
})
