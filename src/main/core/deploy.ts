import { randomBytes } from 'node:crypto'
import { posix } from 'node:path'
import type { DeploymentProfile, LiveComparison, LogLine, Server, StepStatus } from '@shared/types'
import type { RestorePoint } from '../db/store'
import {
  collateralChanges, composeCommand, findCopy, inspectContainers, listContainers, parseComposeService, runningIds, targetMismatches, type ContainerFacts
} from './docker'
import { CancelledError, messageOf, untouched, UserError } from './errors'
import { hold, lockOf } from './lock'
import { keepLooking, keepTrying, runDetached, sleep, type Link, type Look } from './link'
import { remotePath, sh, shJoin } from './shell'
import { CommandFailedError, UnknownOutcomeError, type SshSession } from './ssh'
import { openApp, type AppFile } from './artifact'
import { compareWithLive, readLiveApp } from './compare'
import { appAnswers, checkTomcat, followTomcat, httpCode, liveProfile, loadedWar, siblingCodes, stoppedSiblings, tomcatOf, watchTomcat, type TomcatWatch } from './tomcat'

export const DEPLOY_STEPS: [key: string, label: string][] = [
  ['connect', 'Connect to server'], ['target', 'Check the target'], ['upload', 'Upload file'], ['verify', 'Verify checksum'],
  ['backup', 'Back up current version'], ['replace', 'Replace the file'], ['restart', 'Restart service'], ['health', 'Check health']
]
export const ROLLBACK_STEPS: [key: string, label: string][] = [
  ['connect', 'Connect to server'], ['target', 'Check the target'], ['replace', 'Restore previous file'], ['restart', 'Restart service'], ['health', 'Check health']
]

const KEEP_BACKUPS = 5
const POLL_MS = 5_000
const RESTART_LIMIT_MS = 20 * 60_000
const UNREACHABLE_MS = 5 * 60_000

export interface Artifact {
  path: string; name: string; size: number; sha256: string; bakedProfile: string | null
  /** The live file it was compared with before the user confirmed. Not set for a build that was made in the same run. */
  comparedWith?: string | null
  /** The name with date and time under which it also stays in the upload folder. */
  savedAs?: string | null
}

export interface DeployContext {
  id: number
  profile: DeploymentProfile
  server: Server
  signal: AbortSignal
  /** Tells this app from the same app on other PCs. */
  installation: string
  connect(): Promise<SshSession>
  log(text: string, level?: LogLine['level']): void
  /** Runs one step and shows its result. The returned text becomes the step detail. */
  step(key: string, action: () => Promise<{ detail?: string; status?: StepStatus } | void>): Promise<void>
  progress(key: string, detail: string): void
  /** After this the run can no longer be cancelled, because the server is being changed. */
  commit(): void
  saveRestorePoint(restore: RestorePoint): void
  clearRestorePoint(): void
  /** Keeps what the container logged that is about to be replaced. */
  saveOldLog(text: string): void
  manifest: Record<string, unknown>
}

interface Target {
  directory: string
  live: string
  work: string
  /** Containers of this compose service before the deployment. */
  containers: ContainerFacts[]
  imageName: string | null
  /** Path of the JAR inside the container, when the Dockerfile states it. */
  pathInImage: string | null
  neighbours: Map<string, string> | null
  /** What the other apps in the same Tomcat answered before the deployment. */
  siblings: Map<string, number>
  currentSha: string | null
  /** The client the live WAR was built for. */
  liveProfile: string | null
  /** False when the service was already failing, so putting it back would not help. */
  workedBefore: boolean
  warnings: string[]
}

/** Says exactly what a deployment replaces, so a backup is never put back somewhere else. */
export const placeOf = (profile: DeploymentProfile, server: Server): string =>
  `${server.host}:${server.port} ${posix.join(profile.remoteDirectory, profile.remoteFileName)} (${profile.deploymentType === 'TOMCAT' ? 'Tomcat' : [profile.composeProject, profile.composeService ?? profile.systemdService].filter(Boolean).join('/') || 'custom command'})`

const seconds = (ms: number): string => `${Math.round(ms / 1000)}s`

export function remoteFileName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.(jar|war)$/i.test(name)) throw new UserError(`"${name}" is not a valid JAR or WAR file name.`)
  return name
}

async function remoteSha(ssh: SshSession, path: string): Promise<string> {
  const output = await ssh.must(`sha256sum -- ${sh(path)}`, 'Could not calculate the checksum on the server', { timeoutMs: 180_000 })
  const hash = /^\\?([0-9a-f]{64})\b/.exec(output)?.[1]
  if (!hash) throw new UserError('The server returned an unreadable checksum.')
  return hash
}

const composeContainers = async (ssh: SshSession, profile: DeploymentProfile): Promise<ContainerFacts[]> =>
  inspectContainers(ssh, (await ssh.must(composeCommand(profile, 'ps', '-aq', profile.composeService!), 'Could not find the service container')).split('\n').filter(Boolean))

/** The full path of the live file. */
const livePath = (profile: DeploymentProfile): string => posix.join(remotePath(profile.remoteDirectory, 'The remote folder'), remoteFileName(profile.remoteFileName))
/** Taken before anything is read, so what the checks find cannot be changed by another person meanwhile. */
const holdTarget = (ctx: DeployContext, link: Link): Promise<() => Promise<void>> => hold(link, lockOf(livePath(ctx.profile), ctx.server, ctx.installation), ctx.log)

/** One slow answer says nothing, so a service only counts as broken after three looks. */
async function worksNow(look: () => Promise<boolean>): Promise<boolean> {
  for (let turn = 1; turn <= 3; turn++) {
    if (await look()) return true
    if (turn < 3) await sleep(POLL_MS)
  }
  return false
}
const NO_WAY_BACK = 'If the new version fails too, the old one is not put back automatically.'

/** Proves that the profile points at the service it claims to. Read-only. */
export async function checkTarget(ctx: Pick<DeployContext, 'profile' | 'server'>, ssh: SshSession, uploadSize: number): Promise<Target> {
  const { profile } = ctx
  const live = livePath(profile)
  const directory = posix.dirname(live)
  const warnings: string[] = []

  const facts = await ssh.must(
    `[ -d ${sh(directory)} ] || { echo missing; exit 0; }; [ -L ${sh(live)} ] && echo link; [ -f ${sh(live)} ] && echo file; df -Pk ${[directory, profile.uploadDirectory].filter((path) => path !== null).map(sh).join(' ')} 2>/dev/null | awk 'NR>1{print "free " $4}'${profile.deploymentType === 'DOCKER_COMPOSE' ? `; df -Pk "$(docker info --format '{{.DockerRootDir}}')" 2>/dev/null | awk 'NR>1{print "free " $4}'` : ''}; true`,
    'Could not read the remote folder')
  if (/^missing$/m.test(facts)) throw new UserError(`The folder ${directory} does not exist on ${ctx.server.name}.`, 'Fix the remote folder in the deployment profile.')
  if (/^link$/m.test(facts)) throw new UserError(`${live} is a link, not a real file.`, 'Point the profile at the real file location.')
  const freeKb = Math.min(...[...facts.matchAll(/^free (\d+)$/gm)].map((match) => Number(match[1])))
  if (freeKb * 1024 < uploadSize * 3) throw new UserError(`${ctx.server.name} has only ${Math.round(freeKb / 1024)} MB free.`, 'Free some disk space first. Room is needed for the upload, the backup and the new image.')

  const work = posix.join(profile.uploadDirectory ?? directory, '.deploy-manager')
  // A restart goes on after this PC lost the connection or closed the app. A second one would race with it.
  const busy = await ssh.exec(`find ${sh(work)} -mindepth 1 -maxdepth 1 -type d -name 'run-*' -mmin -${RESTART_LIMIT_MS / 60_000 + 5} 2>/dev/null | while read -r d; do [ -e "$d/code" ] || echo busy; done`)
  if (busy.stdout.includes('busy')) throw new UserError(`An earlier restart of ${profile.composeService ?? profile.systemdService ?? profile.remoteFileName} is still running on the server.`, 'Wait a few minutes, press Status on the profile, then try again.')

  const target: Target = {
    directory, live, work, containers: [], imageName: null, pathInImage: null, neighbours: null, siblings: new Map(),
    currentSha: /^file$/m.test(facts) ? await remoteSha(ssh, live) : null, liveProfile: null, workedBefore: true, warnings
  }
  if (target.currentSha === null && profile.deploymentType === 'TOMCAT') {
    throw new UserError(`There is no ${profile.remoteFileName} in ${directory}. This would create a NEW site at ${tomcatOf(profile).context} and leave the live one as it is.`, 'Edit the profile and press "Fill from running Tomcat" to choose the live file.')
  }
  if (target.currentSha === null) warnings.push(`${live} does not exist yet, so there is no earlier version to go back to.`)

  if (profile.deploymentType === 'DOCKER_COMPOSE') await checkCompose(ctx, ssh, target)
  if (profile.deploymentType === 'TOMCAT') {
    warnings.push(...(await checkTomcat(ssh, tomcatOf(profile), profile.uploadDirectory!, ctx.server.name)))
    target.liveProfile = await liveProfile(ssh, live)
    if (profile.expectedSpringProfile) assertSameClient(target.liveProfile, profile.expectedSpringProfile, 'the profile')
    if (target.liveProfile === null) warnings.push('The live WAR does not say which client it is for. Check yourself that this build belongs here.')
    let code = 0
    target.workedBefore = await worksNow(async () => appAnswers(code = await httpCode(ssh, profile.healthUrl!)))
    target.siblings = await siblingCodes(ssh, tomcatOf(profile), profile.healthUrl!)
    if (!target.workedBefore) warnings.push(`${profile.healthUrl} does not work now (${code ? `HTTP ${code}` : 'no answer'}). If the site works in your browser, correct the health address in the profile first. ${NO_WAY_BACK}`)
  }
  if (profile.deploymentType === 'SYSTEMD') {
    const unit = await ssh.must(shJoin('systemctl', 'show', '-p', 'LoadState', '-p', 'ExecStart', '--', profile.systemdService!), 'Could not read the systemd service')
    if (!/^LoadState=loaded$/m.test(unit)) throw new UserError(`The systemd service "${profile.systemdService}" does not exist on ${ctx.server.name}.`)
    if (!unit.includes(profile.remoteFileName)) warnings.push(`The service start command does not mention ${profile.remoteFileName}. Check that this is the file it runs.`)
  }
  return target
}

/** Checks three targets at a time: each check takes seconds, and the server is short of memory. */
export async function checkTargets(profiles: DeploymentProfile[], server: Server, ssh: SshSession, uploadSize: number, found: (profile: DeploymentProfile, target: Target) => void): Promise<void> {
  const waiting = [...profiles]
  await Promise.all([1, 2, 3].map(async () => {
    for (let profile = waiting.shift(); profile; profile = waiting.shift()) found(profile, await checkTarget({ profile, server }, ssh, uploadSize))
  }))
}

/** True when the service already runs exactly this file, so a deployment would only take it offline for a moment. */
async function runsAlready(profile: DeploymentProfile, ssh: SshSession, target: Target, sha: string): Promise<boolean> {
  if (target.currentSha !== sha || !target.workedBefore) return false
  if (profile.deploymentType === 'TOMCAT') return (await loadedWar(ssh, tomcatOf(profile))) !== 'OTHER'
  if (!target.pathInImage || !target.containers[0]) return false
  return (await ssh.exec(shJoin('docker', 'exec', target.containers[0].id, 'sha256sum', target.pathInImage))).stdout.startsWith(sha)
}

/** Everything that can be known about a deployment before anything is changed. Read-only. */
export async function examine(ctx: Pick<DeployContext, 'profile' | 'server'>, ssh: SshSession, artifact: Omit<Artifact, 'path' | 'name'>, app: AppFile): Promise<{ target: Target; comparison: LiveComparison }> {
  const { profile } = ctx
  // Read while the other checks run. Without a live file this fails, and then nobody needs it.
  const live = readLiveApp(ssh, livePath(profile))
  live.catch(() => undefined)
  const target = await checkTarget(ctx, ssh, artifact.size)
  assertSameClient(target.liveProfile, artifact.bakedProfile, 'this file')
  if (target.currentSha === null) return { target, comparison: { liveSha256: null, liveMadeAt: null, problem: null, doubts: [], notes: target.warnings, added: [], changed: [], removed: [] } }
  const comparison = await compareWithLive(live, app, target.containers[0]?.springProfiles ?? [])
  if (await runsAlready(profile, ssh, target, artifact.sha256)) comparison.problem = `${ctx.server.name} already runs exactly this file, so there is nothing to deploy.`
  return { target, comparison: { ...comparison, liveSha256: target.currentSha, notes: target.warnings } }
}

/** Several clients share one Tomcat, so a file for one client must never replace the file of another. */
export function assertSameClient(live: string | null, wanted: string | null, source: string): void {
  if (live !== null && live !== wanted) throw new UserError(`Stopped: the live app is built for "${live}", but ${source} is for ${wanted === null ? 'no client' : `"${wanted}"`}.`, 'Check that you chose the right clone, and check spring.profiles.active in the source.')
}

async function checkCompose(ctx: Pick<DeployContext, 'profile' | 'server'>, ssh: SshSession, target: Target): Promise<void> {
  const { profile } = ctx
  const config = await ssh.exec(composeCommand(profile, 'config', '--format', 'json'))
  // Only stderr may be shown: stdout contains the environment values of every service.
  if (config.code !== 0) throw new UserError(`Docker Compose could not read the project: ${config.stderr.trim().split('\n').slice(-3).join('\n')}`)
  const service = parseComposeService(config.stdout, profile.composeService!)

  target.containers = await composeContainers(ssh, profile)
  for (const container of target.containers) {
    const mismatches = targetMismatches(profile, container)
    if (mismatches.length > 0) {
      throw new UserError(`Stopped: container ${container.name} does not match this profile (${mismatches.join('; ')}).`, 'This protects other stacks on the same server. Use "Fill from a running container" in the profile to correct it.')
    }
  }
  const [old] = target.containers
  // "starting" is not a failure, so the old version still counts as one worth going back to.
  const works = (container: ContainerFacts | undefined): boolean => container !== undefined && container.running && (profile.healthType !== 'DOCKER' || container.health === 'healthy' || container.health === 'starting')
  target.workedBefore = works(old) || (old !== undefined && await worksNow(async () => works((await composeContainers(ssh, profile))[0])))
  if (old && !target.workedBefore) target.warnings.push(`${profile.composeService} is not healthy now, before this deployment. ${NO_WAY_BACK}`)
  const all = await listContainers(ssh)
  if (target.containers.length === 0) {
    const elsewhere = all.filter((c) => c.composeService === profile.composeService).map((c) => `${c.name} (project ${c.composeProject})`)
    target.warnings.push(`${profile.composeService} has no container in this project yet.${elsewhere.length > 0 ? ` The same service name exists elsewhere: ${elsewhere.join(', ')}.` : ''}`)
  }
  const project = profile.composeProject ?? target.containers[0]?.labels['com.docker.compose.project'] ?? null
  target.imageName = service.image ?? (project ? `${project}-${profile.composeService}` : null)

  if (profile.rebuildImage) {
    if (!service.context) throw new UserError(`"${profile.composeService}" has no build section in the compose file, so its image cannot be rebuilt.`, 'If the JAR is mounted into the container, turn off "Rebuild image" in the profile.')
    const inside = posix.relative(service.context, target.live)
    if (inside.startsWith('..')) throw new UserError(`The JAR goes to ${target.directory}, but Docker builds this service from ${service.context}.`, 'The remote folder must be the build folder.')
    const dockerfile = await ssh.must(`cat -- ${sh(posix.resolve(service.context, service.dockerfile))}`, 'Could not read the Dockerfile')
    const copy = findCopy(dockerfile, inside)
    if (copy.found) target.pathInImage = copy.target
    else if (/^\s*(COPY|ADD)\s.*\$/im.test(dockerfile)) target.warnings.push('The Dockerfile uses variables in COPY, so the file name could not be checked.')
    else throw new UserError(`The Dockerfile does not copy ${inside}, so the new file would be ignored.`, 'Set the remote file name to the one in the Dockerfile COPY line.')
    const sharing = all.filter((c) => c.image === target.imageName && c.composeProject !== project).map((c) => c.name)
    if (sharing.length > 0) target.warnings.push(`The image name ${target.imageName} is also used by ${sharing.join(', ')}. Those keep running, but will get this version when they are next recreated.`)
  }
  target.neighbours = await runningIds(ssh)
}

/** Restarts only this service. Docker and systemd run on by themselves, so a lost connection cannot stop them halfway. */
/** Docker deletes the log together with the old container, and a client may still ask about an error in it. */
async function keepOldLog(ctx: DeployContext, ssh: SshSession, target: Target): Promise<void> {
  const old = target.containers[0]
  if (ctx.profile.deploymentType !== 'DOCKER_COMPOSE' || !old) return
  try { ctx.saveOldLog((await ssh.exec(oldLogCommand(old.id))).stdout) }
  catch (error) { ctx.log(`The log of the old container could not be kept: ${messageOf(error)}`, 'warn') }
}
export const oldLogCommand = (containerId: string): string => `${shJoin('docker', 'logs', '--timestamps', '--tail', '5000', '--', containerId)} 2>&1 | tail -c 2000000`

async function restart(ctx: DeployContext, link: Link, target: Target, mode: 'NEW' | 'OLD_IMAGE' | 'OLD_FILE'): Promise<void> {
  const { profile } = ctx
  const run = (command: string, shown: string, failure: string): Promise<void> => {
    ctx.log(shown, 'cmd')
    return runDetached(link, command, target.work, failure, RESTART_LIMIT_MS, (line) => ctx.log(line))
  }
  if (profile.deploymentType === 'DOCKER_COMPOSE') {
    // Without a saved image, going back means building the old file again.
    const flags = [mode === 'OLD_IMAGE' || !profile.rebuildImage ? '--no-build' : '--build', '--force-recreate']
    await run(composeCommand(profile, 'up', '-d', ...flags, '--no-deps', profile.composeService!), `docker compose up -d ${flags.join(' ')} --no-deps ${profile.composeService}`, 'Docker Compose failed')
  } else if (profile.deploymentType === 'SYSTEMD') {
    await run(shJoin('systemctl', 'restart', '--', profile.systemdService!), `systemctl restart ${profile.systemdService}`, 'The service did not restart')
  } else if (profile.deploymentType === 'TOMCAT') ctx.log('Tomcat loads the new file by itself. This takes a few seconds to start.')
  else await run(profile.restartCommand!, profile.restartCommand!, 'The restart command failed')
}

export async function serviceLogs(ssh: SshSession, profile: DeploymentProfile, lines = 200): Promise<string> {
  if (profile.deploymentType === 'CUSTOM') return 'Logs are not available for custom commands.'
  const command = profile.deploymentType === 'DOCKER_COMPOSE'
    ? composeCommand(profile, 'logs', '--no-color', '--no-log-prefix', '--tail', String(lines), profile.composeService!)
    : profile.deploymentType === 'TOMCAT' ? shJoin('tail', '-n', String(lines), '--', tomcatOf(profile).log)
    : shJoin('journalctl', '--no-pager', '-n', String(lines), '-u', profile.systemdService!)
  const result = await ssh.exec(command)
  return (result.stdout + result.stderr).trim() || 'The service has not logged anything.'
}

/** Reads /proc/net/tcp output. Works inside slim containers and is not fooled by Docker's port forwarding. */
export function isListening(procNetTcp: string, port: number): boolean {
  const hex = port.toString(16).toUpperCase().padStart(4, '0')
  return procNetTcp.split('\n').some((line) => new RegExp(`^\\s*\\d+: [0-9A-F]+:${hex} [0-9A-F]+:[0-9A-F]{4} 0A `).test(line))
}

class CrashedError extends UserError {}

/** Reads `systemctl show`. Old systemd versions do not report restarts. */
export const unitState = (output: string): { state: string; restarts: number } =>
  ({ state: /^ActiveState=(\S+)/m.exec(output)?.[1] ?? 'unknown', restarts: Number(/^NRestarts=(\d+)/m.exec(output)?.[1] ?? 0) })

/** What was true just before the service was replaced. Later looks are compared with it. */
interface Watch { restarts: number | null; tomcat: TomcatWatch | null }

const ANSWER_MS = 30_000
async function probeTomcat(ctx: DeployContext, ssh: SshSession, elapsed: number, watch: TomcatWatch): Promise<{ healthy: string | null; waiting: string }> {
  const known = watch.others.length
  for (const line of await followTomcat(ssh, tomcatOf(ctx.profile), watch, elapsed)) if (line.trim()) ctx.log(line)
  for (const other of watch.others.slice(known)) ctx.log(`Tomcat also reloaded ${other} during this deployment.`, 'warn')
  if (watch.failure) throw new CrashedError(watch.failure)
  if (!watch.started) return { healthy: null, waiting: 'Tomcat has not noticed the new file yet' }
  if (watch.finishedAt === null) return { healthy: null, waiting: 'Tomcat is starting the app' }
  const code = await httpCode(ssh, ctx.profile.healthUrl!)
  if (appAnswers(code)) return { healthy: `the app answers with HTTP ${code}`, waiting: '' }
  if (elapsed - watch.finishedAt > ANSWER_MS) throw new CrashedError(`Tomcat loaded the file, but the app does not answer (${code ? `HTTP ${code}` : 'no connection'}).`)
  return { healthy: null, waiting: code ? `HTTP ${code}` : 'no answer yet' }
}

/** One look at the service. `healthy` stays null while it is still starting. */
async function probe(ctx: DeployContext, ssh: SshSession, elapsed: number, firstLook: Watch): Promise<{ healthy: string | null; waiting: string }> {
  const { profile } = ctx
  // A plain "is it running" check has nothing else to go by, so a single crash already counts.
  const crashLimit = profile.healthType === 'RUNNING' ? 1 : 2
  let container: ContainerFacts | undefined
  if (profile.deploymentType === 'DOCKER_COMPOSE') {
    container = (await composeContainers(ssh, profile))[0]
    if (!container) throw new CrashedError('The container disappeared after the restart.')
    if (container.state === 'exited' || container.state === 'dead') throw new CrashedError(`The container stopped (state: ${container.state}).`)
    if (container.restarts >= crashLimit) throw new CrashedError(`The container keeps crashing. Restarts so far: ${container.restarts}.`)
    if (!container.running) return { healthy: null, waiting: `container is ${container.state}` }
  } else if (profile.deploymentType === 'SYSTEMD') {
    const { state, restarts } = unitState((await ssh.exec(shJoin('systemctl', 'show', '-p', 'ActiveState', '-p', 'NRestarts', '--', profile.systemdService!))).stdout)
    firstLook.restarts ??= restarts
    if (state === 'failed' || state === 'inactive') throw new CrashedError(`The service is ${state}.`)
    if (restarts - firstLook.restarts >= crashLimit) throw new CrashedError(`The service keeps crashing. Restarts so far: ${restarts - firstLook.restarts}.`)
    // With Restart=always a crashing service shows "activating" between attempts.
    if (state !== 'active') return { healthy: null, waiting: `service is ${state}` }
  } else if (profile.statusCommand) {
    const status = await ssh.exec(profile.statusCommand)
    if (status.code !== 0) return { healthy: null, waiting: `status command returned ${status.code}` }
  }

  switch (profile.healthType) {
    case 'TOMCAT': return probeTomcat(ctx, ssh, elapsed, firstLook.tomcat!)
    case 'DOCKER': {
      if (!container?.health) throw new CrashedError('This container has no Docker health check. Choose HTTP or Port in the deployment profile.')
      // "unhealthy" is not final: these services can take minutes, and Docker reports it early.
      return { healthy: container.health === 'healthy' ? 'Docker reports healthy' : null, waiting: `Docker reports ${container.health}` }
    }
    case 'HTTP': {
      const url = sh(profile.healthUrl!)
      const result = await ssh.exec(`if command -v curl >/dev/null 2>&1; then curl -ks -o /dev/null -m 10 -w '%{http_code}' ${url}; else wget -q --no-check-certificate -T 10 -O /dev/null ${url} && echo 200; fi`)
      const code = Number(result.stdout.trim() || 0)
      return { healthy: code >= 200 && code < 400 ? `HTTP ${code}` : null, waiting: code ? `HTTP ${code}` : 'no answer yet' }
    }
    case 'TCP': {
      const read = 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null'
      const result = await ssh.exec(container ? shJoin('docker', 'exec', container.id, 'sh', '-c', read) : read)
      return { healthy: isListening(result.stdout, profile.healthPort!) ? `listening on port ${profile.healthPort}` : null, waiting: `port ${profile.healthPort} is not open yet` }
    }
    case 'RUNNING':
      return { healthy: elapsed >= 60_000 ? 'process stayed up for 60s' : null, waiting: 'process is running' }
  }
}

/** Waits until the service is healthy and proves that it runs the expected version. Returns what to show and any warnings. */
async function waitHealthy(ctx: DeployContext, link: Link, firstLook: Watch, prove: () => Promise<string[]>): Promise<{ detail: string; status: StepStatus }> {
  const limit = ctx.profile.healthTimeoutSeconds
  let shown = ''
  let unreadable = false
  try {
    return await keepLooking(link, limit * 1000, POLL_MS, async (elapsed): Promise<Look<{ detail: string; status: StepStatus }>> => {
      try {
        unreadable = false
        const { healthy, waiting } = await probe(ctx, link.ssh, elapsed, firstLook)
        if (!healthy) return { waiting }
        const warnings = await prove()
        warnings.forEach((warning) => ctx.log(warning, 'warn'))
        return { done: { detail: warnings[0] ?? `${healthy} after ${seconds(elapsed)}`, status: warnings.length > 0 ? 'WARNING' : 'SUCCESS' } }
      } catch (error) {
        // A command that could not read the service says nothing about the service itself.
        if (!(error instanceof CommandFailedError)) throw error
        unreadable = true
        return { waiting: error.message }
      }
    }, (waiting, elapsed) => {
      if (waiting !== shown) { ctx.log(`Waiting: ${waiting}`); shown = waiting }
      ctx.progress('health', `${waiting}, ${seconds(elapsed)} of ${limit}s`)
    }, (waiting) => unreadable ? new UnknownOutcomeError(`The state of the service could not be read (${waiting}).`) : new CrashedError(`The service was not healthy after ${limit} seconds (${waiting}).`))
  } catch (error) {
    if (error instanceof CrashedError) await showLogs(ctx, link.ssh)
    throw error
  }
}

async function showLogs(ctx: DeployContext, ssh: SshSession): Promise<void> {
  const logs = await serviceLogs(ssh, ctx.profile, 80).catch((error) => `Could not read the service log: ${messageOf(error)}`)
  ctx.log('Last lines of the service log:', 'warn')
  for (const line of logs.split('\n')) ctx.log(line)
}

/** Confirms the running container really holds the new file, and that no other container was touched. */
async function proveOutcome(ctx: DeployContext, ssh: SshSession, target: Target, expected: { sha: string; imageId: string | null }): Promise<string[]> {
  if (ctx.profile.deploymentType === 'TOMCAT') {
    if ((await remoteSha(ssh, target.live)) !== expected.sha) throw new UserError('The WAR in webapps is not the one that was deployed.')
    const loaded = await loadedWar(ssh, tomcatOf(ctx.profile))
    if (loaded === 'OTHER') throw new UserError('Tomcat is still using another WAR than the one in webapps.')
    if (loaded === 'SAME') ctx.log('Tomcat runs exactly this WAR.', 'ok')
    let stopped: string[] = []
    await worksNow(async () => (stopped = stoppedSiblings(target.siblings, await siblingCodes(ssh, tomcatOf(ctx.profile), ctx.profile.healthUrl!))).length === 0)
    return [
      ...(stopped.length > 0 ? [`Other apps in the same Tomcat stopped answering: ${stopped.join(', ')}. Check them now.`] : []),
      ...(loaded === 'UNKNOWN' ? ['The WAR in webapps is the right one, but Tomcat does not say which WAR it has loaded.'] : [])
    ]
  }
  if (ctx.profile.deploymentType !== 'DOCKER_COMPOSE') return []
  const warnings: string[] = []
  const containers = await composeContainers(ssh, ctx.profile)
  const before = new Set(target.containers.map((container) => container.id))
  if (containers.length === 0) throw new UserError('No container exists after the restart.')
  if (containers.every((container) => before.has(container.id))) throw new UserError('Docker kept the old container, so the new version is not running.')
  // An old image can hold another file than the one that lay beside it, so the image itself is compared.
  if (expected.imageId) {
    if (containers[0]!.imageId !== expected.imageId) throw new UserError('The container does not run the saved image.')
    ctx.log('The container runs the saved image.', 'ok')
  } else if (target.pathInImage) {
    const inside = await ssh.exec(shJoin('docker', 'exec', containers[0]!.id, 'sha256sum', target.pathInImage))
    const hash = /^([0-9a-f]{64})\b/.exec(inside.stdout)?.[1]
    if (hash && hash !== expected.sha) throw new UserError('The container is running a different file than the one uploaded.')
    if (hash) ctx.log('The file inside the running container matches the build.', 'ok')
    else warnings.push('The file inside the container could not be checked.')
  }
  if (target.neighbours) {
    const changed = collateralChanges(target.neighbours, await runningIds(ssh), [...target.containers, ...containers].map((container) => container.name))
    if (changed.length > 0) warnings.push(`Other containers changed during this deployment: ${changed.join(', ')}.`)
  }
  return warnings
}

const rollbackTag = (label: string): string => `deploy-manager/rollback:${label}`
const stamp = (): string => new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')

/** The release record. Several Tomcat apps share one upload folder, so there each has its own. */
const recordOf = (ctx: DeployContext, target: Target): string => `${target.work}/${ctx.profile.uploadDirectory ? `current-${ctx.profile.remoteFileName}` : 'current'}.json`

/** Where the file waits, in the same folder as the live one. Tomcat ignores names that do not end with .war. */
const nearOf = (source: string, target: Target): string => (posix.dirname(target.work) === target.directory ? source : posix.join(target.directory, `.${posix.basename(source)}.tmp`))

/** The connection was lost, and the live file is certainly still the one from before. */
class NotReplacedError extends UserError {}

/** Puts a file in place of the live one, but only if that is still the one we know. For Tomcat the reload starts here, so its log is read from this moment. */
async function putFile(ctx: DeployContext, link: Link, source: string, target: Target, sha: string, known: string | null): Promise<Watch> {
  const near = nearOf(source, target)
  const watch: Watch = { restarts: null, tomcat: null }
  const [live, next] = [sh(target.live), sh(near)]
  // The lock keeps out other people with this app. This also protects a file that somebody has just copied there by hand.
  const unchanged = known === null ? `[ ! -e ${live} ]` : `[ "$(sha256sum < ${live} | cut -c1-64)" = ${known} ]`
  try {
    if (ctx.profile.deploymentType === 'TOMCAT') watch.tomcat = await watchTomcat(link.ssh, tomcatOf(ctx.profile))
    if (near !== source) await link.ssh.must(`cp -- ${sh(source)} ${next}`, 'Could not copy the file next to the live one', { timeoutMs: 180_000 })
    // mv within one folder is atomic: the service never sees half a file. A fresh time makes Tomcat notice a restored file too.
    const said = await link.ssh.must(
      `if [ -f ${live} ]; then chown --reference=${live} ${next} && chmod --reference=${live} ${next}; else chmod 644 ${next}; fi && touch -- ${next} && { ${unchanged} || { echo changed; exit 0; }; } && ${watch.tomcat ? `stat -c %s -- ${sh(tomcatOf(ctx.profile).log)} && ` : ''}mv -f -- ${next} ${live}`,
      'Could not replace the file and keep its owner. If another user owns it, turn on "Use sudo" for this server', { timeoutMs: 180_000 })
    if (said === 'changed') throw new UserError('The live file changed just before it was replaced.', 'Someone may have deployed by hand. Ask them, then compare again.')
    if (watch.tomcat && /^\d+$/.test(said)) watch.tomcat.position = Number(said)
  } catch (error) {
    if (!(error instanceof UnknownOutcomeError)) {
      if (near !== source) await link.ssh.exec(`rm -f -- ${next}`).catch(() => undefined)
      throw error
    }
    // The connection was lost at the worst moment. The live file itself says whether the move happened.
    ctx.log('The connection was lost while the file was being replaced. Looking at the server again…', 'warn')
    const now = await keepLooking(link, UNREACHABLE_MS, POLL_MS, async () => {
      // Without the waiting file a move that is still on its way fails, so the checksum below is final.
      await link.ssh.must(`rm -f -- ${next}`, 'Could not remove the waiting file')
      return { done: await remoteSha(link.ssh, target.live) }
    }, (waiting) => ctx.progress('replace', waiting), () => error)
    if (now !== sha) throw new NotReplacedError('The connection was lost before the file was replaced.', 'Try again.')
  }
  await link.ssh.exec(`rm -f -- ${next} ${sh(source)}`).catch(() => undefined)
  return watch
}

/** Every part can be repeated, so a lost connection only means trying again. */
async function restore(ctx: DeployContext, link: Link, target: Target, point: RestorePoint, known: string | null): Promise<Watch> {
  if (!point.backupPath || !point.previousSha256) throw new UserError('There is no backup to restore.')
  const staged = `${target.work}/restore-${ctx.id}`
  for (let turn = 1; ; turn++) {
    await again(ctx, link, async () => {
      await link.ssh.must(`cp -p -- ${sh(point.backupPath!)} ${sh(staged)}`, 'Could not read the backup', { timeoutMs: 180_000 })
      if ((await remoteSha(link.ssh, staged)) !== point.previousSha256) throw new UserError('The backup file is damaged, so it was not restored.')
      // The tag goes first: if it fails, the live file is still untouched.
      if (point.rollbackImage && point.imageName) await link.ssh.must(shJoin('docker', 'tag', point.rollbackImage, point.imageName), 'Could not restore the previous image')
    })
    try { return await putFile(ctx, link, staged, target, point.previousSha256, known) }
    catch (error) {
      if (!(error instanceof NotReplacedError) || turn === 3) throw error
      ctx.log('The old file was not put back yet. Trying again…', 'warn')
    }
  }
}

const again = <T>(ctx: DeployContext, link: Link, action: () => Promise<T>): Promise<T> =>
  keepTrying(link, UNREACHABLE_MS, POLL_MS, action, (waiting) => ctx.log(`Waiting: ${waiting}`, 'warn'))

/** The exact image a rollback must end up with. */
const savedImageId = async (ssh: SshSession, point: RestorePoint): Promise<string | null> =>
  point.rollbackImage ? ssh.must(shJoin('docker', 'image', 'inspect', '--format', '{{.Id}}', point.rollbackImage), 'The saved Docker image is gone') : null

export async function deploy(ctx: DeployContext, artifact: Artifact): Promise<void> {
  const { profile, signal } = ctx
  const link = { connect: ctx.connect } as Link
  let unlock = async (): Promise<void> => undefined
  let target!: Target
  const state: { incoming: string | null; point: RestorePoint | null; restart: RestartState; changing: boolean } = { incoming: null, point: null, restart: 'NOT_STARTED', changing: false }
  // Never built from local ids: another PC, or a new database, would use the same numbers again.
  const label = `${stamp()}-${randomBytes(4).toString('hex')}`

  try {
    await ctx.step('connect', async () => { link.ssh = await ctx.connect(); return { detail: `${ctx.server.username}@${ctx.server.host}` } })
    await ctx.step('target', async () => {
      unlock = await holdTarget(ctx, link)
      const found = await examine(ctx, link.ssh, artifact, await openApp(artifact.path, { withLibraries: true }))
      target = found.target
      if (artifact.comparedWith !== undefined && artifact.comparedWith !== target.currentSha) throw new UserError('The live file is not the one you compared with any more.', 'Someone may have deployed in the meantime. Ask them, then compare again.')
      const { problem, doubts, notes, added, changed, removed } = found.comparison
      if (problem) throw new UserError(problem)
      const warnings = [...doubts, ...notes]
      warnings.forEach((warning) => ctx.log(warning, 'warn'))
      if (target.currentSha !== null) ctx.log(`Compared with the live file: ${changed.length} changed, ${added.length} new, ${removed.length} removed.`)
      return { detail: warnings[0] ?? target.live, status: warnings.length > 0 ? 'WARNING' : 'SUCCESS' }
    })
    await ctx.step('upload', async () => {
      await link.ssh.must(`mkdir -p -- ${sh(`${target.work}/backups`)}`, 'Could not create the backup folder')
      const suffix = `${ctx.id}-${randomBytes(6).toString('hex')}`
      // With sudo the SSH user may not own the folder, so the file goes through /tmp first.
      state.incoming = ctx.server.useSudo ? `/tmp/deploy-manager-${suffix}` : `${target.work}/incoming-${suffix}`
      const started = Date.now()
      await link.ssh.upload(artifact.path, state.incoming, signal, (percent) => ctx.progress('upload', `${percent}%`))
      if (ctx.server.useSudo) {
        const staged = `${target.work}/incoming-${suffix}`
        await link.ssh.must(`mv -- ${sh(state.incoming)} ${sh(staged)}`, 'Could not move the uploaded file')
        state.incoming = staged
      }
      return { detail: `${(artifact.size / 1048576).toFixed(1)} MB in ${seconds(Date.now() - started)}` }
    })
    await ctx.step('verify', async () => {
      if ((await remoteSha(link.ssh, state.incoming!)) !== artifact.sha256) throw new UserError('The uploaded file does not match the build.', 'Try again. If it repeats, check the network and the server disk.')
      if (artifact.savedAs) {
        const saved = posix.join(profile.uploadDirectory!, artifact.savedAs)
        // A second name for the same file needs no space, and `ln` never replaces a file. The live WAR is a copy, so it cannot change this one.
        const done = await link.ssh.exec(`ln -- ${sh(state.incoming!)} ${sh(saved)} && chmod 644 -- ${sh(saved)}`)
        if (done.code === 0) { ctx.log(`Saved as ${saved}`); return { detail: artifact.savedAs } }
        ctx.log(`It could not be saved as ${saved}: ${done.stderr.trim()}`, 'warn')
        return { detail: 'Not saved in the upload folder', status: 'WARNING' }
      }
      return { detail: `SHA-256 ${artifact.sha256.slice(0, 12)}` }
    })
    await ctx.step('backup', async () => {
      if (target.currentSha === null) return { status: 'SKIPPED', detail: 'First deployment' }
      const backupPath = `${target.work}/backups/${label}-${profile.remoteFileName}`
      await link.ssh.must(`cp -p -- ${sh(target.live)} ${sh(backupPath)}`, 'Could not back up the current file')
      if ((await remoteSha(link.ssh, backupPath)) !== target.currentSha) throw new UserError('The live file changed while this deployment was being prepared.', 'Someone else may be deploying now. Ask them before you try again.')
      let rollbackImage: string | null = null
      const old = target.containers[0]
      if (profile.deploymentType === 'DOCKER_COMPOSE' && profile.rebuildImage && old) {
        rollbackImage = rollbackTag(label)
        await link.ssh.must(shJoin('docker', 'tag', old.imageId, rollbackImage), 'Could not keep the current image for rollback')
      }
      state.point = { backupPath, previousSha256: target.currentSha, imageName: target.imageName, rollbackImage, place: placeOf(profile, ctx.server) }
      return { detail: rollbackImage ? 'File and Docker image saved' : 'File saved' }
    })
    if (signal.aborted) throw new CancelledError()

    ctx.commit()
    state.changing = true
    // Going back to the very same WAR changes nothing, and would hide the older version that can still be restored.
    if (state.point && !(profile.deploymentType === 'TOMCAT' && target.currentSha === artifact.sha256)) ctx.saveRestorePoint(state.point)
    let watch!: Watch
    try {
      await ctx.step('replace', async () => {
        watch = await putFile(ctx, link, state.incoming!, target, artifact.sha256, target.currentSha)
        state.incoming = null
        // Tomcat reloads as soon as the file changes, so from here on it counts as restarted.
        if (profile.deploymentType === 'TOMCAT') state.restart = 'ENDED'
        return { detail: target.live }
      })
      await ctx.step('restart', async () => {
        await keepOldLog(ctx, link.ssh, target)
        if (profile.deploymentType !== 'TOMCAT') state.restart = 'UNKNOWN'
        try { await restart(ctx, link, target, 'NEW') }
        catch (error) { if (!(error instanceof UnknownOutcomeError)) state.restart = 'ENDED'; throw error }
        state.restart = 'ENDED'
        return profile.deploymentType === 'TOMCAT' ? { detail: 'Tomcat reloads it' } : undefined
      })
      await ctx.step('health', () => waitHealthy(ctx, link, watch, () => proveOutcome(ctx, link.ssh, target, { sha: artifact.sha256, imageId: null })))
    } catch (error) {
      // When the server cannot be reached, nobody knows how it is, so nothing may be undone.
      throw await recover(ctx, link, target, state.point, error instanceof UnknownOutcomeError ? 'UNKNOWN' : state.restart, artifact.sha256, error)
    }
    await finishUp(ctx, link.ssh, target, label).catch((error) => ctx.log(`Deployed, but tidying up failed: ${messageOf(error)}`, 'warn'))
  } catch (error) {
    throw state.changing ? error : untouched(error)
  } finally {
    if (link.ssh) {
      if (state.incoming) await link.ssh.exec(`rm -f -- ${sh(state.incoming)} ${sh(nearOf(state.incoming, target))}`).catch(() => undefined)
      await unlock()
      link.ssh.close()
    }
  }
}

export type RestartState = 'NOT_STARTED' | 'UNKNOWN' | 'ENDED'
export type LiveFile = 'OLD' | 'NEW' | 'OTHER'
export type Recovery = 'WAIT' | 'FOREIGN' | 'NOTHING' | 'FILE_ONLY' | 'LEAVE' | 'FULL'

/** Decides what may safely be put back after a failed deployment. */
export function recoveryFor(facts: { restart: RestartState; live: LiveFile; oldContainerRunning: boolean; workedBefore: boolean; autoRollback: boolean }): Recovery {
  // The restart may still be going on, and would race with anything done now.
  if (facts.restart === 'UNKNOWN') return 'WAIT'
  // Someone else deployed in the meantime. Their file must never be overwritten.
  if (facts.live === 'OTHER') return 'FOREIGN'
  if (facts.restart === 'NOT_STARTED') return facts.live === 'OLD' ? 'NOTHING' : 'FILE_ONLY'
  if (facts.oldContainerRunning) return 'FILE_ONLY'
  // Going back to a version that did not work either only means more downtime.
  return facts.autoRollback && facts.workedBefore ? 'FULL' : 'LEAVE'
}

/** The commands that put the old version back without this app. */
function byHand(profile: DeploymentProfile, target: Target, point: RestorePoint): string {
  const commands = [`cp ${sh(point.backupPath!)} ${sh(target.live)}`]
  if (point.rollbackImage && point.imageName) commands.push(shJoin('docker', 'tag', point.rollbackImage, point.imageName))
  if (profile.deploymentType === 'DOCKER_COMPOSE') commands.push(composeCommand(profile, 'up', '-d', point.rollbackImage ? '--no-build' : '--build', '--force-recreate', '--no-deps', profile.composeService!))
  if (profile.deploymentType === 'SYSTEMD') commands.push(shJoin('systemctl', 'restart', '--', profile.systemdService!))
  return `To put the old version back by hand, run on the server: ${commands.join(' && ')}`
}

/** Puts the server back after a failed deployment. The message starts with the state of the live site. */
async function recover(ctx: DeployContext, link: Link, target: Target, point: RestorePoint | null, restartState: RestartState, newSha: string, cause: unknown): Promise<Error> {
  const reason = messageOf(cause)
  const hint = cause instanceof UserError ? cause.hint : null
  ctx.log(reason, 'error')
  if (restartState === 'UNKNOWN') {
    return new UserError(`It is NOT known whether the site is up. Nothing was undone, because the restart may still be running. ${reason}`, `Press Status on the profile in a few minutes.${point ? ' If the service does not work, use Roll back in Deployment History.' : ''}`)
  }
  if (!point && restartState === 'NOT_STARTED') return new UserError(`Nothing was deployed. ${reason}`, hint)
  if (!point) return new UserError(`The new version is in place but does not work, and there is no earlier version to go back to. ${reason}`, hint)
  try {
    const old = new Set(target.containers.map((container) => container.id))
    const { live, sha, oldContainerRunning } = await again(ctx, link, async () => {
      const now = await remoteSha(link.ssh, target.live)
      const running = old.size > 0 && (await composeContainers(link.ssh, ctx.profile)).some((container) => old.has(container.id) && container.running)
      return { live: (now === newSha && now !== point.previousSha256 ? 'NEW' : now === point.previousSha256 ? 'OLD' : 'OTHER') as LiveFile, sha: now, oldContainerRunning: running }
    })
    // Tomcat reloads as soon as the file changes, whatever step the run had reached.
    const restarted = ctx.profile.deploymentType === 'TOMCAT' && live === 'NEW' ? 'ENDED' : restartState
    switch (recoveryFor({ restart: restarted, live, oldContainerRunning, workedBefore: target.workedBefore, autoRollback: ctx.profile.autoRollback })) {
      case 'NOTHING':
        ctx.clearRestorePoint()
        return new UserError(`The live site was not touched. ${reason}`, hint)
      case 'FOREIGN':
        ctx.clearRestorePoint()
        return new UserError(`Someone else replaced ${target.live} during this deployment, so their file was left alone. ${reason}`, `Check Status and ask your colleagues. The version from before is saved at ${point.backupPath}.`)
      case 'FILE_ONLY':
        await restore(ctx, link, target, point, sha)
        ctx.clearRestorePoint()
        return new UserError(`The old version kept running, and its file was put back. ${reason}`, hint)
      case 'LEAVE':
        return new UserError(`The new version is in place but does not work. ${target.workedBefore ? 'Automatic rollback is off.' : 'The service did not work before this deployment either, so the old version was not put back.'} ${reason}`, 'To undo it, use Roll back in Deployment History.')
      case 'FULL': break
      default: throw new Error('Unexpected recovery')
    }
    ctx.log('Restoring the previous version…', 'warn')
    const imageId = await again(ctx, link, () => savedImageId(link.ssh, point))
    const watch = await restore(ctx, link, target, point, sha)
    await restart(ctx, link, target, point.rollbackImage ? 'OLD_IMAGE' : 'OLD_FILE')
    const { detail } = await waitHealthy(ctx, link, watch, () => proveOutcome(ctx, link.ssh, target, { sha: point.previousSha256!, imageId }))
    ctx.clearRestorePoint()
    ctx.log(`Previous version restored: ${detail}`, 'ok')
    return new UserError(`The new version failed. The old version is back and works. ${reason}`, hint)
  } catch (error) {
    return new UserError(`THE SITE MAY BE DOWN. The new version failed, and putting the old one back was not confirmed: ${messageOf(error)} First problem: ${reason}`, `Check the site now. ${byHand(ctx.profile, target, point)}`)
  }
}

/** Leaves a record on the server and removes old backups made by this app. */
async function finishUp(ctx: DeployContext, ssh: SshSession, target: Target, label: string): Promise<void> {
  await ssh.must(`printf '%s\\n' ${sh(JSON.stringify(ctx.manifest))} > ${sh(recordOf(ctx, target))}`, 'Could not write the release record')
  const names = (await ssh.must(`ls -1 -- ${sh(`${target.work}/backups`)}`, 'Could not list backups')).split('\n')
  const expired = expiredBackups(names, ctx.profile.remoteFileName, KEEP_BACKUPS, label)
  if (expired.length === 0) return
  await ssh.must(`rm -f -- ${expired.map((item) => sh(`${target.work}/backups/${item.name}`)).join(' ')}`, 'Could not remove old backups')
  if (ctx.profile.deploymentType === 'DOCKER_COMPOSE') {
    for (const item of expired) await ssh.exec(shJoin('docker', 'image', 'rm', rollbackTag(item.label)))
  }
}

/** Oldest first by the time in the name. Only names this app created for this exact file count, and never the newest backup. */
export function expiredBackups(names: string[], fileName: string, keep: number, current: string): { name: string; label: string }[] {
  const pattern = new RegExp(`^(\\d{8}T\\d{6}-[0-9a-f]{8})-${fileName.replace(/[.+]/g, '\\$&')}$`)
  return names.flatMap((name) => { const label = pattern.exec(name)?.[1]; return label && label !== current ? [{ name, label }] : [] })
    .sort((a, b) => b.label.localeCompare(a.label)).slice(keep - 1)
}

export async function rollback(ctx: DeployContext, point: RestorePoint, deployedSha: string): Promise<void> {
  const link = { connect: ctx.connect } as Link
  let unlock = async (): Promise<void> => undefined
  let target!: Target
  let imageId: string | null = null
  let changing = false
  try {
    await ctx.step('connect', async () => { link.ssh = await ctx.connect(); return { detail: `${ctx.server.username}@${ctx.server.host}` } })
    await ctx.step('target', async () => {
      unlock = await holdTarget(ctx, link)
      target = await checkTarget(ctx, link.ssh, 0)
      // The previous file is already there when an earlier rollback stopped halfway, so it can be tried again.
      if (target.currentSha !== deployedSha && target.currentSha !== point.previousSha256) throw new UserError('The file on the server changed after this deployment, so it was not rolled back.', 'Someone may have deployed by hand. Check the server first.')
      imageId = await savedImageId(link.ssh, point)
      return { detail: target.live }
    })
    ctx.commit()
    changing = true
    let watch!: Watch
    await ctx.step('replace', async () => { watch = await restore(ctx, link, target, point, target.currentSha); return { detail: 'Previous file restored' } })
    await ctx.step('restart', async () => { await keepOldLog(ctx, link.ssh, target); await restart(ctx, link, target, point.rollbackImage ? 'OLD_IMAGE' : 'OLD_FILE') })
    await ctx.step('health', () => waitHealthy(ctx, link, watch, () => proveOutcome(ctx, link.ssh, target, { sha: point.previousSha256!, imageId })))
    await link.ssh.must(`printf '%s\\n' ${sh(JSON.stringify(ctx.manifest))} > ${sh(recordOf(ctx, target))}`, 'Could not write the release record')
      .catch((error) => ctx.log(messageOf(error), 'warn'))
  } catch (error) {
    if (!changing) throw untouched(error)
    throw new UserError(`THE SITE MAY BE DOWN. The rollback was not confirmed: ${messageOf(error)}`, `Press Status on the profile. You can try Roll back again. ${byHand(ctx.profile, target, point)}`)
  } finally {
    await unlock()
    link.ssh?.close()
  }
}
