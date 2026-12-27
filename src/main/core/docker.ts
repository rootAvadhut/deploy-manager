import { posix } from 'node:path'
import type { DeploymentProfile, RemoteContainer } from '@shared/types'
import { UserError } from './errors'
import { sh, shJoin } from './shell'
import type { SshSession } from './ssh'

type StackAddress = Pick<DeploymentProfile, 'composeDirectory' | 'composeFiles' | 'composeEnvFiles' | 'composeProject'>

export interface ContainerFacts {
  id: string
  name: string
  imageId: string
  imageName: string
  running: boolean
  state: string
  health: string | null
  restarts: number
  startedAt: string
  labels: Record<string, string>
  /** The Spring profiles it was started with. No other environment value is kept, because they hold passwords. */
  springProfiles: string[]
}

function springProfilesOf(config: any): string[] {
  const command = [...(config?.Entrypoint ?? []), ...(config?.Cmd ?? [])].map((part: string) => /spring\.profiles\.active=([\w,-]+)/.exec(part)?.[1]).find(Boolean)
  const variable = (config?.Env ?? []).map((line: string) => /^SPRING_PROFILES_ACTIVE=(.*)$/.exec(line)?.[1]).find(Boolean)
  return (command ?? variable ?? '').split(',').map((name: string) => name.trim()).filter(Boolean)
}

export function parseInspect(json: string): ContainerFacts[] {
  return (JSON.parse(json) as any[]).map((item) => ({
    id: item.Id, name: String(item.Name).replace(/^\//, ''), imageId: item.Image, imageName: item.Config?.Image ?? '',
    running: item.State?.Running === true && item.State?.Restarting !== true, state: item.State?.Status ?? 'unknown',
    health: item.State?.Health?.Status ?? null, restarts: item.RestartCount ?? 0, startedAt: item.State?.StartedAt ?? '', labels: item.Config?.Labels ?? {},
    springProfiles: springProfilesOf(item.Config)
  }))
}

/** `docker compose` with every flag spelled out, so a stray .env can never redirect it to another stack. */
export function composeCommand(profile: StackAddress, ...args: string[]): string {
  const directory = profile.composeDirectory!
  const at = (file: string): string => (file.startsWith('/') ? file : posix.join(directory, file))
  const flags = ['--project-directory', directory]
  for (const file of profile.composeEnvFiles) flags.push('--env-file', at(file))
  for (const file of profile.composeFiles) flags.push('-f', at(file))
  if (profile.composeProject) flags.push('-p', profile.composeProject)
  return `cd ${sh(directory)} && ${shJoin('docker', 'compose', ...flags, ...args)}`
}

/** Compares the live container with the profile. Any difference means this could be another client's container. */
export function targetMismatches(profile: DeploymentProfile, container: ContainerFacts): string[] {
  const label = (name: string): string => container.labels[`com.docker.compose.${name}`] ?? '(none)'
  const checks: [string, string | null, string][] = [
    ['service', profile.composeService, label('service')],
    ['project', profile.composeProject, label('project')],
    ['folder', profile.composeDirectory, label('project.working_dir').replace(/(.)\/$/, '$1')]
  ]
  return checks.filter(([, wanted, actual]) => wanted && wanted !== actual).map(([name, wanted, actual]) => `${name}: profile says "${wanted}", server has "${actual}"`)
}

export interface ComposeService { image: string | null; context: string | null; dockerfile: string }

/** Takes only what is needed from `docker compose config`; the full output holds secrets and is never logged. */
export function parseComposeServices(json: string): Map<string, ComposeService> {
  const services = (JSON.parse(json) as { services?: Record<string, any> }).services ?? {}
  return new Map(Object.entries(services).map(([name, definition]) =>
    [name, { image: definition.image ?? null, context: definition.build?.context ?? null, dockerfile: definition.build?.dockerfile ?? 'Dockerfile' }]))
}
export function parseComposeService(json: string, service: string): ComposeService {
  const found = parseComposeServices(json).get(service)
  if (!found) throw new UserError(`The compose file has no service called "${service}".`)
  return found
}

/** Every COPY or ADD that takes named files from the build folder. Lines with variables cannot be read safely. */
function copyLines(dockerfile: string): { workdir: string; sources: string[]; destination: string }[] {
  let workdir = '/'
  const lines: ReturnType<typeof copyLines> = []
  for (const raw of dockerfile.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const line = raw.trim()
    const dir = /^WORKDIR\s+(\S+)/i.exec(line)?.[1]
    if (dir) workdir = posix.resolve(workdir, dir)
    const copy = /^(?:COPY|ADD)\s+(.+)$/i.exec(line)?.[1]
    if (!copy || /--from=/.test(copy) || copy.includes('$') || copy.startsWith('[')) continue
    const sources = copy.split(/\s+/).filter((part) => !part.startsWith('--'))
    const destination = sources.pop()
    if (destination) lines.push({ workdir, sources, destination })
  }
  return lines
}

/** The JAR or WAR files a Dockerfile names exactly. */
export const copiedArtifacts = (dockerfile: string): string[] =>
  [...new Set(copyLines(dockerfile).flatMap((line) => line.sources).filter((source) => /\.(jar|war)$/i.test(source) && !/[*?[]/.test(source)).map((source) => posix.normalize(source)))]

export interface DockerCopy { found: boolean; target: string | null }

/** Finds the COPY line that takes `fileName` into the image and where it ends up. */
export function findCopy(dockerfile: string, fileName: string): DockerCopy {
  let result: DockerCopy = { found: false, target: null }
  for (const { workdir, sources, destination } of copyLines(dockerfile)) {
    for (const source of sources) {
      const pattern = new RegExp(`^${posix.normalize(source).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`)
      if (!pattern.test(fileName)) continue
      const path = posix.resolve(workdir, destination)
      result = { found: true, target: destination.endsWith('/') || destination === '.' ? posix.join(path, posix.basename(fileName)) : path }
    }
  }
  return result
}

export async function inspectContainers(ssh: SshSession, ids: string[]): Promise<ContainerFacts[]> {
  if (ids.length === 0) return []
  return parseInspect(await ssh.must(shJoin('docker', 'inspect', '--type', 'container', ...ids), 'Could not inspect containers'))
}

/** Every container on the host. Read-only. */
export async function listContainers(ssh: SshSession): Promise<RemoteContainer[]> {
  const ids = (await ssh.must('docker ps -aq --no-trunc', 'Could not list containers')).split('\n').filter(Boolean)
  const split = (value: string | undefined): string[] => (value ? value.split(',').filter(Boolean) : [])
  return (await inspectContainers(ssh, ids)).map((container) => ({
    id: container.id, name: container.name, image: container.imageName, state: container.state,
    status: container.health ? `${container.state} (${container.health})` : container.state,
    hasHealthCheck: container.health !== null,
    composeProject: container.labels['com.docker.compose.project'] ?? null, composeService: container.labels['com.docker.compose.service'] ?? null,
    workingDir: container.labels['com.docker.compose.project.working_dir'] ?? null,
    configFiles: split(container.labels['com.docker.compose.project.config_files']), envFiles: split(container.labels['com.docker.compose.project.environment_file'])
  })).sort((a, b) => a.name.localeCompare(b.name))
}

export async function runningIds(ssh: SshSession): Promise<Map<string, string>> {
  const lines = (await ssh.must(`docker ps --no-trunc --format '{{.ID}} {{.Names}}'`, 'Could not list containers')).split('\n').filter(Boolean)
  return new Map(lines.map((line) => { const [id, ...name] = line.split(' '); return [name.join(' '), id!] }))
}

/** Containers that were running before and are now gone or replaced, other than the one deployed. */
export function collateralChanges(before: Map<string, string>, after: Map<string, string>, own: string[]): string[] {
  return [...before].filter(([name, id]) => !own.includes(name) && after.get(name) !== id).map(([name]) => name)
}
