import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, onTestFinished } from 'vitest'
import type { DeploymentProfile, Holder, LogUpdate, ProfileInput, RunState, Server, ServerInput } from '@shared/types'
import { inspectProject } from '../../src/main/core/discovery'
import { HolderWatch } from '../../src/main/core/holders'
import { LogWatcher } from '../../src/main/core/logs'
import { RunManager } from '../../src/main/core/runs'
import { HostKeyError, SshSession } from '../../src/main/core/ssh'
import { openDatabase } from '../../src/main/db/database'
import { Store } from '../../src/main/db/store'
import { composeProfile, tempDir } from '../helpers'

const needed = (name: string): string => { const value = process.env[name]; if (!value) throw new Error(`${name} is not set. These tests only run in the workflow "Real tests".`); return value }
export const apps = needed('E2E_APPS')
export const password = needed('E2E_PASSWORD')
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/** Runs a command as root on this machine, which is the server too. */
export const asRoot = (command: string): string => execFileSync('sudo', ['sh', '-c', command], { encoding: 'utf8' }).trim()
export const answer = async (url: string): Promise<string> => (await fetch(url)).text()

export const projectFolder = join(import.meta.dirname, 'project')
/** Lets the app start Maven here. Only the way a .cmd file is started differs on Linux. Maven itself, the build and the deployment are real. */
export function mavenTools(): { mavenHome: string; ComSpec: string } {
  const tools = join(apps, 'tools')
  mkdirSync(join(tools, 'bin'), { recursive: true })
  writeFileSync(join(tools, 'bin', 'mvn.cmd'), '#!/bin/sh\nexec mvn "$@"\n')
  writeFileSync(join(tools, 'cmd'), '#!/bin/sh\nline=${5#\\"}\neval "exec ${line%\\"}"\n')
  for (const file of ['bin/mvn.cmd', 'cmd']) chmodSync(join(tools, file), 0o755)
  return { mavenHome: tools, ComSpec: join(tools, 'cmd') }
}

export const serverInput = (changes: Partial<ServerInput> = {}): ServerInput =>
  ({ name: 'Test server', host: 'localhost', port: 2222, username: 'root', authMethod: 'PASSWORD', privateKeyPath: null, defaultDirectory: null, environment: 'DEVELOPMENT', useSudo: false, ...changes })

/** Saves the server and trusts it after the first refused connection, like a person does on the Servers page. */
export async function trusted(store: Store, input: ServerInput, secret: string | null): Promise<Server> {
  const server = store.saveServer(input, null)
  const refused: unknown = await SshSession.connect(server, secret).catch((error: unknown) => error)
  if (!(refused instanceof HostKeyError)) throw new Error('An unknown server was not refused')
  return store.trustServer(server.id, refused.fingerprint)
}

export type Bench = Awaited<ReturnType<typeof bench>>

/** The real engine of the app with its own database, connected to the test server. */
export async function bench(input: ServerInput, secret: string | null, { folder = projectFolder, answerMinutes = 10 } = {}) {
  const dataDir = tempDir()
  const store = new Store(openDatabase(join(dataDir, 'test.db')))
  const server = await trusted(store, input, secret)
  const project = store.saveProject(await inspectProject(folder))
  const connect = (): Promise<SshSession> => SshSession.connect(server, secret)
  let hook: { step: string; action(): void } | null = null
  const runs = new RunManager({
    store, dataDir, secretFor: () => secret, answerMinutes,
    emit: (_event, payload) => {
      if (!hook || !('steps' in payload) || !payload.steps.some((step) => step.key === hook!.step && step.status === 'RUNNING')) return
      const { action } = hook
      hook = null
      action()
    }
  })

  const watch = new HolderWatch({ store, connect })

  const finished = async (run: RunState, status: RunState['status']): Promise<RunState> => {
    while (runs.active) await sleep(200)
    const log = runs.log(run.id).map((line) => line.text)
    expect(run.status, `${run.title}: ${run.error}\n${run.steps.map((step) => `${step.label}: ${step.status} ${step.detail ?? ''}`).join('\n')}\n${log.slice(-60).join('\n')}`).toBe(status)
    expect(log.join('\n')).not.toContain(secret ?? '(no secret)')
    console.log(`${run.title}: ${run.status}${run.error ? `, ${run.error}` : ''}\n${run.steps.map((step) => `  ${step.label}: ${step.status}${step.detail ? `, ${step.detail}` : ''}`).join('\n')}`)
    return run
  }
  return {
    store, runs, server, project, connect, finished,
    profile: (changes: Partial<DeploymentProfile>): DeploymentProfile => {
      const { id: _id, projectName: _a, projectPath: _b, serverName: _c, ...rest } = composeProfile({ projectId: project.id, serverId: server.id, healthTimeoutSeconds: 180, ...changes })
      return store.saveProfile(rest satisfies ProfileInput)
    },
    /** Does something on the server at the moment a step starts, before the app does anything in it. */
    atStep: (step: string, action: () => void): void => { hook = { step, action } },
    /** Takes a file like one that another developer sent, and returns its number. */
    receive: async (path: string): Promise<number> => (await finished(runs.receive({ path }), 'SUCCESS')).buildIds[0]!,
    /** Compares with the live file first, because the screen does the same. */
    deploy: async (build: number, profile: DeploymentProfile): Promise<RunState> => runs.startDeploy(build, profile.id, null, (await runs.compare(build, profile.id)).liveSha256),
    rollback: async (): Promise<RunState> => finished(await runs.startRollback(store.deployments().find((item) => item.canRollback)!.id, null), 'SUCCESS'),
    /** Who else is changing these services now, like the screen asks it. */
    others: async (...profiles: DeploymentProfile[]): Promise<Record<number, Holder>> => {
      const { holders, problem } = await watch.look(profiles)
      expect(problem).toBeNull()
      return holders
    },
    /** Opens the live log of a service until the test ends. */
    watch: (profile: DeploymentProfile): string[] => {
      const lines: string[] = []
      const watcher = new LogWatcher({
        profile: (id) => store.profile(id), connect, secrets: () => (secret ? [secret] : []),
        emit: (update: LogUpdate) => lines.push(...Object.values(update.lines).flat().map((line) => line.text))
      })
      watcher.set([profile.id])
      onTestFinished(() => watcher.set([]))
      return lines
    }
  }
}
