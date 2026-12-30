import { randomUUID } from 'node:crypto'
import type {
  BuildRecord, DashboardData, DeploymentProfile, DeploymentRecord, DiscoveredProject, FilePlace, ProfileInput, Received, RunStatus, RunStep,
  Server, ServerInput, Settings
} from '@shared/types'
import { placeOf } from '../core/deploy'
import { UserError } from '../core/errors'
import type { Db } from './database'

type Row = Record<string, any>
export type StoredProject = Omit<DiscoveredProject, 'registered' | 'git'> & { id: number; createdAt: string }

/** What a rollback needs. Saved before anything on the server is replaced. */
export interface RestorePoint {
  backupPath: string | null
  previousSha256: string | null
  imageName: string | null
  rollbackImage: string | null
  /** The exact server, file and service it belongs to. A profile can be pointed elsewhere later. */
  place: string
}

export const DEFAULT_SETTINGS: Settings = { theme: 'dark', javaHome: null, mavenHome: null, scanDepth: 4, keepArtifacts: 10, preferWrapper: false }

const now = (): string => new Date().toISOString()

function unique<T>(what: string, action: () => T): T {
  try { return action() }
  catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') throw new UserError(`${what} with this name already exists.`)
    throw error
  }
}

export class Store {
  constructor(readonly db: Db) {}

  // Settings
  settings(): Settings {
    const rows = this.db.prepare("SELECT key, value FROM settings WHERE key <> 'installationId'").all() as Row[]
    return { ...DEFAULT_SETTINGS, ...Object.fromEntries(rows.map((row) => [row['key'], JSON.parse(row['value'])])) }
  }
  saveSettings(settings: Settings): Settings {
    const save = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    this.db.transaction(() => { for (const [key, value] of Object.entries(settings)) save.run(key, JSON.stringify(value)) })()
    return this.settings()
  }
  /** Made once for each installation. Other PCs never have the same one. */
  installationId(): string {
    return (this.db.prepare("INSERT INTO settings (key, value) VALUES ('installationId', ?) ON CONFLICT(key) DO UPDATE SET value = value RETURNING value").get(randomUUID()) as Row)['value']
  }

  // Projects
  private toProject = (row: Row): StoredProject => ({
    id: row['id'], name: row['name'], path: row['path'], buildTool: row['build_tool'], modules: JSON.parse(row['modules']),
    profiles: JSON.parse(row['profiles']), composeServices: JSON.parse(row['compose_services']), hasWrapper: !!row['has_wrapper'], createdAt: row['created_at']
  })
  projects(): StoredProject[] { return (this.db.prepare('SELECT * FROM projects ORDER BY path').all() as Row[]).map(this.toProject) }
  project(id: number): StoredProject {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined
    if (!row) throw new UserError('This project is no longer registered.')
    return this.toProject(row)
  }
  saveProject(project: Omit<DiscoveredProject, 'registered'>): StoredProject {
    const row = this.db.prepare(`
      INSERT INTO projects (name, path, build_tool, modules, profiles, compose_services, has_wrapper, created_at)
      VALUES (@name, @path, @buildTool, @modules, @profiles, @composeServices, @hasWrapper, @createdAt)
      ON CONFLICT(path) DO UPDATE SET name = excluded.name, build_tool = excluded.build_tool, modules = excluded.modules,
        profiles = excluded.profiles, compose_services = excluded.compose_services, has_wrapper = excluded.has_wrapper
      RETURNING *`).get({
      name: project.name, path: project.path, buildTool: project.buildTool, modules: JSON.stringify(project.modules), profiles: JSON.stringify(project.profiles),
      composeServices: JSON.stringify(project.composeServices), hasWrapper: project.hasWrapper ? 1 : 0, createdAt: now()
    }) as Row
    return this.toProject(row)
  }
  removeProject(id: number): void { this.db.prepare('DELETE FROM projects WHERE id = ?').run(id) }

  // Servers. The encrypted secret never leaves this class except through secret().
  private toServer = (row: Row): Server => ({
    id: row['id'], name: row['name'], host: row['host'], port: row['port'], username: row['username'], authMethod: row['auth_method'],
    privateKeyPath: row['private_key_path'], defaultDirectory: row['default_directory'], environment: row['environment'],
    useSudo: !!row['use_sudo'], hasSecret: row['secret'] !== null, hostFingerprint: row['host_fingerprint']
  })
  servers(): Server[] { return (this.db.prepare('SELECT * FROM servers ORDER BY name').all() as Row[]).map(this.toServer) }
  server(id: number): Server {
    const row = this.db.prepare('SELECT * FROM servers WHERE id = ?').get(id) as Row | undefined
    if (!row) throw new UserError('This server no longer exists.')
    return this.toServer(row)
  }
  secret(id: number): Buffer | null { return (this.db.prepare('SELECT secret FROM servers WHERE id = ?').get(id) as Row | undefined)?.['secret'] ?? null }
  /** `secret`: undefined keeps the stored one, null clears it. */
  saveServer(input: ServerInput, secret: Buffer | null | undefined): Server {
    const values = {
      id: input.id ?? null, name: input.name, host: input.host, port: input.port, username: input.username, authMethod: input.authMethod,
      privateKeyPath: input.privateKeyPath, defaultDirectory: input.defaultDirectory, environment: input.environment, useSudo: input.useSudo ? 1 : 0
    }
    return unique('A server', () => this.db.transaction(() => {
      let id = input.id
      if (id === undefined) {
        id = Number(this.db.prepare(`INSERT INTO servers (id, name, host, port, username, auth_method, private_key_path, default_directory, environment, use_sudo)
          VALUES (@id, @name, @host, @port, @username, @authMethod, @privateKeyPath, @defaultDirectory, @environment, @useSudo)`).run(values).lastInsertRowid)
      } else {
        const before = this.server(id)
        this.db.prepare(`UPDATE servers SET name=@name, host=@host, port=@port, username=@username, auth_method=@authMethod, private_key_path=@privateKeyPath,
          default_directory=@defaultDirectory, environment=@environment, use_sudo=@useSudo WHERE id=@id`).run(values)
        // Another address is another machine: it must be trusted again, and it must not receive the old password. The passphrase of a key never leaves this PC.
        if (before.host !== input.host || before.port !== input.port) {
          this.db.prepare('UPDATE servers SET host_fingerprint = NULL WHERE id = ?').run(id)
          if (secret === undefined && before.authMethod !== 'KEY') secret = null
        }
        if (before.authMethod !== input.authMethod && secret === undefined) secret = null
      }
      if (secret !== undefined) this.db.prepare('UPDATE servers SET secret = ? WHERE id = ?').run(secret, id)
      return this.server(id)
    })())
  }
  trustServer(id: number, fingerprint: string): Server {
    this.db.prepare('UPDATE servers SET host_fingerprint = ? WHERE id = ?').run(fingerprint, id)
    return this.server(id)
  }
  removeServer(id: number): void {
    const used = this.db.prepare('SELECT name FROM deployment_profiles WHERE server_id = ?').all(id) as Row[]
    if (used.length > 0) throw new UserError(`This server is used by: ${used.map((row) => row['name']).join(', ')}. Remove those deployment profiles first.`)
    this.db.prepare('DELETE FROM servers WHERE id = ?').run(id)
  }

  // Deployment profiles
  private profileQuery = `SELECT p.*, COALESCE(pr.name, NULLIF(p.module_path, ''), p.name) AS project_name, COALESCE(pr.path, '') AS project_path, s.name AS server_name
    FROM deployment_profiles p LEFT JOIN projects pr ON pr.id = p.project_id JOIN servers s ON s.id = p.server_id`
  private toProfile = (row: Row): DeploymentProfile => ({
    mavenProfiles: [], uploadDirectory: null, buildName: null, ...(JSON.parse(row['config']) as Omit<ProfileInput, 'mavenProfiles' | 'uploadDirectory' | 'buildName'>), id: row['id'], name: row['name'], projectId: row['project_id'], serverId: row['server_id'],
    modulePath: row['module_path'], environment: row['environment'], deploymentType: row['deployment_type'],
    projectName: row['project_name'], projectPath: row['project_path'], serverName: row['server_name']
  })
  profiles(): DeploymentProfile[] { return (this.db.prepare(`${this.profileQuery} ORDER BY p.name`).all() as Row[]).map(this.toProfile) }
  profile(id: number): DeploymentProfile {
    const row = this.db.prepare(`${this.profileQuery} WHERE p.id = ?`).get(id) as Row | undefined
    if (!row) throw new UserError('This deployment profile no longer exists.')
    return this.toProfile(row)
  }
  saveProfile(input: ProfileInput): DeploymentProfile {
    const { id, name, projectId, serverId, modulePath, environment, deploymentType, ...config } = input
    const values = { id: id ?? null, name, projectId, serverId, modulePath, environment, deploymentType, config: JSON.stringify(config) }
    return unique('A deployment profile', () => {
      if (id === undefined) {
        const result = this.db.prepare(`INSERT INTO deployment_profiles (id, name, project_id, server_id, module_path, environment, deployment_type, config)
          VALUES (@id, @name, @projectId, @serverId, @modulePath, @environment, @deploymentType, @config)`).run(values)
        return this.profile(Number(result.lastInsertRowid))
      }
      this.db.prepare(`UPDATE deployment_profiles SET name=@name, project_id=@projectId, server_id=@serverId, module_path=@modulePath,
        environment=@environment, deployment_type=@deploymentType, config=@config WHERE id=@id`).run(values)
      return this.profile(id)
    })
  }
  removeProfile(id: number): void { this.db.prepare('DELETE FROM deployment_profiles WHERE id = ?').run(id) }

  // Builds
  private toBuild = (row: Row): BuildRecord => ({
    id: row['id'], projectId: row['project_id'], projectName: row['project_name'], projectPath: row['project_path'], modulePath: row['module_path'],
    branch: row['branch'], commit: row['commit_hash'], dirtyFiles: row['dirty_files'], command: row['command'], status: row['status'],
    startedAt: row['started_at'], durationMs: row['duration_ms'], error: row['error'], artifactPath: row['artifact_path'], artifactName: row['artifact_name'],
    artifactVersion: row['artifact_version'], artifactSize: row['artifact_size'], artifactSha256: row['artifact_sha256'],
    artifactBakedProfile: row['artifact_baked_profile'], artifactAvailable: row['artifact_path'] !== null,
    received: row['received'] ? JSON.parse(row['received']) : null
  })
  startBuild(build: { projectId: number | null; projectName: string; projectPath: string; modulePath: string; branch: string | null; commit: string | null; dirtyFiles: number; command: string; received?: Received }): number {
    return Number(this.db.prepare(`INSERT INTO builds (project_id, project_name, project_path, module_path, branch, commit_hash, dirty_files, command, received, status, started_at)
      VALUES (@projectId, @projectName, @projectPath, @modulePath, @branch, @commit, @dirtyFiles, @command, @received, 'RUNNING', @startedAt)`).run({ ...build, received: build.received ? JSON.stringify(build.received) : null, startedAt: now() }).lastInsertRowid)
  }
  finishBuild(id: number, status: RunStatus, durationMs: number, error: string | null): void {
    this.db.prepare('UPDATE builds SET status = ?, duration_ms = ?, error = ? WHERE id = ?').run(status, durationMs, error, id)
  }
  setBuildArtifact(id: number, artifact: { path: string; name: string; version: string | null; size: number; sha256: string; bakedProfile: string | null }): void {
    this.db.prepare(`UPDATE builds SET artifact_path=@path, artifact_name=@name, artifact_version=@version, artifact_size=@size,
      artifact_sha256=@sha256, artifact_baked_profile=@bakedProfile WHERE id=@id`).run({ ...artifact, id })
  }
  build(id: number): BuildRecord {
    const row = this.db.prepare('SELECT * FROM builds WHERE id = ?').get(id) as Row | undefined
    if (!row) throw new UserError('This build no longer exists.')
    return this.toBuild(row)
  }
  /** Builds made by this app. Files from other developers are listed by received(). */
  builds(limit = 200): BuildRecord[] { return (this.db.prepare('SELECT * FROM builds WHERE received IS NULL ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map(this.toBuild) }
  received(limit = 200): BuildRecord[] { return (this.db.prepare(`SELECT * FROM builds WHERE received IS NOT NULL AND status = 'SUCCESS' ORDER BY id DESC LIMIT ?`).all(limit) as Row[]).map(this.toBuild) }
  /** Forgets stored artifacts beyond the newest `keep` for one module and returns their build ids. */
  expireArtifacts(projectPath: string, modulePath: string, keep: number): number[] {
    const rows = this.db.prepare(`SELECT id FROM builds WHERE project_path = ? AND module_path = ? AND artifact_path IS NOT NULL ORDER BY id DESC LIMIT -1 OFFSET ?`).all(projectPath, modulePath, keep) as Row[]
    const ids = rows.map((row) => row['id'] as number)
    const clear = this.db.prepare('UPDATE builds SET artifact_path = NULL WHERE id = ?')
    ids.forEach((id) => clear.run(id))
    return ids
  }

  // Deployments
  private toDeployment = (row: Row): DeploymentRecord => ({
    id: row['id'], kind: row['kind'], buildId: row['build_id'], profileId: row['profile_id'], rollbackOf: row['rollback_of'], projectName: row['project_name'],
    projectPath: row['project_path'], modulePath: row['module_path'], profileName: row['profile_name'], serverName: row['server_name'], environment: row['environment'],
    branch: row['branch'], commit: row['commit_hash'], dirtyFiles: row['dirty_files'], artifactName: row['artifact_name'], artifactVersion: row['artifact_version'],
    artifactSha256: row['artifact_sha256'], status: row['status'], startedAt: row['started_at'], durationMs: row['duration_ms'], error: row['error'],
    steps: JSON.parse(row['steps']), canRollback: !!row['can_rollback'], received: row['received'] ? JSON.parse(row['received']) : null
  })
  // Only the newest deployment of a profile can be undone, and only when a backup was taken.
  private deploymentQuery = `SELECT d.*, (d.restore IS NOT NULL AND json_extract(d.restore, '$.backupPath') IS NOT NULL AND d.kind = 'DEPLOY' AND d.status <> 'RUNNING'
      AND d.profile_id IS NOT NULL AND d.id = (SELECT MAX(x.id) FROM deployments x WHERE x.profile_id = d.profile_id AND x.restore IS NOT NULL)) AS can_rollback,
      (SELECT b.received FROM builds b WHERE b.id = d.build_id) AS received FROM deployments d`
  startDeployment(input: { kind: 'DEPLOY' | 'ROLLBACK'; build: BuildRecord | null; rollbackOf: DeploymentRecord | null; profile: DeploymentProfile; artifactName: string; artifactSha256: string }): number {
    const source = input.build ?? input.rollbackOf
    return Number(this.db.prepare(`INSERT INTO deployments (kind, build_id, profile_id, rollback_of, project_name, project_path, module_path, profile_name, server_name, environment,
        branch, commit_hash, dirty_files, artifact_name, artifact_version, artifact_sha256, status, started_at, place)
      VALUES (@kind, @buildId, @profileId, @rollbackOf, @projectName, @projectPath, @modulePath, @profileName, @serverName, @environment,
        @branch, @commit, @dirtyFiles, @artifactName, @artifactVersion, @artifactSha256, 'RUNNING', @startedAt, @place)`).run({
      kind: input.kind, buildId: input.build?.id ?? null, profileId: input.profile.id, rollbackOf: input.rollbackOf?.id ?? null,
      projectName: input.profile.projectName, projectPath: input.profile.projectPath, modulePath: input.profile.modulePath, profileName: input.profile.name,
      serverName: input.profile.serverName, environment: input.profile.environment, branch: input.kind === 'ROLLBACK' ? null : source?.branch ?? null,
      commit: input.kind === 'ROLLBACK' ? null : source?.commit ?? null, dirtyFiles: input.kind === 'ROLLBACK' ? 0 : source?.dirtyFiles ?? 0,
      artifactName: input.artifactName, artifactVersion: input.build?.artifactVersion ?? null, artifactSha256: input.artifactSha256, startedAt: now(),
      place: placeOf(input.profile, this.server(input.profile.serverId))
    }).lastInsertRowid)
  }
  saveRestorePoint(id: number, restore: RestorePoint): void { this.db.prepare('UPDATE deployments SET restore = ? WHERE id = ?').run(JSON.stringify(restore), id) }
  /** Called when the server was put back to its earlier state, so there is nothing left to undo. */
  clearRestorePoint(id: number): void { this.db.prepare('UPDATE deployments SET restore = NULL WHERE id = ?').run(id) }
  restorePoint(id: number): RestorePoint | null {
    const row = this.db.prepare('SELECT restore FROM deployments WHERE id = ?').get(id) as Row | undefined
    return row?.['restore'] ? JSON.parse(row['restore']) : null
  }
  finishDeployment(id: number, status: RunStatus, durationMs: number, error: string | null, steps: RunStep[]): void {
    this.db.prepare('UPDATE deployments SET status = ?, duration_ms = ?, error = ?, steps = ? WHERE id = ?').run(status, durationMs, error, JSON.stringify(steps), id)
  }
  deployment(id: number): DeploymentRecord {
    const row = this.db.prepare(`${this.deploymentQuery} WHERE d.id = ?`).get(id) as Row | undefined
    if (!row) throw new UserError('This deployment no longer exists.')
    return this.toDeployment(row)
  }
  deployments(limit = 300): DeploymentRecord[] { return (this.db.prepare(`${this.deploymentQuery} ORDER BY d.id DESC LIMIT ?`).all(limit) as Row[]).map(this.toDeployment) }

  /**
   * Where each file runs now and where it ran before, by its SHA-256. Only deployments of this app are known here.
   * After a deployment that ended badly nobody can say from here which file runs, so then none is called live.
   */
  placesOf(): Map<string, FilePlace[]> {
    const places = new Map<string, FilePlace[]>()
    const servers = new Map(this.servers().map((server) => [server.id, server]))
    const profiles = this.profiles().map((profile) => ({ id: profile.id, place: placeOf(profile, servers.get(profile.serverId)!) }))
    const decided = new Set<string>()
    // Without a restore point a failed deployment changed nothing, or it was put back.
    const rows = this.db.prepare(`SELECT status, artifact_sha256, server_name, started_at, place FROM deployments
      WHERE place IS NOT NULL AND (status = 'SUCCESS' OR kind = 'ROLLBACK' OR restore IS NOT NULL) ORDER BY id DESC`).all() as Row[]
    for (const { status, artifact_sha256: sha, server_name: serverName, started_at: at, place } of rows) {
      const live = status === 'SUCCESS' && !decided.has(place)
      decided.add(place)
      const known = places.get(sha) ?? []
      if (status === 'SUCCESS' && !known.some((item) => item.place === place)) places.set(sha, [...known, { place, profileIds: profiles.filter((item) => item.place === place).map((item) => item.id), serverName, at, live }])
    }
    return places
  }

  /** Runs that were active when the app closed cannot be trusted, so they are never shown as finished. */
  markInterrupted(): void {
    this.db.prepare(`UPDATE builds SET status = 'INTERRUPTED', error = 'The app closed during this build.' WHERE status = 'RUNNING'`).run()
    this.db.prepare(`UPDATE deployments SET status = 'INTERRUPTED', error = 'The app closed during this deployment. Check the server before deploying again.' WHERE status = 'RUNNING'`).run()
  }

  dashboard(): DashboardData {
    const count = (sql: string): number => (this.db.prepare(sql).get() as { n: number }).n
    return {
      projects: count('SELECT COUNT(*) n FROM projects'),
      servers: count('SELECT COUNT(*) n FROM servers'),
      profiles: count('SELECT COUNT(*) n FROM deployment_profiles'),
      deploymentsSucceeded: count(`SELECT COUNT(*) n FROM deployments WHERE status = 'SUCCESS'`),
      deploymentsFailed: count(`SELECT COUNT(*) n FROM deployments WHERE status IN ('FAILED','INTERRUPTED')`),
      recentBuilds: this.builds(6), recentDeployments: this.deployments(6)
    }
  }
}
