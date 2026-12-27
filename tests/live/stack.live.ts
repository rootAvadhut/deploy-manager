import { describe, expect, it } from 'vitest'
import type { DeploymentProfile, Server } from '@shared/types'
import { checkTarget, checkTargets } from '../../src/main/core/deploy'
import { judge, readLiveApp } from '../../src/main/core/compare'
import type { AppFile } from '../../src/main/core/artifact'
import { inspectContainers, listContainers, type ContainerFacts } from '../../src/main/core/docker'
import { HostKeyError, SshSession } from '../../src/main/core/ssh'
import { alreadyKnown, defaultKeyPath } from '../../src/main/core/sshHome'
import { readStack } from '../../src/main/core/stack'
import { followTomcat, httpCode, listWebApps, loadedWar, tomcatOf, watchTomcat } from '../../src/main/core/tomcat'
import { parseSshCommand } from '../../src/shared/sshCommand'
import { composeProfile } from '../helpers'

/**
 * Reads a real server with your normal SSH key. It only reads: nothing is uploaded, restarted or written.
 *   LIVE_SSH="ssh -p 2222 root@host"  LIVE_CLONES="D:\acme-api-backend;D:\globex-api-backend"
 */
const address = parseSshCommand(process.env['LIVE_SSH'] ?? '')
const clones = (process.env['LIVE_CLONES'] ?? '').split(';').filter(Boolean)

const server = { id: 1, name: 'live', ...address!, authMethod: 'KEY', privateKeyPath: defaultKeyPath(), environment: 'DEVELOPMENT', useSudo: false, hostFingerprint: null } as unknown as Server
async function login(): Promise<SshSession> {
  const refused = await SshSession.connect(server, null).catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(HostKeyError)
  const { fingerprint } = refused as HostKeyError
  expect(alreadyKnown(server.host, server.port, fingerprint)).toBe(true)
  return SshSession.connect({ ...server, hostFingerprint: fingerprint }, null)
}

describe.skipIf(!address)('Real server (read-only)', () => {
  it.concurrent.each(clones)('matches %s with the Docker stacks and checks every service', async (clone) => {
    const ssh = await login()
    const out: string[] = []
    try {
      const containers = await listContainers(ssh)
      const stacks = new Map(containers.filter((item) => item.composeProject && item.workingDir && item.configFiles.length > 0).map((item) => [item.composeProject!, item]))
      for (const [composeProject, item] of stacks) {
        const stack = { composeProject, composeDirectory: item.workingDir!, composeFiles: item.configFiles, composeEnvFiles: item.envFiles }
        const rows = await readStack(ssh, stack, clone)
        const matched = rows.filter((row) => row.modulePath !== null && !row.problem)
        out.push(`${clone} and ${composeProject}: ${matched.length} of ${rows.length} services match${matched.length === 0 ? `, for example: ${rows[0]?.problem}` : ''}`)
        const started = Date.now()
        const profiles: DeploymentProfile[] = matched.map((row) =>
          composeProfile({ ...stack, composeService: row.service, modulePath: row.modulePath!, remoteDirectory: row.remoteDirectory!, remoteFileName: row.remoteFileName!, healthType: row.hasHealthCheck ? 'DOCKER' : 'TCP' }))
        await checkTargets(profiles, server, ssh, 100 * 1024 * 1024, (profile, target) => {
          out.push(`   ${profile.composeService} -> ${target.live} in container ${target.pathInImage}, sha ${target.currentSha?.slice(0, 12)}, worked before ${target.workedBefore}${target.warnings.map((text) => ` WARNING ${text}`).join('')}`)
          expect(target.containers).toHaveLength(1)
          expect(target.currentSha).toMatch(/^[0-9a-f]{64}$/)
        })
        if (matched.length > 0) out.push(`   checked in ${Date.now() - started} ms`)
      }
    } finally { ssh.close(); console.log(out.join('\n')) }
  })
  it.concurrent('tells the same service of two products apart', async () => {
    const ssh = await login()
    const out: string[] = []
    try {
      const running = (await inspectContainers(ssh, (await listContainers(ssh)).map((item) => item.id))).filter((item) => item.running)
      const files = (await ssh.must(`ls -1 /root/*/*-service/*-service.jar /root/*/*-api-gateway/*-api-gateway.jar 2>/dev/null; true`, 'No files')).split('\n')
      const found = running.flatMap((container) => {
        const directory = container.labels['com.docker.compose.project.working_dir']
        const path = files.find((file) => file.startsWith(`${directory}/`) && file.endsWith(`/${container.name}.jar`))
        return path ? [{ container, path }] : []
      })
      // The server allows 10 commands at a time on one connection.
      const apps: { container: ContainerFacts; app: AppFile }[] = []
      for (let index = 0; index < found.length; index += 5) apps.push(...await Promise.all(found.slice(index, index + 5).map(async ({ container, path }) => ({ container, app: await readLiveApp(ssh, path) }))))
      for (const { container, app } of apps) {
        expect(judge(app.facts, app.facts, container.springProfiles)).toEqual({ problem: null, doubts: [] })
        const twins = apps.filter((other) => other.container.name !== container.name && other.app.facts.artifactId === app.facts.artifactId)
        for (const twin of twins) {
          const { problem, doubts } = judge(app.facts, twin.app.facts, container.springProfiles)
          out.push(`${twin.container.name} instead of ${container.name} (runs with ${container.springProfiles.join() || 'no profile'}): ${problem ? `REFUSED ${problem}` : `DOUBT ${doubts.join(' ')}`}`)
          expect(problem !== null || doubts.length > 0).toBe(true)
        }
      }
      expect(apps.length).toBeGreaterThan(0)
    } finally { ssh.close(); console.log(out.join('\n')) }
  })
  it.concurrent('finds the Tomcat apps and checks each one', async () => {
    const ssh = await login()
    try {
      const apps = await listWebApps(ssh)
      for (const item of apps) {
        const profile = composeProfile({ deploymentType: 'TOMCAT', healthType: 'TOMCAT', remoteDirectory: item.directory, remoteFileName: item.fileName, uploadDirectory: process.env['LIVE_UPLOADS'] ?? '/tmp', healthUrl: item.url })
        const target = await checkTarget({ profile, server }, ssh, 100 * 1024 * 1024)
        const watch = await watchTomcat(ssh, tomcatOf(profile))
        await followTomcat(ssh, tomcatOf(profile), watch, 0)
        console.log(`${target.live}: ${item.url} answers HTTP ${await httpCode(ssh, item.url!)}, work folder ${target.work}, log at byte ${watch.position}, client ${target.liveProfile}, loaded WAR ${await loadedWar(ssh, tomcatOf(profile))}, worked before ${target.workedBefore}, others ${[...target.siblings].map(([path, code]) => `${path}=${code}`).join(' ')}, warnings: ${target.warnings.join(' ') || 'none'}`)
        expect(target.currentSha).toMatch(/^[0-9a-f]{64}$/)
      }
    } finally { ssh.close() }
  })
})
