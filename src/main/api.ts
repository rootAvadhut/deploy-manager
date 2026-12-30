import { existsSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { Api, ConnectionTest, Project } from '@shared/types'
import type { Store, StoredProject } from './db/store'
import { detectTools } from './core/tools'
import { findProjectRoots, inspectProject } from './core/discovery'
import { composeCommand, listContainers } from './core/docker'
import { messageOf, UserError } from './core/errors'
import { listBranches, readGitInfo, switchBranch } from './core/git'
import type { HolderWatch } from './core/holders'
import type { LogWatcher } from './core/logs'
import type { Updates } from './updates'
import { placeOf } from './core/deploy'
import { fitsOf } from '@shared/fits'
import { redact } from './core/redact'
import { confirmationPhrase, RunManager } from './core/runs'
import { sh, shJoin } from './core/shell'
import { HostKeyError, SshSession } from './core/ssh'
import { alreadyKnown, defaultKeyPath } from './core/sshHome'
import { createServerKey } from './core/serverKey'
import { readStack } from './core/stack'
import { describeAnswer, httpCode, listWebApps, tomcatOf } from './core/tomcat'
import { encryptSecret } from './secrets'
import { schemas } from './validation'

export interface ApiDependencies {
  store: Store
  runs: RunManager
  logs: LogWatcher
  holders: HolderWatch
  updates: Updates
  secretFor(serverId: number): string | null
  /** Where the keys are that this app made. */
  keysDir: string
  pickDirectory(): Promise<string | null>
  pickFile(): Promise<string | null>
  pickReceived(): Promise<string | null>
  openFolder(path: string): Promise<void>
}

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await work(items[index]!) }
  }))
  return results
}

const LOG_LIMIT = 2 * 1024 * 1024
async function readLog(path: string): Promise<string> {
  if (!existsSync(path)) return 'No log was saved for this run.'
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    const buffer = Buffer.alloc(Math.min(size, LOG_LIMIT))
    await file.read(buffer, 0, buffer.length, size - buffer.length)
    return (size > LOG_LIMIT ? '(Only the end of this long log is shown)\n' : '') + buffer.toString('utf8')
  } finally { await file.close() }
}

export function createApi({ store, runs, logs, holders, updates, secretFor, keysDir, ...ui }: ApiDependencies): Api {
  const withGit = async (project: StoredProject): Promise<Project> => {
    if (!existsSync(project.path)) return { ...project, git: null, status: 'MISSING', statusMessage: 'The folder no longer exists.' }
    try { return { ...project, git: await readGitInfo(project.path), status: 'READY', statusMessage: null } }
    catch (error) { return { ...project, git: null, status: 'ERROR', statusMessage: messageOf(error) } }
  }
  const refresh = async (id: number): Promise<Project> => withGit(store.saveProject(await inspectProject(store.project(id).path)))
  const session = async <T>(serverId: number, work: (ssh: SshSession) => Promise<T>): Promise<T> => {
    const ssh = await SshSession.connect(store.server(serverId), secretFor(serverId))
    try { return await work(ssh) } finally { ssh.close() }
  }
  /** A key this app made is of no use once its server is removed or logs in another way. A person's own key is never touched. */
  const dropUnusedKey = (path: string | null): void => {
    if (path && dirname(path) === keysDir && !store.servers().some((server) => server.privateKeyPath === path)) rmSync(path, { force: true })
  }

  return {
    dashboard: async () => store.dashboard(),
    settingsGet: async () => store.settings(),
    settingsSave: async (input) => {
      const settings = schemas.settings.parse(input)
      if (settings.javaHome && !existsSync(resolve(settings.javaHome, 'bin'))) throw new UserError('The JDK folder has no "bin" folder inside it.')
      if (settings.mavenHome && !existsSync(resolve(settings.mavenHome, 'bin', 'mvn.cmd'))) throw new UserError('The Maven folder has no bin\\mvn.cmd inside it.')
      return store.saveSettings(settings)
    },
    toolsDetect: () => detectTools(store.settings()),
    pickDirectory: () => ui.pickDirectory(),
    pickFile: () => ui.pickFile(),
    openFolder: async (path) => {
      // Only folders the app already knows, so the screen cannot open arbitrary programs.
      const wanted = resolve(schemas.path.parse(path)).toLowerCase()
      const known = store.projects().find((project) => project.path.toLowerCase() === wanted)
      if (!known) throw new UserError('This folder does not belong to a registered project.')
      await ui.openFolder(known.path)
    },

    projectsList: () => mapLimit(store.projects(), 6, withGit),
    projectsScan: async (root) => {
      const registered = new Set(store.projects().map((project) => project.path.toLowerCase()))
      const paths = await findProjectRoots(schemas.path.parse(root), store.settings().scanDepth)
      const found = await mapLimit(paths, 6, async (path) => {
        try { return { ...(await inspectProject(path)), registered: registered.has(path.toLowerCase()) } }
        catch (error) { console.warn(`Skipped ${path}: ${messageOf(error)}`); return null }
      })
      return found.filter((project) => project !== null)
    },
    projectsRegister: async (paths) => mapLimit(schemas.paths.parse(paths), 6, async (path) => withGit(store.saveProject(await inspectProject(path)))),
    projectsRefresh: (id) => refresh(schemas.id.parse(id)),
    projectsRemove: async (id) => store.removeProject(schemas.id.parse(id)),
    projectsBranches: (id) => listBranches(store.project(schemas.id.parse(id)).path),
    projectsSwitchBranch: async (id, branch, confirmed) => {
      if (schemas.boolean.parse(confirmed) !== true) throw new UserError('Switching the branch needs your confirmation.')
      const project = store.project(schemas.id.parse(id))
      if (runs.list().some((run) => run.status === 'RUNNING' && run.kind.startsWith('BUILD'))) throw new UserError('Wait for the running build to finish before switching branches.')
      await switchBranch(project.path, schemas.branch.parse(branch))
      return refresh(project.id)
    },

    serversList: async () => store.servers(),
    serversSave: async (input) => {
      const { secret, ...server } = schemas.server.parse(input)
      const oldKey = server.id === undefined ? null : store.server(server.id).privateKeyPath
      const saved = store.saveServer({ ...server, privateKeyPath: server.authMethod === 'KEY' ? server.privateKeyPath : null }, secret === undefined ? undefined : secret === '' ? null : encryptSecret(secret))
      dropUnusedKey(oldKey)
      holders.drop(saved.id)
      return saved
    },
    serversRemove: async (id) => {
      const { id: serverId, privateKeyPath } = store.server(schemas.id.parse(id))
      store.removeServer(serverId)
      dropUnusedKey(privateKeyPath)
      holders.drop(serverId)
    },
    serversDefaultKey: async () => defaultKeyPath(),
    serversTest: async (id) => {
      const serverId = schemas.id.parse(id)
      let knownHost = false
      const test = (): Promise<ConnectionTest> => session(serverId, async (ssh) => {
          const text = await ssh.must(`. /etc/os-release 2>/dev/null; echo "os=\${PRETTY_NAME:-$(uname -sr)}"; echo "docker=$(docker version --format '{{.Server.Version}}' 2>/dev/null)"; echo "compose=$(docker compose version --short 2>/dev/null)"`, 'The test command failed')
          const read = (key: string): string | null => new RegExp(`^${key}=(.+)$`, 'm').exec(text)?.[1] ?? null
          return { status: 'OK', knownHost, fingerprint: store.server(serverId).hostFingerprint!, os: read('os') ?? 'Linux', docker: read('docker'), compose: read('compose') }
      })
      try {
        return await test().catch((error: unknown) => {
          const server = store.server(serverId)
          // Never for a changed identity: that always needs a person.
          if (!(error instanceof HostKeyError) || error.previous !== null || !alreadyKnown(server.host, server.port, error.fingerprint)) throw error
          store.trustServer(serverId, error.fingerprint)
          knownHost = true
          return test()
        })
      } catch (error) {
        if (error instanceof HostKeyError) return { status: 'UNTRUSTED', fingerprint: error.fingerprint, previous: error.previous }
        return { status: 'FAILED', message: [messageOf(error), error instanceof UserError ? error.hint : null].filter(Boolean).join(' ') }
      }
    },
    serversTrust: async (id, fingerprint) => store.trustServer(schemas.id.parse(id), schemas.fingerprint.parse(fingerprint)),
    serversCreateKey: async (id) => {
      const server = store.server(schemas.id.parse(id))
      const password = secretFor(server.id)
      if (server.authMethod !== 'PASSWORD' || !password) throw new UserError('A key can only be created for a server with a saved password.')
      const key = await createServerKey(server, password, keysDir)
      return store.saveServer({ ...server, authMethod: 'KEY', privateKeyPath: key.path }, encryptSecret(key.passphrase))
    },
    serversContainers: (id) => session(schemas.id.parse(id), listContainers),
    serversWebApps: (id) => session(schemas.id.parse(id), listWebApps),
    serversStack: (id, projectId, stack) => {
      const wanted = schemas.stack.parse(stack)
      const path = projectId === null ? null : store.project(schemas.id.parse(projectId)).path
      return session(schemas.id.parse(id), (ssh) => readStack(ssh, wanted, path))
    },

    profilesList: async () => store.profiles(),
    profilesSave: async (input) => {
      const profile = schemas.profile.parse(input)
      if (profile.projectId !== null && !store.project(profile.projectId).modules.some((module) => module.path === profile.modulePath)) throw new UserError('Choose a module of this project.')
      store.server(profile.serverId)
      return store.saveProfile(profile)
    },
    profilesRemove: async (id) => store.removeProfile(schemas.id.parse(id)),
    profilesPreview: async (ids, buildId) => {
      const stored = schemas.buildId.parse(buildId)
      const build = stored === null ? null : store.build(stored)
      const profiles = schemas.ids.parse(ids).map((id) => store.profile(id))
      const server = store.server(profiles[0]!.serverId)
      const git = profiles[0]!.projectId === null ? null : await readGitInfo(profiles[0]!.projectPath)
      const names = (list: typeof profiles): string => list.map((profile) => profile.name).join(', ')
      const [unsafe, weak] = [profiles.filter((profile) => !profile.autoRollback), profiles.filter((profile) => profile.healthType === 'RUNNING')]
      const warnings: string[] = []
      if (!build && git && git.dirtyFiles > 0) warnings.push(git.dirtyFiles === 1 ? 'This clone has 1 uncommitted file. It will be part of the build.' : `This clone has ${git.dirtyFiles} uncommitted files. They will be part of the build.`)
      if (build?.received) for (const fit of runs.fits(build)) if (profiles.some((profile) => profile.id === fit.profileId) && (fit.problem ?? fit.warning)) warnings.push((fit.problem ?? fit.warning)!)
      if (!build?.received) for (const profile of profiles) {
        // The file can have come through another profile of the same place.
        const here = store.profiles().filter((item) => item.serverId === server.id && placeOf(item, server) === placeOf(profile, server)).map((item) => item.id)
        const last = store.deployments().find((item) => item.profileId !== null && here.includes(item.profileId) && item.status === 'SUCCESS')
        if (last?.received) warnings.push(`${profile.name} now runs a file from another developer (${last.received.file}). If their code is not in your branch, this deployment removes it.`)
      }
      if (!server.hostFingerprint) warnings.push('This server is not trusted yet. Test the connection on the Servers screen first.')
      if (unsafe.length > 0) warnings.push(`Automatic rollback is off for ${names(unsafe)}.`)
      if (weak.length > 0) warnings.push(`Only the process is checked, not that the service answers, for ${names(weak)}.`)
      return { confirmationPhrase: confirmationPhrase(profiles, server), warnings, profiles, server, git }
    },
    logsSet: async (profileIds) => logs.set(schemas.openLogs.parse(profileIds)),
    profilesHolders: async (ids) => {
      const profiles = schemas.ids.parse(ids).map((id) => store.profile(id))
      return holders.look(profiles.filter((profile) => profile.serverId === profiles[0]!.serverId))
    },
    profilesStatus: async (id) => {
      const profile = store.profile(schemas.id.parse(id))
      if (profile.deploymentType === 'CUSTOM' && !profile.statusCommand) throw new UserError('This profile has no status command.')
      if (profile.deploymentType === 'TOMCAT') {
        const app = tomcatOf(profile)
        return session(profile.serverId, async (ssh) => {
          const facts = await ssh.exec(`ls -l -- ${sh(app.live)}; echo; echo 'Last messages from Tomcat about this app:'; tail -c 50000000 ${sh(app.log)} | grep -aF -e ${sh(`[${app.live}]`)} -e ${sh(`[${app.context}]`)} | grep -a 'startup\\|core' | tail -n 6`)
          return redact(`${describeAnswer(await httpCode(ssh, profile.healthUrl!))}\n${profile.healthUrl}\n\n${(facts.stdout + facts.stderr).trim()}`)
        })
      }
      const command = profile.deploymentType === 'DOCKER_COMPOSE' ? composeCommand(profile, 'ps', '-a', profile.composeService!)
        : profile.deploymentType === 'SYSTEMD' ? shJoin('systemctl', 'status', '--no-pager', '-n', '0', '--', profile.systemdService!) : profile.statusCommand!
      const result = await session(profile.serverId, (ssh) => ssh.exec(command))
      return redact((result.stdout + result.stderr).trim())
    },

    runsStart: (request) => runs.start(schemas.run.parse(request)),
    runsDeployBuild: (buildId, profileId, confirmation, liveSha256) => runs.startDeploy(schemas.id.parse(buildId), schemas.id.parse(profileId), schemas.confirmation.parse(confirmation), schemas.sha256.parse(liveSha256)),
    runsRollback: (id, confirmation) => runs.startRollback(schemas.id.parse(id), schemas.confirmation.parse(confirmation)),
    runsChooseArtifact: async (runId, path) => runs.chooseArtifact(schemas.runId.parse(runId), schemas.path.parse(path)),
    runsCancel: async (runId) => runs.cancel(schemas.runId.parse(runId)),
    runsList: async () => runs.list(),
    runsLog: async (runId) => runs.log(schemas.runId.parse(runId)),
    receivedStart: async (source) => runs.receive(schemas.received.parse(source)),
    receivedPick: () => ui.pickReceived(),
    receivedList: async () => {
      const [places, profiles, projects] = [store.placesOf(), store.profiles(), store.projects()]
      return store.received().map((build) => ({ ...build, received: build.received!, fits: build.artifactAvailable ? fitsOf(build, profiles, projects) : [], places: places.get(build.artifactSha256 ?? '') ?? [] }))
    },
    buildsCompare: (buildId, profileId) => runs.compare(schemas.id.parse(buildId), schemas.id.parse(profileId)),
    buildsList: async () => store.builds(),
    buildsLog: (id) => readLog(runs.logPath('build', schemas.id.parse(id))),
    deploymentsList: async () => store.deployments(),
    deploymentsLog: (id) => readLog(runs.logPath('deployment', schemas.id.parse(id))),
    updateGet: async () => updates.state,
    updateCheck: () => updates.check(),
    updateInstall: async () => {
      if (runs.active) throw new UserError('Something is still running.', 'Update when it is finished.')
      updates.install()
    },
    deploymentsOldLog: async (id) => { const path = runs.oldLogPath(schemas.id.parse(id)); return existsSync(path) ? readLog(path) : null }
  }
}
