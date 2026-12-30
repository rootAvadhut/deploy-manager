import { randomBytes } from 'node:crypto'
import { basename, posix } from 'node:path'
import type { ModuleInfo, RemoteStack, StackService } from '@shared/types'
import { inspectProject } from './discovery'
import { composeCommand, copiedArtifacts, listContainers, parseComposeServices } from './docker'
import { UserError } from './errors'
import { sh } from './shell'
import type { SshSession } from './ssh'

/** The modules of a clone as Maven sees them with one set of Maven profiles. */
export interface ModuleView { mavenProfiles: string[]; modules: Pick<ModuleInfo, 'path' | 'deployable' | 'expectedArtifact' | 'port'>[] }
type Match = Pick<StackService, 'modulePath' | 'mavenProfiles' | 'localFileName' | 'port' | 'problem'>

/** Finds the module that builds exactly the file the server runs. A clone of another client builds other names, so it never matches. */
export function matchModule(fileName: string, folder: string, views: ModuleView[]): Match {
  const nameOf = (module: ModuleView['modules'][number]): string | null => (module.expectedArtifact ? basename(module.expectedArtifact) : null)
  for (const view of views) {
    const same = view.modules.filter((module) => module.deployable && nameOf(module) === fileName)
    const module = same.length > 1 ? same.find((item) => basename(item.path) === folder) : same[0]
    if (module) return { modulePath: module.path, mavenProfiles: view.mavenProfiles, localFileName: fileName, port: module.port, problem: null }
  }
  const deployable = views[0]?.modules.filter((module) => module.deployable) ?? []
  // A project with a single service is often renamed by hand on the server, so a person may still choose it.
  const only = deployable.length === 1 ? deployable[0]! : null
  if (only) {
    return {
      modulePath: only.path, mavenProfiles: [], localFileName: nameOf(only), port: only.port,
      problem: `This clone builds ${nameOf(only) ?? 'another file name'}. It would be uploaded as ${fileName}. Choose it only if this is the right client.`
    }
  }
  const near = deployable.find((module) => basename(module.path) === folder)
  return {
    modulePath: null, mavenProfiles: [], localFileName: near ? nameOf(near) : null, port: null,
    problem: near ? `This clone builds ${nameOf(near) ?? 'another file name'}, but the server runs ${fileName}.` : `No service in this clone builds ${fileName}.`
  }
}

export async function moduleViews(projectPath: string): Promise<ModuleView[]> {
  const plain = await inspectProject(projectPath)
  const others = await Promise.all(plain.profiles.map(async (name) => ({ mavenProfiles: [name], modules: (await inspectProject(projectPath, [name])).modules })))
  return [{ mavenProfiles: [], modules: plain.modules }, ...others]
}

/** Reads every service of one stack and says which local module builds it, when a clone is given. Changes nothing on the server. */
export async function readStack(ssh: SshSession, stack: RemoteStack, projectPath: string | null): Promise<StackService[]> {
  const config = await ssh.exec(composeCommand(stack, 'config', '--format', 'json'))
  // Only stderr may be shown: stdout contains the environment values of every service.
  if (config.code !== 0) throw new UserError(`Docker Compose could not read the project: ${config.stderr.trim().split('\n').slice(-3).join('\n')}`)
  const services = [...parseComposeServices(config.stdout)]
  const containers = (await listContainers(ssh)).filter((container) => container.composeProject === stack.composeProject)

  const dockerfileOf = (service: { context: string | null; dockerfile: string }): string => posix.resolve(service.context!, service.dockerfile)
  const files = [...new Set(services.filter(([, service]) => service.context).map(([, service]) => dockerfileOf(service)))]
  const mark = `@@${randomBytes(8).toString('hex')} `
  const text = files.length === 0 ? '' : await ssh.must(`for f in ${files.map(sh).join(' ')}; do printf '\\n%s%s\\n' ${sh(mark)} "$f"; cat -- "$f" 2>/dev/null; done; true`, 'Could not read the Dockerfiles')
  const dockerfiles = new Map(text.split(mark).slice(1).map((part) => { const end = part.indexOf('\n'); return [part.slice(0, end < 0 ? undefined : end).trim(), end < 0 ? '' : part.slice(end + 1)] }))

  const views = projectPath === null ? null : await moduleViews(projectPath)
  return services.map(([name, service]) => {
    const container = containers.find((item) => item.composeService === name)
    const row: StackService = {
      service: name, status: container?.status ?? null, hasHealthCheck: container?.hasHealthCheck ?? false,
      remoteDirectory: null, remoteFileName: null, modulePath: null, mavenProfiles: [], localFileName: null, port: null, problem: null
    }
    if (!service.context) return { ...row, problem: 'The server does not build this service from a folder.' }
    const copied = copiedArtifacts(dockerfiles.get(dockerfileOf(service)) ?? '')
    if (copied.length !== 1) return { ...row, problem: copied.length === 0 ? 'Its Dockerfile does not name a JAR or WAR.' : `Its Dockerfile copies several files: ${copied.join(', ')}.` }
    const path = posix.resolve(service.context, copied[0]!)
    return { ...row, remoteDirectory: posix.dirname(path), remoteFileName: posix.basename(path), ...(views && matchModule(posix.basename(path), posix.basename(service.context), views)) }
  })
}
