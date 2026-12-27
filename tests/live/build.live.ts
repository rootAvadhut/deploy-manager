import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { inspectArtifact, sha256File } from '../../src/main/core/artifact'
import { inspectProject } from '../../src/main/core/discovery'
import { RunManager } from '../../src/main/core/runs'
import { openDatabase } from '../../src/main/db/database'
import { Store } from '../../src/main/db/store'

/**
 * Real Maven builds through the same code the app uses. They clean and write inside the project,
 * so name throwaway clones, never your working copy:
 *   LIVE_BUILDS="C:\clones\acme|lead-service,auth-service;C:\clones\globex-api|"
 */
const targets = (process.env['LIVE_BUILDS'] ?? '').split(';').filter(Boolean).map((item) => { const [path = '', module = ''] = item.split('|'); return { path, module } })

describe.skipIf(targets.length === 0)('Real Maven builds', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'deploy-manager-live-'))
  const store = new Store(openDatabase(join(dataDir, 'live.db')))
  const runs = new RunManager({ store, dataDir, secretFor: () => null, emit: () => undefined })

  it.concurrent.each(targets)('$path $module', async ({ path, module }) => {
    const project = store.saveProject(await inspectProject(path))
    const { id } = await runs.start({ build: { projectId: project.id, modulePaths: module.split(','), action: 'CLEAN_PACKAGE', customArgs: '', skipTests: true, mavenProfiles: [] }, profileIds: [], confirmation: null })
    const state = () => runs.list().find((run) => run.id === id)!
    await expect.poll(() => state().status, { timeout: 580_000, interval: 500 }).not.toBe('RUNNING')
    const run = state()
    const log = runs.log(id).map((line) => line.text)
    if (run.status !== 'SUCCESS') console.log([`FAILED ${path}: ${run.error}`, `hint: ${run.hint}`, ...log.slice(-40)].join('\n'))
    expect(run.status).toBe('SUCCESS')
    for (const id of run.buildIds) {
    const build = store.build(id)
    const facts = await inspectArtifact(build.artifactPath!)
    console.log([`${path} ${module}`, ...log.filter((line) => line.startsWith('Found ')), `chosen: ${build.artifactPath}`, `runnable=${facts.runnable} main=${facts.startClass} spring profile=${facts.bakedProfile} sha256=${build.artifactSha256}`, `took ${run.steps.map((step) => `${step.key}:${step.detail}`).join(' ')}`].join('\n'))
    expect(facts.runnable).toBe(true)
    expect(existsSync(build.artifactPath!)).toBe(true)
    expect(await sha256File(build.artifactPath!)).toBe(build.artifactSha256)
    expect(readFileSync(runs.logPath('build', build.id), 'utf8')).toContain('BUILD SUCCESS')
    }
  })
})
