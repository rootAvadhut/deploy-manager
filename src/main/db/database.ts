import Database from 'better-sqlite3'

export type Db = Database.Database

/** Each entry runs once, in order. Never edit a released entry; add a new one. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE projects (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE COLLATE NOCASE,
    build_tool TEXT NOT NULL CHECK (build_tool IN ('MAVEN','GRADLE')),
    modules TEXT NOT NULL,
    profiles TEXT NOT NULL,
    compose_services TEXT NOT NULL,
    has_wrapper INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE servers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    username TEXT NOT NULL,
    auth_method TEXT NOT NULL CHECK (auth_method IN ('PASSWORD','KEY','AGENT')),
    private_key_path TEXT,
    default_directory TEXT,
    environment TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT','UAT','PRODUCTION')),
    use_sudo INTEGER NOT NULL DEFAULT 0,
    host_fingerprint TEXT,
    secret BLOB
  );

  CREATE TABLE deployment_profiles (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE RESTRICT,
    module_path TEXT NOT NULL,
    environment TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT','UAT','PRODUCTION')),
    deployment_type TEXT NOT NULL CHECK (deployment_type IN ('DOCKER_COMPOSE','TOMCAT','SYSTEMD','CUSTOM')),
    config TEXT NOT NULL
  );

  CREATE TABLE builds (
    id INTEGER PRIMARY KEY,
    project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    project_name TEXT NOT NULL,
    project_path TEXT NOT NULL,
    module_path TEXT NOT NULL,
    branch TEXT, commit_hash TEXT, dirty_files INTEGER NOT NULL DEFAULT 0,
    command TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL, duration_ms INTEGER, error TEXT,
    artifact_path TEXT, artifact_name TEXT, artifact_version TEXT, artifact_size INTEGER,
    artifact_sha256 TEXT, artifact_baked_profile TEXT
  );
  CREATE INDEX builds_started ON builds(started_at DESC);

  CREATE TABLE deployments (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('DEPLOY','ROLLBACK')),
    build_id INTEGER REFERENCES builds(id) ON DELETE SET NULL,
    profile_id INTEGER REFERENCES deployment_profiles(id) ON DELETE SET NULL,
    rollback_of INTEGER REFERENCES deployments(id),
    project_name TEXT NOT NULL, project_path TEXT NOT NULL, module_path TEXT NOT NULL,
    profile_name TEXT NOT NULL, server_name TEXT NOT NULL, environment TEXT NOT NULL,
    branch TEXT, commit_hash TEXT, dirty_files INTEGER NOT NULL DEFAULT 0,
    artifact_name TEXT NOT NULL, artifact_version TEXT, artifact_sha256 TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL, duration_ms INTEGER, error TEXT,
    steps TEXT NOT NULL DEFAULT '[]',
    restore TEXT
  );
  CREATE INDEX deployments_started ON deployments(started_at DESC);
  CREATE INDEX deployments_profile ON deployments(profile_id, id DESC);
  `,
  // Set for a file another developer built and sent. Those rows belong to no clone.
  'ALTER TABLE builds ADD COLUMN received TEXT'
]

export function openDatabase(file: string): Db {
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  const version = db.pragma('user_version', { simple: true }) as number
  if (version > MIGRATIONS.length) {
    db.close()
    throw new Error('This database was created by a newer version of Deploy Manager.')
  }
  for (let next = version; next < MIGRATIONS.length; next++) {
    db.transaction(() => { db.exec(MIGRATIONS[next]!); db.pragma(`user_version = ${next + 1}`) })()
  }
  return db
}
