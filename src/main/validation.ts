import { tomcatOf } from './core/tomcat'
import { z } from 'zod'
import { remoteFileName } from './core/deploy'
import { UserError } from './core/errors'
import { remotePath } from './core/shell'

const id = z.number().int().positive()
const text = (max = 300) => z.string().trim().max(max).refine((value) => !/[\0\r\n]/.test(value), 'must be one line')
const required = (label: string, max = 300) => text(max).min(1, `${label} is required`)
const optional = (max = 500) => z.union([text(max), z.null()]).transform((value) => value || null)
const environment = z.enum(['DEVELOPMENT', 'UAT', 'PRODUCTION'])
const port = z.number().int().min(1).max(65_535)

/** Turns a thrown path error into a normal form error. */
const checked = (check: (value: string) => string) => z.string().transform((value, context) => {
  try { return check(value) }
  catch (error) { context.addIssue({ code: 'custom', message: (error as Error).message }); return z.NEVER }
})
const optionalChecked = (check: (value: string) => string) => z.union([z.null(), z.literal('').transform(() => null), checked(check)])

const mavenProfiles = z.array(z.string().regex(/^[\w.-]+$/)).max(20)
const composeProject = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]*$/, 'Compose project must use lower case letters, numbers, - and _')

export const schemas = {
  id,
  ids: z.array(id).min(1).max(50),
  openLogs: z.array(id).max(50),
  stack: z.object({
    composeProject, composeDirectory: checked((value) => remotePath(value, 'The compose folder')),
    composeFiles: z.array(required('Compose file')).max(10), composeEnvFiles: z.array(required('Env file')).max(10)
  }),
  path: required('Path', 1000),
  paths: z.array(required('Path', 1000)).min(1).max(500),
  received: z.union([z.object({ link: required('Link', 2000) }).strict(), z.object({ path: required('File', 1000) }).strict()]),
  buildId: z.union([id, z.null()]),
  sha256: z.union([z.string().regex(/^[0-9a-f]{64}$/), z.null()]),
  branch: required('Branch', 250).refine((value) => !value.startsWith('-'), 'is not a valid branch name'),
  boolean: z.boolean(),
  confirmation: z.union([z.string().max(300), z.null()]),
  runId: z.uuid(),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  settings: z.object({
    theme: z.enum(['dark', 'light']), javaHome: optional(1000), mavenHome: optional(1000),
    scanDepth: z.number().int().min(1).max(10), keepArtifacts: z.number().int().min(1).max(100), preferWrapper: z.boolean()
  }),
  server: z.object({
    id: id.optional(), name: required('Name', 80), port,
    host: required('Host', 255).regex(/^[A-Za-z0-9.:_-]+$/, 'Host must be a name or an IP address'),
    username: required('Username', 100), authMethod: z.enum(['PASSWORD', 'KEY', 'AGENT']), privateKeyPath: optional(1000),
    defaultDirectory: optionalChecked((value) => remotePath(value, 'The default folder')), environment, useSudo: z.boolean(), secret: z.string().max(2000).optional()
  }).refine((server) => server.authMethod !== 'KEY' || server.privateKeyPath, 'Choose the private key file'),
  profile: z.object({
    id: id.optional(), name: required('Name', 100), projectId: z.union([id, z.null()]), modulePath: text(300), serverId: id, environment,
    deploymentType: z.enum(['DOCKER_COMPOSE', 'TOMCAT', 'SYSTEMD', 'CUSTOM']),
    remoteDirectory: checked((value) => remotePath(value, 'The remote folder')), remoteFileName: checked((value) => remoteFileName(value.trim())),
    uploadDirectory: optionalChecked((value) => remotePath(value, 'The upload folder')),
    buildName: optionalChecked((value) => {
      const name = value.trim().replace(/\.war$/i, '')
      if (!/^[A-Za-z0-9][\w.-]{0,99}$/.test(name)) throw new UserError('The WAR name may only have letters, digits, dots, dashes and underscores.')
      return name
    }),
    composeDirectory: optionalChecked((value) => remotePath(value, 'The compose folder')),
    composeFiles: z.array(required('Compose file')).max(10), composeEnvFiles: z.array(required('Env file')).max(10),
    composeProject: z.union([z.null(), z.literal('').transform(() => null), composeProject]),
    composeService: z.union([z.null(), z.literal('').transform(() => null), z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'Compose service has a character that is not allowed')]),
    rebuildImage: z.boolean(),
    systemdService: z.union([z.null(), z.literal('').transform(() => null), z.string().trim().regex(/^[A-Za-z0-9][\w.@:-]*$/, 'Systemd service has a character that is not allowed')]),
    restartCommand: optional(2000), statusCommand: optional(2000),
    healthType: z.enum(['DOCKER', 'TOMCAT', 'HTTP', 'TCP', 'RUNNING']), healthUrl: optional(1000), healthPort: z.union([port, z.null()]),
    healthTimeoutSeconds: z.number().int().min(10).max(3600), autoRollback: z.boolean(), expectedSpringProfile: optional(100), mavenProfiles
  }).superRefine((profile, context) => {
    const need = (condition: unknown, message: string): void => { if (!condition) context.addIssue({ code: 'custom', message }) }
    if (profile.deploymentType === 'DOCKER_COMPOSE') {
      need(profile.composeDirectory, 'Enter the compose folder')
      need(profile.composeService, 'Enter the compose service')
      need(profile.composeProject, 'Enter the compose project. It keeps this deployment away from other stacks on the server')
    }
    if (profile.deploymentType === 'TOMCAT') {
      need(/\.war$/.test(profile.remoteFileName), 'Tomcat needs a file name that ends with .war')
      need(profile.uploadDirectory, 'Enter the upload folder')
      need(!`${profile.uploadDirectory}/`.startsWith(`${profile.remoteDirectory}/`), 'The upload folder must be outside webapps, because Tomcat loads everything it finds there')
      need(profile.healthType === 'TOMCAT', 'A Tomcat deployment uses the Tomcat health check')
      const { context: path } = tomcatOf(profile)
      need(profile.healthUrl && URL.canParse(profile.healthUrl) && `${new URL(profile.healthUrl).pathname}/`.startsWith(`${path}/`), `The health address must belong to this app, so its path must start with ${path || '/'}`)
    }
    if (profile.healthType === 'TOMCAT') need(profile.deploymentType === 'TOMCAT', 'The Tomcat health check needs a Tomcat deployment')
    if (profile.deploymentType === 'SYSTEMD') need(profile.systemdService, 'Enter the systemd service name')
    if (profile.deploymentType === 'CUSTOM') need(profile.restartCommand, 'Enter the restart command')
    if (profile.healthType === 'DOCKER') need(profile.deploymentType === 'DOCKER_COMPOSE', 'The Docker health check needs a Docker deployment')
    if (profile.healthType === 'HTTP' || profile.healthType === 'TOMCAT') need(profile.healthUrl && /^https?:\/\/[^\s]+$/.test(profile.healthUrl), 'Enter a health check address starting with http:// or https://')
    if (profile.healthType === 'TCP') need(profile.healthPort, 'Enter the port to check')
    if (profile.healthType === 'RUNNING') {
      need(profile.healthTimeoutSeconds >= 90, 'Wait at least 90 seconds, because the process must stay up for 60')
      need(profile.deploymentType !== 'CUSTOM' || profile.statusCommand, 'Enter a status command. Without one the app cannot tell whether the service is up')
    }
  }),
  run: z.object({
    build: z.object({
      projectId: id, modulePaths: z.array(text(300)).min(1, 'Choose at least one service').max(50), action: z.enum(['CLEAN', 'BUILD', 'PACKAGE', 'CLEAN_PACKAGE', 'CUSTOM']), customArgs: text(1000), skipTests: z.boolean(),
      mavenProfiles
    }).refine((build) => build.action !== 'CUSTOM' || build.customArgs, 'Enter the custom Maven arguments'),
    profileIds: z.array(id).max(50), confirmation: z.union([z.string().max(300), z.null()])
  })
}

/** One message per field, so an empty field is not reported twice. */
export const problems = (error: z.ZodError): string => [...new Map(error.issues.toReversed().map((issue) => [issue.path.join('.'), issue.message])).values()].toReversed().join('. ')
