import { describe, expect, it, vi } from 'vitest'
import type { DeploymentProfile, LogUpdate, Server, ServiceLine } from '@shared/types'
import { oldLogCommand } from '../../src/main/core/deploy'
import { listContainers } from '../../src/main/core/docker'
import { look, LogWatcher, sourceOf } from '../../src/main/core/logs'
import { HostKeyError, SshSession } from '../../src/main/core/ssh'
import { alreadyKnown, defaultKeyPath } from '../../src/main/core/sshHome'
import { listWebApps } from '../../src/main/core/tomcat'
import { parseSshCommand } from '../../src/shared/sshCommand'
import { composeProfile } from '../helpers'

/** Follows real logs with your normal SSH key. It only reads, and prints counts, never a log line. LIVE_SSH="ssh -p 2222 root@host"
 * LIVE_CLIENT and LIVE_BUILD_NAME name one Tomcat client and how its WARs are called. */
const address = parseSshCommand(process.env['LIVE_SSH'] ?? '')
const client = process.env['LIVE_CLIENT']
const server = { id: 1, name: 'live', ...address!, authMethod: 'KEY', privateKeyPath: defaultKeyPath(), environment: 'DEVELOPMENT', useSudo: false, hostFingerprint: null } as unknown as Server
async function login(): Promise<SshSession> {
  const { fingerprint } = await SshSession.connect(server, null).catch((error: unknown) => error) as HostKeyError
  expect(alreadyKnown(server.host, server.port, fingerprint)).toBe(true)
  return SshSession.connect({ ...server, hostFingerprint: fingerprint }, null)
}

describe.skipIf(!address)('Real logs (read-only)', () => {
  it('follows Docker, Tomcat and systemd logs together and misses nothing', async () => {
    const ssh = await login()
    const containers = (await listContainers(ssh)).filter((item) => item.composeProject && item.composeService)
    const webApp = (await listWebApps(ssh)).find((item) => !client || item.springProfile === client)!
    const docker = containers.slice(0, 4).map((item, index): DeploymentProfile => composeProfile({ id: index + 1, name: `${item.composeProject} ${item.composeService}`, composeProject: item.composeProject!, composeService: item.composeService! }))
    const profiles = [...docker, composeProfile({ id: 5, name: 'tomcat', deploymentType: 'TOMCAT', remoteDirectory: webApp.directory, remoteFileName: webApp.fileName }), composeProfile({ id: 6, name: 'docker.service', deploymentType: 'SYSTEMD', systemdService: 'docker' })]

    const connections: SshSession[] = []
    const got = new Map<number, ServiceLine[]>()
    let last!: LogUpdate
    let looks = 0
    const watcher = new LogWatcher({
      profile: (id) => profiles.find((item) => item.id === id)!, secrets: () => [], connect: async () => { const own = await login(); connections.push(own); return own },
      emit: (update) => { last = update; if (update.logs.some((log) => log.checkedAt)) looks++; for (const [id, lines] of Object.entries(update.lines)) got.set(Number(id), [...(got.get(Number(id)) ?? []), ...lines]) }
    })
    watcher.set(profiles.map((item) => item.id))
    await vi.waitFor(() => expect(looks).toBeGreaterThanOrEqual(2), { timeout: 25_000, interval: 100 })
    // Cut the connection in the middle. The logs must say so, come back, and neither repeat nor lose a line.
    connections[0]!.close()
    await vi.waitFor(() => expect(last.logs.map((log) => log.state)).toEqual(profiles.map(() => 'LOST')), { timeout: 10_000, interval: 20 })
    const before = looks
    await vi.waitFor(() => { expect(last.logs.every((log) => log.state === 'LIVE')).toBe(true); expect(looks).toBeGreaterThan(before + 1) }, { timeout: 25_000, interval: 100 })
    const states = last.logs
    watcher.set([])
    expect(connections).toHaveLength(2)

    const report: string[] = []
    for (const profile of profiles) {
      const lines = got.get(profile.id) ?? []
      const state = states.find((item) => item.profileId === profile.id)!
      report.push(`${profile.name}: ${lines.length} lines, ${new Set(lines.filter((line) => line.level === 'error').map((line) => line.entry)).size} errors, last line ${state.lastLineAt}, problem ${state.problem}`)
      expect(state.state, profile.name).toBe('LIVE')
      expect(state.problem, profile.name).toBeNull()
      expect(lines.map((line) => line.seq), profile.name).toEqual(lines.map((_, index) => index + 1))
    }
    // One plain read afterwards must hold the same lines in the same order.
    await Promise.all(docker.map(async (profile) => {
      const item = containers.find((container) => container.composeProject === profile.composeProject && container.composeService === profile.composeService)!
      const times = (await ssh.must(`docker logs --timestamps --tail 3000 ${item.name} 2>&1 | cut -d' ' -f1`, 'read')).split('\n').filter((time) => /^\d{4}-.*Z$/.test(time))
      const mine = got.get(profile.id)!.filter((line) => line.level !== 'mark').map((line) => line.at!)
      const from = times.indexOf(mine[0]!)
      expect(times.slice(from, from + mine.length), profile.name).toEqual(mine)
      const kept = (await ssh.must(oldLogCommand(item.name), 'read')).split('\n').length
      report.push(`  kept before a deployment: ${kept} lines`)
      expect(kept).toBeGreaterThan(0)
      // Pretend that only the first lines were read so far. The next real look must bring exactly the rest.
      const source = sourceOf(profile)
      const [facts, ...raw] = (await ssh.must(`(${source.command()}\n)`, 'read')).split('\n')
      const half = raw.length - 40
      source.read([facts, ...raw.slice(0, half)].join('\n'))
      const [rest] = await look(ssh, [source])
      expect((rest as ServiceLine[]).map((line) => line.at), profile.name).toEqual(raw.slice(half).map((line) => line.split(' ')[0]))
      report.push(`  continued with ${(rest as ServiceLine[]).length} lines`)
    }))
    // The old look must also be repeatable on its own, and quickly.
    const sources = profiles.map((profile) => sourceOf(profile))
    for (const name of ['first look', 'next look']) { const started = Date.now(); await look(ssh, sources); report.push(`${name} at ${profiles.length} logs: ${Date.now() - started} ms`) }
    const left = await ssh.must(`ps -eo args | grep -E 'docker logs|journalctl|tail -c' | grep -v grep | wc -l`, 'ps')
    report.push(`left running on the server: ${left}`)
    expect(left).toBe('0')
    ssh.close()
    console.log(report.join('\n'))
  }, 90_000)

  it.skipIf(!client)('knows how WARs of each client are named', async () => {
    const ssh = await login()
    const apps = await listWebApps(ssh)
    ssh.close()
    console.log(apps.map((item) => `${item.fileName} (${item.springProfile}): ${item.uploadDirectory}/${item.buildName ?? '?'}`).join('\n'))
    expect(apps.find((item) => item.springProfile === client)!.buildName).toBe(process.env['LIVE_BUILD_NAME'])
  }, 60_000)
})
