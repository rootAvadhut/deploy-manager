export type Environment = 'DEVELOPMENT' | 'UAT' | 'PRODUCTION'
export type BuildTool = 'MAVEN' | 'GRADLE'
export type AuthMethod = 'PASSWORD' | 'KEY' | 'AGENT'
export type DeploymentType = 'DOCKER_COMPOSE' | 'TOMCAT' | 'SYSTEMD' | 'CUSTOM'
/** TOMCAT reads catalina.out and then checks that the app answers. */
export type HealthType = 'DOCKER' | 'TOMCAT' | 'HTTP' | 'TCP' | 'RUNNING'
export type RunStatus = 'RUNNING' | 'SUCCESS' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'
export type StepStatus = 'PENDING' | 'RUNNING' | 'SUCCESS' | 'WARNING' | 'FAILED' | 'SKIPPED'

export interface ModuleInfo {
  /** Path relative to the project root, '' for a single-module project. Always uses '/'. */
  path: string
  name: string
  packaging: string
  /** True when the module produces a runnable Spring Boot JAR or WAR. */
  deployable: boolean
  javaVersion: string | null
  /** Where the build file says the artifact lands. Absolute path, or null when it cannot be worked out. */
  expectedArtifact: string | null
  port: number | null
  healthPath: string | null
}

export interface ComposeServiceHint {
  file: string
  service: string
  modulePath: string | null
}

export interface GitInfo {
  branch: string | null
  commit: string | null
  commitShort: string | null
  commitMessage: string | null
  commitDate: string | null
  remote: string | null
  dirtyFiles: number
}

export interface DiscoveredProject {
  name: string
  path: string
  buildTool: BuildTool
  modules: ModuleInfo[]
  profiles: string[]
  composeServices: ComposeServiceHint[]
  hasWrapper: boolean
  git: GitInfo | null
  registered: boolean
}

export interface Project extends Omit<DiscoveredProject, 'registered'> {
  id: number
  status: 'READY' | 'MISSING' | 'ERROR'
  statusMessage: string | null
  createdAt: string
}

export interface Server {
  id: number
  name: string
  host: string
  port: number
  username: string
  authMethod: AuthMethod
  privateKeyPath: string | null
  defaultDirectory: string | null
  environment: Environment
  useSudo: boolean
  hasSecret: boolean
  hostFingerprint: string | null
}

export interface ServerInput {
  id?: number
  name: string
  host: string
  port: number
  username: string
  authMethod: AuthMethod
  privateKeyPath: string | null
  defaultDirectory: string | null
  environment: Environment
  useSudo: boolean
  /** Password or key passphrase. undefined keeps the saved one, '' removes it. */
  secret?: string
}

export type ConnectionTest =
  | { status: 'OK'; /** The normal `ssh` command on this PC already trusted this server. */ knownHost: boolean; fingerprint: string; os: string; docker: string | null; compose: string | null }
  | { status: 'UNTRUSTED'; fingerprint: string; previous: string | null }
  | { status: 'FAILED'; message: string }

export interface RemoteContainer {
  id: string
  name: string
  image: string
  state: string
  status: string
  hasHealthCheck: boolean
  composeProject: string | null
  composeService: string | null
  workingDir: string | null
  configFiles: string[]
  envFiles: string[]
}

/** One Docker Compose stack, as its running containers describe it. */
export interface RemoteStack { composeProject: string; composeDirectory: string; composeFiles: string[]; composeEnvFiles: string[] }

export interface RemoteWebApp { fileName: string; directory: string; url: string | null; springProfile: string | null; size: number; modifiedAt: string; /** Where people put new WARs on this server, when one can be found. */ uploadDirectory: string | null; /** How WARs of this client are named there, without date and time. */ buildName: string | null }

/** One service of a stack, matched with the module of a local clone that builds its JAR. */
export interface StackService {
  service: string
  status: string | null
  hasHealthCheck: boolean
  /** Where the JAR goes, read from the build folder and the Dockerfile on the server. */
  remoteDirectory: string | null
  remoteFileName: string | null
  /** Null when this clone must not deploy here. With a `problem` a person has to choose it. */
  modulePath: string | null
  /** Maven profiles that give the JAR the name the server expects. */
  mavenProfiles: string[]
  localFileName: string | null
  port: number | null
  problem: string | null
}

export interface ProfileInput {
  id?: number
  name: string
  /** Null when no clone is on this PC. Then only files from other developers can be deployed with it. */
  projectId: number | null
  /** The module of the clone. Without a clone it is the service name that the received file gave. */
  modulePath: string
  serverId: number
  environment: Environment
  deploymentType: DeploymentType
  remoteDirectory: string
  remoteFileName: string
  /** Where uploads and backups are kept. Tomcat needs its own, because it loads whatever appears in webapps. */
  uploadDirectory: string | null
  /** With it every new WAR also stays in the upload folder, named with date and time. */
  buildName: string | null
  composeDirectory: string | null
  composeFiles: string[]
  composeEnvFiles: string[]
  composeProject: string | null
  composeService: string | null
  /** true: the JAR is copied into the image, so rebuild it. false: the JAR is mounted, so recreate only. */
  rebuildImage: boolean
  systemdService: string | null
  restartCommand: string | null
  statusCommand: string | null
  healthType: HealthType
  healthUrl: string | null
  healthPort: number | null
  healthTimeoutSeconds: number
  autoRollback: boolean
  /** When set, an artifact whose baked-in Spring profile differs is refused. */
  expectedSpringProfile: string | null
  /** Used for every build that deploys with this profile, because they can change the JAR name. */
  mavenProfiles: string[]
}

export interface DeploymentProfile extends ProfileInput {
  id: number
  projectName: string
  projectPath: string
  serverName: string
}

export interface ArtifactCandidate {
  path: string
  fileName: string
  size: number
  modifiedAt: string
  runnable: boolean
  startClass: string | null
  bootVersion: string | null
  bakedProfile: string | null
  expected: boolean
}

export interface BuildRecord {
  id: number
  projectId: number | null
  projectName: string
  projectPath: string
  modulePath: string
  branch: string | null
  commit: string | null
  dirtyFiles: number
  command: string
  status: RunStatus
  startedAt: string
  durationMs: number | null
  error: string | null
  artifactPath: string | null
  artifactName: string | null
  artifactVersion: string | null
  artifactSize: number | null
  artifactSha256: string | null
  artifactBakedProfile: string | null
  /** False once old stored artifacts have been pruned. */
  artifactAvailable: boolean
  /** Set when another developer built this file and sent it. */
  received: Received | null
}

export interface Received {
  /** The name of the ZIP, JAR or WAR as it arrived. */
  file: string
  /** The Google Drive link it came from. */
  link: string | null
  artifactId: string | null
  /** When it was built, as far as the file itself tells. */
  madeAt: string | null
  /** The Spring profiles it brings settings for. */
  settings: string[]
}

/** A file compared with the one that is live now. */
export interface LiveComparison {
  /** The live file this was compared with. The deployment stops when it is another one by then. Null when there is none. */
  liveSha256: string | null
  /** When the live file was built. Null when it does not tell. */
  liveMadeAt: string | null
  /** Why this file may not be deployed there. */
  problem: string | null
  /** Things only the developer who built the file can answer. */
  doubts: string[]
  /** What the check of the server found. */
  notes: string[]
  added: string[]
  changed: string[]
  removed: string[]
}

/** Whether a received file belongs to a deployment profile. A problem means it is refused there. */
export interface ReceivedFit {
  profileId: number
  name: string
  serverName: string
  environment: Environment
  problem: string | null
  warning: string | null
}

/** A place this app put a file, and whether that file is still the newest one there. */
export interface FilePlace { place: string; /** Every profile that leads to this place now. None after it was removed or changed. */ profileIds: number[]; serverName: string; at: string; live: boolean }

export interface ReceivedFile extends BuildRecord { received: Received; fits: ReceivedFit[]; places: FilePlace[] }

export type ReceivedSource = { link: string } | { path: string }

export interface DeploymentRecord {
  id: number
  kind: 'DEPLOY' | 'ROLLBACK'
  buildId: number | null
  profileId: number | null
  rollbackOf: number | null
  projectName: string
  projectPath: string
  modulePath: string
  profileName: string
  serverName: string
  environment: Environment
  branch: string | null
  commit: string | null
  dirtyFiles: number
  artifactName: string
  artifactVersion: string | null
  artifactSha256: string
  status: RunStatus
  startedAt: string
  durationMs: number | null
  error: string | null
  canRollback: boolean
  steps: RunStep[]
  received: Received | null
}

export interface RunStep {
  key: string
  label: string
  status: StepStatus
  detail: string | null
  /** The service this step belongs to, when one run deploys several. */
  group?: string
}

export type BuildAction = 'CLEAN' | 'BUILD' | 'PACKAGE' | 'CLEAN_PACKAGE' | 'CUSTOM'

export interface BuildRequest {
  projectId: number
  /** One or more modules. An empty path is the project itself. */
  modulePaths: string[]
  action: BuildAction
  customArgs: string
  skipTests: boolean
  mavenProfiles: string[]
}

export interface RunRequest {
  build: BuildRequest
  /** Empty means Build Only. Several must share one clone and one server. */
  profileIds: number[]
  confirmation: string | null
}

export interface RunState {
  id: string
  title: string
  kind: 'BUILD' | 'BUILD_AND_DEPLOY' | 'DEPLOY' | 'ROLLBACK' | 'RECEIVE'
  status: RunStatus
  steps: RunStep[]
  startedAt: string
  finishedAt: string | null
  error: string | null
  hint: string | null
  /** One per service that was built, or per file that was received. */
  buildIds: number[]
  /** The services whose log can be opened while this runs. */
  profileIds: number[]
  cancellable: boolean
  /** Filled when several runnable files exist and the app must not guess. */
  artifactChoices: ArtifactCandidate[]
}

export interface LogLine {
  runId: string
  seq: number
  level: 'info' | 'warn' | 'error' | 'cmd' | 'ok'
  text: string
}

export interface ToolInfo {
  javaHome: string | null
  javaVersion: string | null
  mavenHome: string | null
  mavenVersion: string | null
  gradleVersion: string | null
  gitVersion: string | null
  jdks: { path: string; version: string }[]
}

export interface Settings {
  theme: 'dark' | 'light'
  javaHome: string | null
  mavenHome: string | null
  scanDepth: number
  keepArtifacts: number
  preferWrapper: boolean
}

export interface DashboardData {
  projects: number
  servers: number
  profiles: number
  deploymentsSucceeded: number
  deploymentsFailed: number
  recentBuilds: BuildRecord[]
  recentDeployments: DeploymentRecord[]
}

/** What somebody does with a service they have reserved. */
export type Stage = 'BUILD' | 'ANSWER' | 'WAIT' | 'DEPLOY' | 'ROLLBACK'
/** Somebody else who has reserved a service on the server. */
export interface Holder {
  who: string
  /** Not known when they use version 0.2.3. */
  stage: Stage | null
  since: string | null
  /** Only set when their PC has stopped answering: then the service is free again at this time. */
  freeAt: string | null
}
/** `retry` is false when trying again by itself could lock the account. */
export interface HoldersReport { holders: Record<number, Holder>; problem: string | null; retry: boolean }

export interface DeployPreview {
  confirmationPhrase: string | null
  warnings: string[]
  profiles: DeploymentProfile[]
  server: Server
  git: GitInfo | null
}

export interface Api {
  dashboard(): Promise<DashboardData>
  settingsGet(): Promise<Settings>
  settingsSave(settings: Settings): Promise<Settings>
  toolsDetect(): Promise<ToolInfo>
  pickDirectory(): Promise<string | null>
  pickFile(): Promise<string | null>
  openFolder(path: string): Promise<void>
  projectsList(): Promise<Project[]>
  projectsScan(root: string): Promise<DiscoveredProject[]>
  projectsRegister(paths: string[]): Promise<Project[]>
  projectsRefresh(id: number): Promise<Project>
  projectsRemove(id: number): Promise<void>
  projectsBranches(id: number): Promise<string[]>
  projectsSwitchBranch(id: number, branch: string, confirmed: boolean): Promise<Project>
  serversList(): Promise<Server[]>
  serversSave(input: ServerInput): Promise<Server>
  serversRemove(id: number): Promise<void>
  /** The private key the normal `ssh` command uses on this PC. */
  serversDefaultKey(): Promise<string | null>
  serversTest(id: number): Promise<ConnectionTest>
  serversTrust(id: number, fingerprint: string): Promise<Server>
  /** Replaces the saved password with a new key that only this app uses. */
  serversCreateKey(id: number): Promise<Server>
  serversContainers(id: number): Promise<RemoteContainer[]>
  serversWebApps(id: number): Promise<RemoteWebApp[]>
  /** Without a clone (null) nothing is matched, only the files on the server are read. */
  serversStack(id: number, projectId: number | null, stack: RemoteStack): Promise<StackService[]>
  profilesList(): Promise<DeploymentProfile[]>
  profilesSave(input: ProfileInput): Promise<DeploymentProfile>
  profilesRemove(id: number): Promise<void>
  /** `buildId` is the stored file that will be deployed. Null means the clone is built first. */
  profilesPreview(ids: number[], buildId: number | null): Promise<DeployPreview>
  /** Exactly these service logs are open from now on. Lines arrive as `logs:update`. */
  logsSet(profileIds: number[]): Promise<void>
  profilesStatus(id: number): Promise<string>
  /** Who else is changing these services now. All profiles belong to one server. Read-only. */
  profilesHolders(ids: number[]): Promise<HoldersReport>
  runsStart(request: RunRequest): Promise<RunState>
  /** `liveSha256` comes from the comparison the user has just seen. */
  runsDeployBuild(buildId: number, profileId: number, confirmation: string | null, liveSha256: string | null): Promise<RunState>
  runsRollback(deploymentId: number, confirmation: string | null): Promise<RunState>
  runsChooseArtifact(runId: string, path: string): Promise<void>
  runsCancel(runId: string): Promise<void>
  runsList(): Promise<RunState[]>
  runsLog(runId: string): Promise<LogLine[]>
  /** Reads a ZIP, JAR or WAR from another developer and keeps what can be deployed. */
  receivedStart(source: ReceivedSource): Promise<RunState>
  receivedPick(): Promise<string | null>
  receivedList(): Promise<ReceivedFile[]>
  /** Checks the server and compares the file with the live one. Read-only. */
  buildsCompare(buildId: number, profileId: number): Promise<LiveComparison>
  buildsList(): Promise<BuildRecord[]>
  updateGet(): Promise<UpdateState>
  updateCheck(): Promise<void>
  /** Closes the app, installs the downloaded version and starts it. Refused while something runs. */
  updateInstall(): Promise<void>
  buildsLog(id: number): Promise<string>
  deploymentsList(): Promise<DeploymentRecord[]>
  deploymentsLog(id: number): Promise<string>
  /** What the replaced container had logged, or null when nothing was kept. */
  deploymentsOldLog(id: number): Promise<string | null>
}

/** Every method above, listed once so preload and main can only expose these. */
export const API_METHODS = [
  'dashboard', 'settingsGet', 'settingsSave', 'toolsDetect', 'pickDirectory', 'pickFile', 'openFolder',
  'projectsList', 'projectsScan', 'projectsRegister', 'projectsRefresh', 'projectsRemove', 'projectsBranches', 'projectsSwitchBranch',
  'serversList', 'serversSave', 'serversRemove', 'serversDefaultKey', 'serversTest', 'serversTrust', 'serversCreateKey', 'serversContainers', 'serversWebApps', 'serversStack',
  'profilesList', 'profilesSave', 'profilesRemove', 'profilesPreview', 'profilesStatus', 'profilesHolders', 'logsSet',
  'runsStart', 'runsDeployBuild', 'runsRollback', 'runsChooseArtifact', 'runsCancel', 'runsList', 'runsLog',
  'receivedStart', 'receivedPick', 'receivedList', 'buildsCompare', 'buildsList', 'buildsLog', 'deploymentsList', 'deploymentsLog', 'deploymentsOldLog',
  'updateGet', 'updateCheck', 'updateInstall'
] as const satisfies readonly (keyof Api)[]

export const MAX_OPEN_LOGS = 6

export interface ServiceLine {
  seq: number
  /** Lines of one message have the same number, for example an error and its stack trace. */
  entry: number
  /** "mark" is a remark of this app, such as a restart. */
  level: 'info' | 'warn' | 'error' | 'mark'
  at: string | null
  text: string
}

/** One log that is open on the screen. */
export interface LogState {
  profileId: number
  name: string
  serverName: string
  environment: Environment
  /** One Tomcat writes the lines of all its clients into the same file. */
  shared: boolean
  state: 'CONNECTING' | 'LIVE' | 'LOST' | 'STOPPED'
  problem: string | null
  checkedAt: string | null
  startedAt: string | null
  lastLineAt: string | null
}
/** `logs` always holds every open log, `lines` only what is new, by profile. */
export interface LogUpdate { logs: LogState[]; lines: Record<number, ServiceLine[]> }

/** OFF: this copy was not installed, so it cannot update itself. */
export interface UpdateState { version: string; state: 'OFF' | 'CURRENT' | 'CHECKING' | 'DOWNLOADING' | 'READY' | 'FAILED'; next: string | null; percent: number; problem: string | null; checkedAt: string | null }

export interface EventMap {
  'app:update': UpdateState
  'logs:update': LogUpdate
  'run:state': RunState
  'run:log': LogLine[]
}
