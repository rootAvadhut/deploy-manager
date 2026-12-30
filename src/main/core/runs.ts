import { randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, type WriteStream } from 'node:fs'
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { stampedName } from '@shared/names'
import type {
  ArtifactCandidate, BuildRecord, BuildRequest, DeploymentProfile, EventMap, GitInfo, LiveComparison, LogLine, Project, Received, ReceivedFit, ReceivedSource, RunRequest, RunState, RunStep, Server, Stage, StepStatus
} from '@shared/types'
import type { Store } from '../db/store'
import { findArtifacts, inspectArtifact, openApp, selectArtifact, sha256File, verifyApp, type ArtifactFacts } from './artifact'
import { parseProgress, prepareBuild, producesArtifact, runBuild } from './build'
import { checkTargets, deploy, DEPLOY_STEPS, examine, livePath, placeOf, rollback, ROLLBACK_STEPS, type DeployContext } from './deploy'
import { inspectProject } from './discovery'
import { CancelledError, messageOf, untouched, UserError } from './errors'
import { readGitInfo } from './git'
import { lockOf, Reservation, type Claim } from './lock'
import { fitsOf } from '@shared/fits'
import { downloadDrive, findApps, parseDriveLink, type ReceivedApp } from './received'
import { redact, stripAnsi } from './redact'
import { SshSession } from './ssh'
import { detectTools } from './tools'

type StepName = Pick<RunStep, 'key' | 'label' | 'group'>
const named = (steps: [key: string, label: string][]): StepName[] => steps.map(([key, label]) => ({ key, label }))
const BUILD_STEPS = named([['build', 'Build project'], ['artifact', 'Find the JAR']])
/** Steps of several services share one run, so each gets its own keys. */
const prefixOf = (profile: DeploymentProfile, all: DeploymentProfile[]): string => (all.length > 1 ? `${profile.id}:` : '')
const deploySteps = (profiles: DeploymentProfile[]): StepName[] => profiles.flatMap((profile) =>
  named(DEPLOY_STEPS).map((step) => (profiles.length > 1 ? { key: prefixOf(profile, profiles) + step.key, label: step.label, group: profile.name } : step)))
const MEMORY_LINES = 6_000
const OLD_LOG_DAYS = 30
/** A forgotten question must not keep other people away from a live service. */
const ANSWER_MINUTES = 10

export interface RunDependencies {
  store: Store
  dataDir: string
  secretFor(serverId: number): string | null
  answerMinutes?: number
  emit<K extends keyof EventMap>(event: K, payload: EventMap[K]): void
}

interface ActiveRun {
  state: RunState
  lines: LogLine[]
  pending: LogLine[]
  timer: NodeJS.Timeout | null
  files: WriteStream[]
  controller: AbortController
  secrets: string[]
  choose: ((path: string) => void) | null
  /** The services of this run, from before the build until each of them is finished. */
  reservation: Reservation | null
}

/** A single-module project goes by its folder: Globex and Client One both call their module "crm-api". */
const serviceName = (projectName: string, module: { path: string; name: string } | undefined): string => (module?.path ? module.name : projectName)
/** What must be typed before production is changed: the profile name, or the server name when several services go at once. */
export const confirmationPhrase = (profiles: DeploymentProfile[], server: Server): string | null =>
  server.environment !== 'PRODUCTION' && profiles.every((profile) => profile.environment !== 'PRODUCTION') ? null : profiles.length === 1 ? profiles[0]!.name : server.name

export class RunManager {
  private readonly runs = new Map<string, ActiveRun>()
  private readonly busy = new Set<string>()

  constructor(private readonly deps: RunDependencies) {
    mkdirSync(join(deps.dataDir, 'logs'), { recursive: true })
    mkdirSync(join(deps.dataDir, 'artifacts'), { recursive: true })
    // Half-finished downloads from a run that was cut off when the app closed.
    rmSync(join(deps.dataDir, 'incoming'), { recursive: true, force: true })
  }

  list(): RunState[] { return [...this.runs.values()].map((run) => run.state).reverse() }
  log(runId: string): LogLine[] { return this.runs.get(runId)?.lines ?? [] }
  get active(): boolean { return [...this.runs.values()].some((run) => run.state.status === 'RUNNING') }
  get deploying(): boolean { return [...this.runs.values()].some((run) => run.state.status === 'RUNNING' && !run.state.cancellable) }
  logPath(kind: 'build' | 'deployment', id: number): string { return join(this.deps.dataDir, 'logs', `${kind}-${id}.log`) }
  oldLogPath(deploymentId: number): string { return join(this.deps.dataDir, 'logs', `before-${deploymentId}.log`) }

  cancel(runId: string): void {
    const run = this.runs.get(runId)
    if (!run || run.state.status !== 'RUNNING') return
    if (!run.state.cancellable) throw new UserError('The server is already being changed, so this can no longer be cancelled.', 'Let it finish. You can roll back afterwards.')
    run.controller.abort()
  }

  chooseArtifact(runId: string, path: string): void {
    const run = this.runs.get(runId)
    if (!run?.choose || !run.state.artifactChoices.some((choice) => choice.path === path && choice.runnable)) throw new UserError('This file cannot be chosen for this run.')
    run.choose(path)
  }

  async start(request: RunRequest): Promise<RunState> {
    const { store } = this.deps
    const project = store.project(request.build.projectId)
    const modules = request.build.modulePaths.map((path) => project.modules.find((item) => item.path === path))
    if (request.build.modulePaths.some((path, index) => !modules[index] && path !== '')) throw new UserError('A chosen module is no longer part of the project. Refresh the project.')
    const profiles = request.profileIds.map((id) => store.profile(id))
    if (profiles.length > 0) {
      this.checkTogether(profiles, request)
      if (!producesArtifact(request.build)) throw new UserError('This build action does not create a JAR, so there would be nothing to deploy.', 'Use Clean and Package.')
      this.confirm(profiles, request.confirmation)
    }
    const build = { ...request.build, mavenProfiles: [...new Set([...request.build.mavenProfiles, ...profiles.flatMap((profile) => profile.mavenProfiles)])] }
    const server = profiles[0] ? store.server(profiles[0].serverId) : null
    const locks = [`build:${project.path.toLowerCase()}`, ...(server ? [`server:${server.id}`] : [])]
    const names = modules.map((module) => serviceName(project.name, module))
    const what = names.length > 3 ? `${names.length} services` : names.join(', ')
    const steps = server ? [{ key: 'access', label: 'Check the server' }, ...BUILD_STEPS, ...deploySteps(profiles)] : producesArtifact(build) ? BUILD_STEPS : BUILD_STEPS.slice(0, 1)
    return this.launch(server ? 'BUILD_AND_DEPLOY' : 'BUILD', server ? `${what} to ${server.name}` : what, steps, locks, async (run) => {
      const before = new Map<number, string | null>()
      // A wrong password or folder shows up now, not after a five minute build. So does another person who is deploying the same service.
      const prepare = async (): Promise<BuildRecord[]> => {
        if (server) await this.step(run, 'access', async () => {
          run.reservation = await this.reserve(run, profiles, 'BUILD')
          this.write(run, 'Other people who use this app now see that you are deploying this.')
          const ssh = await this.connect(run, server.id)
          try {
            const warnings: string[] = []
            let done = 0
            await checkTargets(profiles, server, ssh, 0, (profile, target) => {
              before.set(profile.id, target.currentSha)
              for (const warning of target.warnings) { warnings.push(warning); this.write(run, `${profile.name}: ${warning}`, 'warn') }
              this.progress(run, 'access', `${++done} of ${profiles.length} checked`)
            })
            return { detail: warnings[0] ?? (profiles.length > 1 ? `${profiles.length} services found` : server.name), status: warnings.length > 0 ? 'WARNING' : 'SUCCESS' }
          } finally { ssh.close() }
        })
        return this.build(run, build)
      }
      try {
        const builds = await prepare().catch((error: unknown) => { throw server ? untouched(error) : error })
        run.reservation?.show('WAIT')
        if (server) await this.deployAll(run, profiles.map((profile) => ({ profile, build: builds.find((build) => build.modulePath === profile.modulePath)!, comparedWith: before.get(profile.id) })))
      } finally { await run.reservation?.close() }
    }, profiles)
  }

  /** One run uses one clone, one server and one Maven command, and touches each service once. */
  private checkTogether(profiles: DeploymentProfile[], request: RunRequest): void {
    const [first] = profiles
    if (profiles.some((profile) => profile.projectId !== request.build.projectId)) throw new UserError('A deployment profile belongs to a different project.')
    if (profiles.length !== request.build.modulePaths.length || request.build.modulePaths.some((path) => !profiles.some((profile) => profile.modulePath === path))) throw new UserError('Every chosen service needs exactly one deployment profile.')
    if (profiles.some((profile) => profile.serverId !== first!.serverId)) throw new UserError('These services go to different servers. Deploy them in separate runs.')
    const mavenProfiles = (profile: DeploymentProfile): string => [...profile.mavenProfiles].sort().join()
    if (profiles.some((profile) => mavenProfiles(profile) !== mavenProfiles(first!))) throw new UserError('These services need different Maven profiles, so one build cannot make them all. Deploy them in separate runs.')
    const server = this.deps.store.server(first!.serverId)
    if (new Set(profiles.map((profile) => placeOf(profile, server))).size !== profiles.length) throw new UserError('Two of these profiles replace the same file on the server.')
  }

  /** `comparedWith` is the live file the user saw this one compared with. */
  async startDeploy(buildId: number, profileId: number, confirmation: string | null, comparedWith: string | null): Promise<RunState> {
    const build = this.deps.store.build(buildId)
    const profile = this.deps.store.profile(profileId)
    if (!build.received && (profile.projectPath.toLowerCase() !== build.projectPath.toLowerCase() || profile.modulePath !== build.modulePath)) throw new UserError('This deployment profile belongs to a different project or module.')
    this.confirm([profile], confirmation)
    return this.launch('DEPLOY', `${build.artifactName} to ${profile.serverName}`, deploySteps([profile]), [`server:${profile.serverId}`], (run) => this.deployAll(run, [{ profile, build, comparedWith }]), [profile])
  }

  /** Which deployment profiles a received file belongs to. */
  fits(build: BuildRecord): ReceivedFit[] { return fitsOf(build, this.deps.store.profiles(), this.deps.store.projects()) }

  /** Checks the server and compares a stored file with the live one. Read-only. */
  async compare(buildId: number, profileId: number): Promise<LiveComparison> {
    const { store, secretFor } = this.deps
    const build = store.build(buildId)
    const profile = store.profile(profileId)
    await this.assertDeployable(build, profile)
    const server = store.server(profile.serverId)
    const ssh = await SshSession.connect(server, secretFor(server.id))
    try {
      const artifact = { size: build.artifactSize!, sha256: build.artifactSha256!, bakedProfile: build.artifactBakedProfile }
      return (await examine({ profile, server }, ssh, artifact, await openApp(build.artifactPath!, { withLibraries: true }))).comparison
    } finally { ssh.close() }
  }

  /** Reads what another developer sent, and stores each app in it like a build, so it is deployed and rolled back the same way. */
  receive(source: ReceivedSource): RunState {
    const { dataDir } = this.deps
    const drive = 'link' in source ? parseDriveLink(source.link) : null
    const steps = named([...(drive ? [['download', 'Download from Google Drive'] as [string, string]] : []), ['open', 'Open the file'], ['check', 'Check the JAR or WAR']])
    return this.launch('RECEIVE', 'path' in source ? basename(source.path) : 'File from Google Drive', steps, [], async (run) => {
      const { signal } = run.controller
      const folder = join(dataDir, 'incoming', run.state.id)
      await mkdir(folder, { recursive: true })
      try {
        let path = 'path' in source ? source.path : ''
        if (drive) await this.step(run, 'download', async () => {
          this.write(run, drive.link)
          path = await downloadDrive(drive, folder, signal, (text) => this.progress(run, 'download', text))
          return { detail: basename(path) }
        })
        let apps: ReceivedApp[] = []
        await this.step(run, 'open', async () => {
          this.write(run, path)
          apps = await findApps(path, folder, signal)
          return { detail: apps.map((app) => app.name).join(', ') }
        })
        await this.step(run, 'check', async () => {
          for (const app of apps) await verifyApp(app.path, signal)
          const checked = await Promise.all(apps.map(async (app) => ({ ...app, facts: await inspectArtifact(app.path) })))
          for (const { name, facts } of checked) this.write(run, facts.runnable ? `${name}: ${facts.artifactId ?? 'service unknown'}, starts ${facts.startClass}${facts.bakedProfile ? `, Spring profile ${facts.bakedProfile}` : ''}` : `${name} cannot run on its own, so it is left out.`, facts.runnable ? 'info' : 'warn')
          const usable = checked.filter((app) => app.facts.runnable)
          if (usable.length === 0) throw new UserError('This file cannot run on its own, so it cannot be deployed.', 'Ask the developer for the JAR or WAR that the Spring Boot Maven plugin makes in the target folder.')
          for (const app of usable) {
            if (signal.aborted) throw new CancelledError()
            run.state.buildIds.push(await this.keepReceived(run, app, { file: `${basename(path)}${app.folder ? `, folder ${app.folder}` : ''}`, link: drive?.link ?? null, artifactId: app.facts.artifactId, madeAt: app.facts.madeAt, settings: app.facts.settings }))
          }
          return { detail: usable.length === 1 ? usable[0]!.facts.artifactId ?? usable[0]!.name : `${usable.length} files` }
        })
      } finally { await rm(folder, { recursive: true, force: true }) }
    })
  }

  private async keepReceived(run: ActiveRun, app: { path: string; name: string; facts: ArtifactFacts }, received: Received): Promise<number> {
    const { store, dataDir } = this.deps
    const started = Date.now()
    const before = await sha256File(app.path)
    const known = store.received().find((item) => item.artifactAvailable && item.artifactSha256 === before && item.artifactName === app.name)
    if (known) { this.write(run, `${app.name} was received before, on ${new Date(known.startedAt).toLocaleString()}. It is the same file.`, 'warn'); return known.id }
    const service = app.facts.artifactId ?? app.name
    const id = store.startBuild({ projectId: null, projectName: service, projectPath: '', modulePath: service, branch: null, commit: null, dirtyFiles: 0, command: `Received ${received.file}`, received })
    try {
      const folder = join(dataDir, 'artifacts', String(id))
      const copy = join(folder, app.name)
      await mkdir(folder, { recursive: true })
      // An unpacked file is ours and is moved. A file the user chose is copied, and stays where it is.
      const ours = app.path.startsWith(join(dataDir, 'incoming'))
      await (ours ? rename(app.path, copy) : copyFile(app.path, copy))
      const sha256 = ours ? before : await sha256File(copy)
      if (sha256 !== before) throw new UserError('The file changed while it was being copied.', 'Try again.')
      store.setBuildArtifact(id, { path: copy, name: app.name, version: app.facts.version, size: (await stat(copy)).size, sha256, bakedProfile: app.facts.bakedProfile })
      store.finishBuild(id, 'SUCCESS', Date.now() - started, null)
      this.write(run, `${app.name}: SHA-256 ${sha256}`)
    } catch (error) { store.finishBuild(id, 'FAILED', Date.now() - started, messageOf(error)); throw error }
    for (const old of store.expireArtifacts('', service, store.settings().keepArtifacts)) await rm(join(dataDir, 'artifacts', String(old)), { recursive: true, force: true })
    return id
  }

  async startRollback(deploymentId: number, confirmation: string | null): Promise<RunState> {
    const { store } = this.deps
    const deployment = store.deployment(deploymentId)
    const point = store.restorePoint(deploymentId)
    if (!deployment.canRollback || !point || deployment.profileId === null) throw new UserError('Only the newest deployment of a profile can be rolled back, and only when a backup exists.')
    const profile = store.profile(deployment.profileId)
    if (point.place !== placeOf(profile, store.server(profile.serverId))) {
      throw new UserError(`This profile was changed after that deployment, so the old version no longer belongs there. It came from ${point.place}.`, 'Set the profile back to that place to roll back.')
    }
    this.confirm([profile], confirmation)
    return this.launch('ROLLBACK', `Roll back ${profile.name}`, named(ROLLBACK_STEPS), [`server:${profile.serverId}`], async (run) => {
      const id = store.startDeployment({ kind: 'ROLLBACK', build: null, rollbackOf: deployment, profile, artifactName: deployment.artifactName, artifactSha256: point.previousSha256! })
      await this.record(run, id, async () => {
        const context = this.context(run, id, profile, { action: 'rollback', profile: profile.name, undoneDeployment: deployment.id, sha256: point.previousSha256, at: new Date().toISOString() })
        await rollback(context, point, deployment.artifactSha256)
        store.clearRestorePoint(deployment.id)
      })
    }, [profile])
  }

  private confirm(profiles: DeploymentProfile[], confirmation: string | null): void {
    const phrase = confirmationPhrase(profiles, this.deps.store.server(profiles[0]!.serverId))
    if (phrase !== null && confirmation?.trim() !== phrase) throw new UserError(`This is a production deployment. Type "${phrase}" to confirm it.`)
  }

  private launch(kind: RunState['kind'], title: string, steps: StepName[], locks: string[], work: (run: ActiveRun) => Promise<void>, profiles: DeploymentProfile[] = []): RunState {
    const taken = locks.find((lock) => this.busy.has(lock))
    if (taken) throw new UserError(taken.startsWith('build:') ? 'A build is already running in this clone.' : 'Another deployment to this server is running.', 'Wait for it to finish.')
    locks.forEach((lock) => this.busy.add(lock))
    const run: ActiveRun = {
      state: {
        id: randomUUID(), title, kind, status: 'RUNNING', startedAt: new Date().toISOString(), finishedAt: null, error: null, hint: null, buildIds: [], profileIds: profiles.filter((profile) => profile.deploymentType !== 'CUSTOM').map((profile) => profile.id),
        cancellable: true, artifactChoices: [], steps: steps.map((step) => ({ ...step, status: 'PENDING', detail: null }))
      },
      lines: [], pending: [], timer: null, files: [], controller: new AbortController(), secrets: [], choose: null, reservation: null
    }
    this.runs.set(run.state.id, run)
    for (const old of [...this.runs.values()].filter((item) => item.state.status !== 'RUNNING').slice(0, -10)) this.runs.delete(old.state.id)
    void work(run)
      .then(() => { run.state.status = 'SUCCESS'; this.write(run, 'Finished successfully.', 'ok') })
      .catch((error: unknown) => {
        run.state.status = error instanceof CancelledError ? 'CANCELLED' : 'FAILED'
        run.state.error = redact(messageOf(error), run.secrets)
        run.state.hint = error instanceof UserError ? error.hint : null
        this.write(run, run.state.error, 'error')
        for (const step of run.state.steps) if (step.status === 'PENDING') step.status = 'SKIPPED'
      })
      .finally(() => {
        locks.forEach((lock) => this.busy.delete(lock))
        run.state.finishedAt = new Date().toISOString()
        run.state.cancellable = false
        run.state.artifactChoices = []
        this.flush(run)
        this.openLog(run, [])
        this.publish(run)
      })
    this.publish(run)
    return run.state
  }

  /** One Maven command for all chosen modules. Returns one record per module, because each has its own JAR. */
  private async build(run: ActiveRun, request: BuildRequest): Promise<BuildRecord[]> {
    const { store, dataDir } = this.deps
    const stored = store.project(request.projectId)
    const started = Date.now()
    // Read the build files again: another branch can have other modules or file names.
    const fresh = await inspectProject(stored.path, request.mavenProfiles)
    store.saveProject(await inspectProject(stored.path))
    const chosen = request.modulePaths.map((path) => ({ path, module: fresh.modules.find((item) => item.path === path) }))
    const missing = chosen.find(({ path, module }) => !module && path !== '')
    if (missing) throw new UserError(`The module "${missing.path}" does not exist on branch ${fresh.git?.branch ?? '(unknown)'}.`)
    const project: Project = { ...fresh, id: stored.id, createdAt: stored.createdAt, status: 'READY', statusMessage: null }
    const settings = store.settings()
    const prepared = await prepareBuild(project, request, settings, (await detectTools(settings)).javaHome)
    const builds = chosen.map(({ path, module }) => ({
      path, module, id: store.startBuild({
        projectId: stored.id, projectName: serviceName(stored.name, module), projectPath: stored.path, modulePath: path,
        branch: fresh.git?.branch ?? null, commit: fresh.git?.commit ?? null, dirtyFiles: fresh.git?.dirtyFiles ?? 0, command: redact(prepared.display)
      })
    }))
    run.state.buildIds = builds.map((build) => build.id)
    this.openLog(run, builds.map((build) => this.logPath('build', build.id)))
    const finish = (status: 'SUCCESS' | 'FAILED' | 'CANCELLED', error: string | null): void => builds.forEach((build) => store.finishBuild(build.id, status, Date.now() - started, error))
    try {
      await this.step(run, 'build', async () => {
        this.write(run, `${stored.path}`, 'info')
        this.write(run, `Branch ${fresh.git?.branch ?? '(none)'}, commit ${fresh.git?.commitShort ?? '(none)'}, ${fresh.git?.dirtyFiles ?? 0} uncommitted files`, 'info')
        this.write(run, prepared.display, 'cmd')
        const outcome = await runBuild(prepared, stored.path, run.controller.signal, (line, level) => {
          const progress = parseProgress(line)
          if (progress) this.progress(run, 'build', `${progress.module}, ${progress.index} of ${progress.total}`)
          this.write(run, line, level)
        })
        if (outcome.exitCode !== 0) throw new UserError(outcome.errors[0] ?? `The build failed with exit code ${outcome.exitCode}.`, outcome.hint)
        return { detail: `${Math.round((Date.now() - started) / 1000)}s` }
      })
      if (producesArtifact(request)) {
        await this.step(run, 'artifact', async () => {
          await this.assertSourceUnchanged(stored.path, fresh.git)
          const found: string[] = []
          for (const build of builds) found.push(await this.keepArtifact(run, build.id, join(stored.path, build.path), build.module?.expectedArtifact ?? null, started))
          return { detail: found.length > 1 ? `${found.length} files` : found[0]! }
        })
        for (const build of builds) {
          for (const id of store.expireArtifacts(stored.path, build.path, settings.keepArtifacts)) await rm(join(dataDir, 'artifacts', String(id)), { recursive: true, force: true })
        }
      }
      finish('SUCCESS', null)
      return builds.map((build) => store.build(build.id))
    } catch (error) {
      finish(error instanceof CancelledError ? 'CANCELLED' : 'FAILED', redact(messageOf(error)))
      throw error
    }
  }

  /** Finds the JAR of one module and keeps a copy, so a later build in the same clone cannot change what is deployed. */
  private async keepArtifact(run: ActiveRun, buildId: number, moduleDir: string, expected: string | null, builtAfter: number): Promise<string> {
    const directories = [moduleDir, join(moduleDir, 'target'), join(moduleDir, 'build', 'libs'), ...(expected ? [dirname(expected)] : [])]
    const candidates = await findArtifacts(directories, builtAfter, expected)
    for (const item of candidates) this.write(run, `Found ${item.path} (${(item.size / 1048576).toFixed(1)} MB, ${item.runnable ? 'runnable' : 'not runnable'})`)
    const artifact = selectArtifact(candidates) ?? (await this.askForArtifact(run, candidates))
    const folder = join(this.deps.dataDir, 'artifacts', String(buildId))
    const copy = join(folder, artifact.fileName)
    await mkdir(folder, { recursive: true })
    await copyFile(artifact.path, copy)
    const [sha256, original] = await Promise.all([sha256File(copy), sha256File(artifact.path)])
    if (sha256 !== original) throw new UserError('The JAR changed while it was being copied. Build again.')
    const facts = await inspectArtifact(copy)
    this.deps.store.setBuildArtifact(buildId, { path: copy, name: artifact.fileName, version: facts.version, size: artifact.size, sha256, bakedProfile: facts.bakedProfile })
    return artifact.path
  }

  private async assertSourceUnchanged(path: string, before: GitInfo | null): Promise<void> {
    const after = await readGitInfo(path)
    if (before?.commit !== after?.commit || before?.branch !== after?.branch) {
      throw new UserError(`The branch or commit changed while building (${before?.branch} to ${after?.branch}).`, 'Build again so the JAR matches one known commit.')
    }
  }

  private async askForArtifact(run: ActiveRun, candidates: ArtifactCandidate[]): Promise<ArtifactCandidate> {
    const { answerMinutes = ANSWER_MINUTES } = this.deps
    run.state.artifactChoices = candidates.filter((candidate) => candidate.runnable)
    this.progress(run, 'artifact', `Several runnable files were built. Choose one${run.reservation ? ` within ${answerMinutes} minutes, because nobody else can deploy this service meanwhile` : ''}.`)
    run.reservation?.show('ANSWER')
    let limit: NodeJS.Timeout | undefined
    const path = await new Promise<string>((resolve, reject) => {
      run.choose = resolve
      run.controller.signal.addEventListener('abort', () => reject(new CancelledError()), { once: true })
      if (run.reservation) limit = setTimeout(() => reject(new UserError(`Nobody chose a file within ${answerMinutes} minutes, so this run was stopped. Other people can deploy the service again.`, 'Start it again when you have time to choose.')), answerMinutes * 60_000)
    }).finally(() => { clearTimeout(limit); run.choose = null })
    run.reservation?.show('BUILD')
    run.state.artifactChoices = []
    return candidates.find((candidate) => candidate.path === path)!
  }

  /** One service after the other. Each must be healthy before the next one is touched, and a failure stops the rest. */
  private async deployAll(run: ActiveRun, pairs: { profile: DeploymentProfile; build: BuildRecord; comparedWith?: string | null }[]): Promise<void> {
    const profiles = pairs.map((pair) => pair.profile)
    for (const { profile, build } of pairs) await this.assertDeployable(build, profile)
    for (const [index, { profile, build, comparedWith }] of pairs.entries()) {
      try {
        run.state.cancellable = true
        if (run.controller.signal.aborted) throw new CancelledError()
        await this.deployBuild(run, build, profile, prefixOf(profile, profiles), comparedWith)
      } catch (error) {
        const list = (label: string, part: typeof pairs): string => (part.length > 0 ? ` ${label}: ${part.map((item) => item.profile.name).join(', ')}.` : '')
        const others = list('Already deployed and still running', pairs.slice(0, index)) + list('Not started', pairs.slice(index + 1))
        if (!others) throw error
        const message = `${profile.name}: ${messageOf(error)}${others}`
        throw error instanceof CancelledError ? new CancelledError(message) : new UserError(message, error instanceof UserError ? error.hint : null)
      }
    }
  }

  private async assertDeployable(build: BuildRecord, profile: DeploymentProfile): Promise<void> {
    if (build.status !== 'SUCCESS' || !build.artifactPath || !build.artifactSha256 || !build.artifactName || build.artifactSize === null) throw new UserError('Only a successful build with a stored JAR can be deployed.')
    const refused = build.received && this.fits(build).find((fit) => fit.profileId === profile.id)?.problem
    if (refused) throw new UserError(`Stopped: ${build.artifactName} does not belong to ${profile.name}. ${refused}`, 'Ask the developer who sent it for the right file.')
    if (!/\.(jar|war)$/i.test(build.artifactName) || build.artifactName.slice(-4).toLowerCase() !== profile.remoteFileName.slice(-4).toLowerCase()) {
      throw new UserError(`The build made ${build.artifactName}, but the profile expects ${profile.remoteFileName}.`)
    }
    if (profile.expectedSpringProfile && build.artifactBakedProfile !== profile.expectedSpringProfile) {
      throw new UserError(`Stopped: this file is built for "${build.artifactBakedProfile ?? 'no profile'}", but ${profile.name} needs "${profile.expectedSpringProfile}".`, 'Change spring.profiles.active in the source, then build again.')
    }
  }

  private async deployBuild(run: ActiveRun, build: BuildRecord, profile: DeploymentProfile, prefix: string, comparedWith?: string | null): Promise<void> {
    const { store } = this.deps
    if ((await sha256File(build.artifactPath!)) !== build.artifactSha256) throw new UserError(`The saved file changed after ${build.received ? 'you received it' : 'the build'}, so it was not deployed.`, build.received ? 'Get the file from the developer again.' : 'Build again.')
    const savedAs = profile.deploymentType === 'TOMCAT' && profile.buildName ? stampedName(profile.buildName, new Date()) : null
    const id = store.startDeployment({ kind: 'DEPLOY', build, rollbackOf: null, profile, artifactName: savedAs ?? build.artifactName!, artifactSha256: build.artifactSha256! })
    await this.record(run, id, () => {
      this.write(run, build.received ? `Deploying ${build.artifactName} to ${profile.serverName}. It was received as ${build.received.file}, so its branch and commit are not known.`
        : `Deploying ${build.artifactName} from ${build.branch ?? '(no branch)'} ${build.commit?.slice(0, 8) ?? ''} to ${profile.serverName}`)
      if (build.dirtyFiles > 0) this.write(run, `This build contains ${build.dirtyFiles} uncommitted files, so the commit alone does not describe it.`, 'warn')
      // A matching Spring profile already proved which client this file is for.
      if (build.artifactName !== profile.remoteFileName && !profile.expectedSpringProfile) this.write(run, `${build.artifactName} replaces ${profile.remoteFileName}. The names differ, so check that this ${build.received ? 'file' : 'clone'} belongs to this server.`, 'warn')
      return deploy(this.context(run, id, profile, {
        action: 'deploy', profile: profile.name, project: build.projectName, branch: build.branch, commit: build.commit, uncommittedFiles: build.dirtyFiles, receivedAs: build.received?.file ?? null,
        file: build.artifactName, savedAs, sha256: build.artifactSha256, springProfile: build.artifactBakedProfile, at: new Date().toISOString()
      }, prefix), { path: build.artifactPath!, name: build.artifactName!, size: build.artifactSize!, sha256: build.artifactSha256!, bakedProfile: build.artifactBakedProfile, comparedWith, savedAs })
    }, prefix ? profile.name : undefined)
  }

  private async record(run: ActiveRun, id: number, work: () => Promise<void>, group?: string): Promise<void> {
    const started = Date.now()
    this.openLog(run, [this.logPath('deployment', id)])
    const save = (status: 'SUCCESS' | 'FAILED' | 'CANCELLED', error: string | null): void =>
      this.deps.store.finishDeployment(id, status, Date.now() - started, error, run.state.steps.filter((step) => step.group === undefined || step.group === group)
        .map(({ group: _group, ...step }): RunStep => ({ ...step, status: step.status === 'PENDING' ? 'SKIPPED' : step.status })))
    try { await work(); save('SUCCESS', null) }
    catch (error) { save(error instanceof CancelledError ? 'CANCELLED' : 'FAILED', redact(messageOf(error), run.secrets)); throw error }
  }

  private async connect(run: ActiveRun, serverId: number): Promise<SshSession> {
    const secret = this.deps.secretFor(serverId)
    if (secret && !run.secrets.includes(secret)) run.secrets.push(secret)
    return SshSession.connect(this.deps.store.server(serverId), secret)
  }

  private reserve(run: ActiveRun, profiles: DeploymentProfile[], stage: Stage): Promise<Reservation> {
    const { store } = this.deps
    const server = store.server(profiles[0]!.serverId)
    const locks = profiles.map((profile) => lockOf(livePath(profile), server, store.installationId()))
    return Reservation.take(() => this.connect(run, server.id), locks, stage, (text, level) => this.write(run, text, level))
  }

  /** The services of a build are reserved before it. A single service is reserved when its own deployment starts. */
  private async claim(run: ActiveRun, profile: DeploymentProfile, stage: Stage): Promise<Claim> {
    const live = livePath(profile)
    const shared = run.reservation
    if (shared) await shared.confirm(live, stage)
    const reservation = shared ?? await this.reserve(run, [profile], stage)
    return { confirm: () => reservation.confirm(live, stage), free: () => (shared ? shared.release(live) : reservation.close()) }
  }

  private context(run: ActiveRun, id: number, profile: DeploymentProfile, manifest: Record<string, unknown>, prefix = ''): DeployContext {
    return {
      id, profile, manifest: { ...manifest, deploymentId: id }, server: this.deps.store.server(profile.serverId), signal: run.controller.signal,
      claim: () => this.claim(run, profile, run.state.kind === 'ROLLBACK' ? 'ROLLBACK' : 'DEPLOY'),
      connect: () => this.connect(run, profile.serverId),
      log: (text, level = 'info') => this.write(run, text, level),
      step: (key, action) => this.step(run, prefix + key, action),
      progress: (key, detail) => this.progress(run, prefix + key, detail),
      commit: () => {
        if (run.controller.signal.aborted) throw new CancelledError()
        run.state.cancellable = false
        this.publish(run)
      },
      saveRestorePoint: (point) => this.deps.store.saveRestorePoint(id, point),
      clearRestorePoint: () => this.deps.store.clearRestorePoint(id),
      saveOldLog: (text) => {
        const folder = dirname(this.oldLogPath(id))
        // They can hold customer data, so they do not stay for ever.
        for (const name of readdirSync(folder)) if (/^before-\d+\.log$/.test(name) && Date.now() - statSync(join(folder, name)).mtimeMs > OLD_LOG_DAYS * 86_400_000) rmSync(join(folder, name), { force: true })
        writeFileSync(this.oldLogPath(id), redact(stripAnsi(text), run.secrets))
      }
    }
  }

  private async step(run: ActiveRun, key: string, action: () => Promise<{ detail?: string; status?: StepStatus } | void>): Promise<void> {
    const step = run.state.steps.find((item) => item.key === key)!
    if (run.state.cancellable && run.controller.signal.aborted) throw new CancelledError()
    step.status = 'RUNNING'
    this.write(run, step.group ? `${step.group}: ${step.label}` : step.label, 'cmd')
    this.publish(run)
    try {
      const result = await action()
      step.status = result?.status ?? 'SUCCESS'
      step.detail = result?.detail ?? null
    } catch (error) {
      step.status = 'FAILED'
      step.detail = redact(messageOf(error), run.secrets)
      throw error
    } finally { this.publish(run) }
  }

  private progress(run: ActiveRun, key: string, detail: string): void {
    const step = run.state.steps.find((item) => item.key === key)
    if (!step || step.detail === detail) return
    step.detail = detail
    this.publish(run)
  }

  private openLog(run: ActiveRun, paths: string[]): void {
    run.files.forEach((file) => file.end())
    run.files = paths.map((path) => createWriteStream(path, { flags: 'a' }).on('error', (error) => console.error('Log file error:', error.message)))
  }

  private write(run: ActiveRun, text: string, level: LogLine['level'] = 'info'): void {
    const line: LogLine = { runId: run.state.id, seq: (run.lines.at(-1)?.seq ?? 0) + 1, level, text: redact(text, run.secrets) }
    run.lines.push(line)
    if (run.lines.length > MEMORY_LINES) run.lines.splice(0, run.lines.length - MEMORY_LINES)
    const saved = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${line.text}\n`
    run.files.forEach((file) => file.write(saved))
    run.pending.push(line)
    // Grouped, because Maven can print thousands of lines a second.
    run.timer ??= setTimeout(() => this.flush(run), 80)
  }

  private flush(run: ActiveRun): void {
    if (run.timer) clearTimeout(run.timer)
    run.timer = null
    if (run.pending.length === 0) return
    this.deps.emit('run:log', run.pending)
    run.pending = []
  }

  private publish(run: ActiveRun): void { this.deps.emit('run:state', structuredClone(run.state)) }
}
