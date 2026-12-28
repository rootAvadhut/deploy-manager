import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { DeploymentProfile, ProfileInput, ServerInput } from '@shared/types'
import { placeOf } from '../src/main/core/deploy'
import { lockOf } from '../src/main/core/lock'
import { RunManager } from '../src/main/core/runs'
import { openDatabase } from '../src/main/db/database'
import { Store } from '../src/main/db/store'
import { composeProfile, tempDir } from './helpers'

const server: ServerInput = { name: 'DEV', host: '10.0.0.1', port: 22, username: 'root', authMethod: 'PASSWORD', privateKeyPath: null, defaultDirectory: null, environment: 'DEVELOPMENT', useSudo: false }
let store: Store
let dir: string
let profile: DeploymentProfile

beforeEach(() => {
  dir = tempDir()
  store = new Store(openDatabase(join(dir, 'test.db')))
  const modules = ['lead-service', 'auth-service'].map((path) => ({ path, name: path, packaging: 'jar', deployable: true, javaVersion: '17', expectedArtifact: null, port: null, healthPath: null }))
  const project = store.saveProject({ name: 'acme', path: dir, buildTool: 'MAVEN', modules, profiles: [], composeServices: [], hasWrapper: false, git: null })
  const saved = store.saveServer(server, Buffer.from('encrypted'))
  const { id: _id, projectName: _a, projectPath: _b, serverName: _c, ...input } = composeProfile({ projectId: project.id, serverId: saved.id })
  profile = store.saveProfile(input)
})
const inputOf = ({ projectName: _a, projectPath: _b, serverName: _c, ...input }: DeploymentProfile): ProfileInput => input
const twoServices = (): [DeploymentProfile, DeploymentProfile] => {
  const { id: _id, ...input } = inputOf(profile)
  return [profile, store.saveProfile({ ...input, name: 'auth DEV', modulePath: 'auth-service', composeService: 'auth-service', remoteDirectory: '/root/acme/auth-service', remoteFileName: 'acme-auth-service.jar' })]
}
const deployOnce = (backup: boolean, status: 'SUCCESS' | 'FAILED' = 'SUCCESS'): number => {
  const id = store.startDeployment({ kind: 'DEPLOY', build: null, rollbackOf: null, profile, artifactName: 'a.jar', artifactSha256: 'x' })
  if (backup) store.saveRestorePoint(id, { backupPath: '/b', previousSha256: 'y', imageName: null, rollbackImage: null, place: placeOf(profile, store.server(profile.serverId)) })
  store.finishDeployment(id, status, 1, null, [])
  return id
}

describe('Saved servers', () => {
  it('never returns the secret with the server', () => expect(JSON.stringify(store.servers())).not.toContain('encrypted'))
  it('forgets the password and the trust when the address changes', () => {
    const { id } = store.servers()[0]!
    store.trustServer(id, 'SHA256:abc')
    expect(store.saveServer({ ...server, id, name: 'Renamed' }, undefined)).toMatchObject({ hasSecret: true, hostFingerprint: 'SHA256:abc' })
    expect(store.saveServer({ ...server, id, host: '10.0.0.2' }, undefined)).toMatchObject({ hasSecret: false, hostFingerprint: null })
  })
  it('keeps the passphrase of a key when the address changes, because it never leaves this PC', () => {
    const { id } = store.servers()[0]!
    const withKey = { ...server, id, authMethod: 'KEY' as const, privateKeyPath: 'C:\\keys\\server-1' }
    store.saveServer(withKey, Buffer.from('passphrase'))
    expect(store.saveServer({ ...withKey, host: '10.0.0.2' }, undefined)).toMatchObject({ hasSecret: true, hostFingerprint: null })
    expect(store.saveServer({ ...server, id, host: '10.0.0.2' }, undefined)).toMatchObject({ authMethod: 'PASSWORD', hasSecret: false })
  })
  it('cannot be removed while a profile uses it', () => expect(() => store.removeServer(profile.serverId)).toThrow(/lead DEV/))
})

describe('Rollback rules', () => {
  it('offers only the newest deployment that has a backup', () => {
    const [first, second] = [deployOnce(true), deployOnce(true)]
    expect([store.deployment(first).canRollback, store.deployment(second).canRollback]).toEqual([false, true])
  })
  it('is not offered without a backup, or once the server was put back', () => {
    expect(store.deployment(deployOnce(false)).canRollback).toBe(false)
    const id = deployOnce(true, 'FAILED')
    expect(store.deployment(id).canRollback).toBe(true)
    store.clearRestorePoint(id)
    expect(store.deployment(id).canRollback).toBe(false)
  })
  it('never shows an interrupted run as finished', () => {
    const id = store.startDeployment({ kind: 'DEPLOY', build: null, rollbackOf: null, profile, artifactName: 'a.jar', artifactSha256: 'x' })
    store.markInterrupted()
    expect(store.deployment(id).status).toBe('INTERRUPTED')
  })
})

describe('Installation', () => {
  it('has one lasting id of its own, which is not a setting', () => {
    const id = store.installationId()
    expect(store.installationId()).toBe(id)
    expect(Object.keys(store.settings())).not.toContain('installationId')
    const [mine, other] = [id, 'another PC'].map((installation) => lockOf('/srv/acme/a.jar', server, installation))
    expect(mine!.file).toBe('/srv/acme/.deploy-manager-a.jar.lock')
    expect(other!.file).toBe(mine!.file)
    expect(other!.token).not.toBe(mine!.token)
  })
})

describe('Refusing unsafe runs', () => {
  const manager = (): RunManager => new RunManager({ store, dataDir: dir, secretFor: () => null, emit: () => undefined })
  const build = { projectId: 1, modulePaths: ['lead-service'], action: 'CLEAN_PACKAGE' as const, customArgs: '', skipTests: true, mavenProfiles: [] }
  it('needs the typed profile name for production', async () => {
    const { projectName: _a, projectPath: _b, serverName: _c, ...input } = profile
    store.saveProfile({ ...input, environment: 'PRODUCTION' })
    await expect(manager().start({ build, profileIds: [profile.id], confirmation: null })).rejects.toThrow(/production/)
    await expect(manager().start({ build, profileIds: [profile.id], confirmation: 'wrong' })).rejects.toThrow(/production/)
  })
  it('needs the server name when several production services go at once', async () => {
    const [first, second] = twoServices()
    store.saveServer({ ...server, id: profile.serverId, environment: 'PRODUCTION' }, undefined)
    const request = { build: { ...build, modulePaths: ['lead-service', 'auth-service'] }, profileIds: [first.id, second.id] }
    await expect(manager().start({ ...request, confirmation: first.name })).rejects.toThrow('Type "DEV"')
  })
  it('needs one profile for each service, on one server, without two writing the same file', async () => {
    const [first, second] = twoServices()
    const start = (changes: Partial<ProfileInput>, modulePaths = ['lead-service', 'auth-service']): Promise<unknown> => {
      store.saveProfile({ ...inputOf(second), ...changes })
      return manager().start({ build: { ...build, modulePaths }, profileIds: [first.id, second.id], confirmation: null })
    }
    await expect(start({}, ['lead-service'])).rejects.toThrow(/exactly one deployment profile/)
    await expect(start({ mavenProfiles: ['client'] })).rejects.toThrow(/different Maven profiles/)
    await expect(start({ remoteDirectory: first.remoteDirectory, remoteFileName: first.remoteFileName, composeService: first.composeService })).rejects.toThrow(/same file/)
    await expect(start({ serverId: store.saveServer({ ...server, name: 'Other', host: '10.0.0.9' }, undefined).id })).rejects.toThrow(/different servers/)
  })
  it('reads profiles saved before Maven profiles were stored', () => {
    const { mavenProfiles: _old, ...input } = inputOf(profile)
    expect(store.saveProfile(input as ProfileInput).mavenProfiles).toEqual([])
  })
  it('does not roll back into a place the profile was moved to later', async () => {
    const id = deployOnce(true)
    const { projectName: _a, projectPath: _b, serverName: _c, ...input } = profile
    store.saveProfile({ ...input, remoteDirectory: '/root/other-client/lead-service' })
    await expect(manager().startRollback(id, null)).rejects.toThrow(/was changed after that deployment/)
  })
  it('does not deploy an action that builds no file', async () => { await expect(manager().start({ build: { ...build, action: 'CLEAN' }, profileIds: [profile.id], confirmation: null })).rejects.toThrow(/does not create a JAR/) })
  it('does not deploy a failed build', async () => {
    const id = store.startBuild({ projectId: 1, projectName: 'lead', projectPath: dir, modulePath: 'lead-service', branch: null, commit: null, dirtyFiles: 0, command: '' })
    store.finishBuild(id, 'FAILED', 1, 'x')
    const runs = manager()
    const run = await runs.startDeploy(id, profile.id, null, null)
    await expect.poll(() => runs.list().find((item) => item.id === run.id)?.status).toBe('FAILED')
    expect(store.deployments()).toHaveLength(0)
  })
})
