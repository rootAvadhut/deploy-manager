import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

/** Runs against real projects on this PC. Set LIVE_ROOT to the folder that holds them. */
export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared') } },
  test: { include: ['tests/live/**/*.live.ts'], environment: 'node', testTimeout: 600_000, disableConsoleIntercept: true }
})
