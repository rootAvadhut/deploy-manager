import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

/** Real deployments to a throwaway server. The workflow "Real tests" prepares it and starts them. */
export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared') } },
  test: {
    include: ['tests/e2e/**/*.e2e.ts'], environment: 'node', testTimeout: 600_000, hookTimeout: 120_000, disableConsoleIntercept: true,
    reporters: ['default', 'github-actions', ['json', { outputFile: 'dist/e2e.json' }]]
  }
})
