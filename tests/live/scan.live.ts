import { describe, expect, it } from 'vitest'
import { findProjectRoots, inspectProject } from '../../src/main/core/discovery'

const root = process.env['LIVE_ROOT'] ?? 'D:\\'

describe(`Scan of ${root} (read-only)`, () => {
  it('finds real projects and reads each one', async () => {
    const started = Date.now()
    const paths = await findProjectRoots(root, 3)
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    const projects = await Promise.all(paths.map(async (path) => { try { return await inspectProject(path) } catch (error) { return { path, error: String(error) } } }))
    console.log(`${paths.length} projects, folder walk ${seconds}s, total ${((Date.now() - started) / 1000).toFixed(1)}s`)
    for (const project of projects) {
      if ('error' in project) { console.log(`FAILED ${project.path}: ${project.error}`); continue }
      console.log(`${project.path} [${project.buildTool}] branch=${project.git?.branch ?? '-'} dirty=${project.git?.dirtyFiles ?? '-'} profiles=${project.profiles.join(',') || '-'} compose=${project.composeServices.length}`)
      for (const module of project.modules.filter((item) => item.deployable)) console.log(`   ${module.path || '(root)'} java=${module.javaVersion} port=${module.port} health=${module.healthPath} file=${module.expectedArtifact?.slice(project.path.length)}`)
    }
    expect(paths.length).toBeGreaterThan(0)
    expect(projects.filter((project) => 'error' in project)).toEqual([])
  })
})
