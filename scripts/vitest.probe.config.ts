import { defineConfig } from 'vitest/config'

/** Probe config: keeps the real ~/.dsh credentials by omitting isolated-home. */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['scripts/probes/**/*.probe.ts'],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    maxWorkers: 1,
  },
})
