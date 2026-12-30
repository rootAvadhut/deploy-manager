import { join } from 'node:path'
import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import type { DeploymentProfile, ProfileInput, ServerInput } from '@shared/types'
import { placeOf } from '../src/main/core/deploy'
import { lockOf } from '../src/main/core/lock'
import { RunManager } from '../src/main/core/runs'
import { MIGRATIONS, openDatabase } from '../src/main/db/database'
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

describe('Where a received file runs', () => {
  const deploy = (artifactSha256: string, on = profile, status: 'SUCCESS' | 'FAILED' = 'SUCCESS', changed = status === 'SUCCESS'): void => {
    const id = store.startDeployment({ kind: 'DEPLOY', build: null, rollbackOf: null, profile: on, artifactName: 'a.jar', artifactSha256 })
    if (changed) store.saveRestorePoint(id, { backupPath: '/b', previousSha256: 'y', imageName: null, rollbackImage: null, place: placeOf(on, store.server(on.serverId)) })
    store.finishDeployment(id, status, 1, null, [])
  }
  const live = (sha: string): boolean[] => (store.placesOf().get(sha) ?? []).map((place) => place.live)
  it('knows the newest file, and the ones that were replaced', () => {
    deploy('old'); deploy('new')
    expect([live('old'), live('new'), live('never')]).toEqual([[false], [true], []])
    deploy('old')
    expect([live('old'), live('new')], 'the older file was deployed again').toEqual([[true], [false]])
  })
  it('counts a failure only when it may have left something behind', () => {
    deploy('good'); deploy('bad', profile, 'FAILED')
    expect([live('good'), live('bad')]).toEqual([[true], []])
    deploy('worse', profile, 'FAILED', true)
    expect(live('good'), 'nobody knows what runs now').toEqual([false])
  })
  it('knows what a roll back brought back', () => {
    deploy('good'); deploy('bad')
    const of = store.deployments()[0]!
    store.finishDeployment(store.startDeployment({ kind: 'ROLLBACK', build: null, rollbackOf: of, profile, artifactName: 'a.jar', artifactSha256: 'good' }), 'SUCCESS', 1, null, [])
    store.clearRestorePoint(of.id)
    expect([live('good'), live('bad')]).toEqual([[true], [false]])
  })
  it('does not follow a profile that is pointed elsewhere', () => {
    deploy('one')
    const moved = store.saveProfile({ ...inputOf(profile), remoteDirectory: '/root/elsewhere' })
    expect(store.placesOf().get('one')).toEqual([expect.objectContaining({ live: true, profileIds: [] })])
    deploy('two', moved)
    expect(live('one'), 'the old place still has its file').toEqual([true])
  })
  it('sees one place behind two profiles', () => {
    const { id: _id, ...input } = inputOf(profile)
    const bare = store.saveProfile({ ...input, name: 'lead without clone', projectId: null })
    deploy('one'); deploy('two', bare)
    expect([live('one'), store.placesOf().get('two')]).toEqual([[false], [expect.objectContaining({ live: true, profileIds: [profile.id, bare.id] })]])
    store.removeProfile(bare.id)
    expect(store.placesOf().get('two')).toEqual([expect.objectContaining({ live: true, profileIds: [profile.id] })])
  })
})

describe('Profiles without a clone', () => {
  it('are named after their service and stay when projects are removed', () => {
    const { id: _id, ...input } = inputOf(profile)
    const bare = store.saveProfile({ ...input, name: 'lead without clone', projectId: null })
    expect(bare).toMatchObject({ projectId: null, projectName: 'lead-service', projectPath: '' })
    store.removeProject(profile.projectId!)
    expect(store.profiles().map((item) => item.name)).toEqual(['lead without clone'])
  })
  it('come with an update that keeps old profiles and the history that belongs to them', () => {
    const file = join(tempDir(), 'old.db')
    const old = new Database(file)
    for (const step of MIGRATIONS.slice(0, 2)) old.exec(step)
    old.pragma('user_version = 2')
    old.exec(`INSERT INTO projects VALUES (1, 'acme', 'D:/acme', 'MAVEN', '[]', '[]', '[]', 0, 'x');
      INSERT INTO servers (id, name, host, port, username, auth_method, environment) VALUES (1, 'DEV', 'h', 22, 'root', 'AGENT', 'DEVELOPMENT');
      INSERT INTO deployment_profiles VALUES (7, 'lead', 1, 1, 'lead-service', 'DEVELOPMENT', 'CUSTOM', '{}');
      INSERT INTO deployments (id, kind, profile_id, project_name, project_path, module_path, profile_name, server_name, environment, artifact_name, artifact_sha256, status, started_at, restore)
        VALUES (3, 'DEPLOY', 7, 'acme', '', '', 'lead', 'DEV', 'DEVELOPMENT', 'a.jar', 'x', 'SUCCESS', 'x', '{"place":"h:22 /a.jar"}')`)
    old.close()
    const updated = new Store(openDatabase(file))
    expect([updated.profiles().map((item) => [item.id, item.projectId]), updated.deployment(3).profileId]).toEqual([[[7, 1]], 7])
    expect(updated.db.prepare('SELECT place FROM deployments').pluck().all()).toEqual(['h:22 /a.jar'])
    expect(updated.db.pragma('foreign_key_check')).toEqual([])
    updated.removeProject(1)
    expect([updated.profiles(), updated.deployment(3).profileId], 'the links still work').toEqual([[], null])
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
