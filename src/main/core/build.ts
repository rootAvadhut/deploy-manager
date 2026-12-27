import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { BuildRequest, Project, Settings } from '@shared/types'
import { UserError } from './errors'
import { runStreaming, splitArgs } from './process'
import { stripAnsi } from './redact'
import { findMavenHome } from './tools'

const GOALS: Record<Exclude<BuildRequest['action'], 'CUSTOM'>, string[]> = {
  CLEAN: ['clean'], BUILD: ['compile'], PACKAGE: ['package'], CLEAN_PACKAGE: ['clean', 'package']
}
const GRADLE_TASKS: typeof GOALS = { CLEAN: ['clean'], BUILD: ['classes'], PACKAGE: ['assemble'], CLEAN_PACKAGE: ['clean', 'assemble'] }

export function mavenArgs(request: BuildRequest): string[] {
  const args = ['-B', '-ntp', '-Dstyle.color=never']
  if (request.mavenProfiles.length > 0) args.push(`-P${request.mavenProfiles.join(',')}`)
  // -am also builds the shared modules these depend on, from the same source.
  if (request.modulePaths.every(Boolean)) args.push('-pl', request.modulePaths.join(','), '-am')
  args.push(...(request.action === 'CUSTOM' ? splitArgs(request.customArgs) : [...GOALS[request.action], ...splitArgs(request.customArgs)]))
  if (request.skipTests && !args.some((arg) => arg.startsWith('-DskipTests') || arg.startsWith('-Dmaven.test.skip'))) args.push('-DskipTests')
  return args
}

/** True when the requested build should leave a JAR or WAR behind. */
export function producesArtifact(request: BuildRequest): boolean {
  if (request.action === 'CUSTOM') return splitArgs(request.customArgs).some((arg) => /^(package|verify|install|assemble|build|bootJar|bootWar)$/.test(arg))
  return request.action === 'PACKAGE' || request.action === 'CLEAN_PACKAGE'
}

export interface PreparedBuild { file: string; args: string[]; env: NodeJS.ProcessEnv; display: string }

export async function prepareBuild(project: Project, request: BuildRequest, settings: Settings, javaHome: string | null): Promise<PreparedBuild> {
  if (!existsSync(project.path)) throw new UserError(`The project folder no longer exists: ${project.path}`)
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (javaHome) env['JAVA_HOME'] = javaHome
  if (project.buildTool === 'GRADLE') {
    const wrapper = join(project.path, 'gradlew.bat')
    const args = request.action === 'CUSTOM' ? splitArgs(request.customArgs) : [...GRADLE_TASKS[request.action], ...splitArgs(request.customArgs)]
    const file = existsSync(wrapper) ? wrapper : 'gradle.bat'
    return { file, args: [...args, '--console=plain'], env, display: `gradle ${args.join(' ')}` }
  }
  const wrapper = join(project.path, 'mvnw.cmd')
  const home = await findMavenHome(settings)
  const useWrapper = existsSync(wrapper) && (settings.preferWrapper || !home)
  if (!useWrapper && !home) throw new UserError('Maven was not found on this PC.', 'Set the Maven folder in Settings.')
  if (!javaHome) throw new UserError('No JDK was found on this PC.', 'Set the JDK folder in Settings.')
  const args = mavenArgs(request)
  return { file: useWrapper ? wrapper : join(home!, 'bin', 'mvn.cmd'), args, env, display: `${useWrapper ? 'mvnw' : 'mvn'} ${args.join(' ')}` }
}

export interface BuildProgress { module: string; index: number; total: number }

export function parseProgress(line: string): BuildProgress | null {
  const match = /^\[INFO\] Building (\S+).*\[(\d+)\/(\d+)\]\s*$/.exec(line)
  return match ? { module: match[1]!, index: Number(match[2]), total: Number(match[3]) } : null
}

const HINTS: [RegExp, string][] = [
  [/Failed to (?:delete|clean).*|The process cannot access the file/i, 'A file is in use. Stop the service if it is running locally from this clone, then build again.'],
  [/release version (\d+) not supported|invalid target release|UnsupportedClassVersionError/i, 'The selected JDK is too old for this project. Choose the right JDK in Settings.'],
  [/COMPILATION ERROR/i, 'The code does not compile. The first ERROR lines name the file and line.'],
  [/There are test failures|Failed to execute goal .*surefire/i, 'Tests failed. Fix them, or turn on "Skip tests" for this build.'],
  [/Could not (?:resolve dependencies|transfer artifact|find artifact)|Unknown host|Connection (?:refused|timed out)/i, 'Maven could not download a dependency. Check the network or VPN.'],
  [/Could not find the selected project in the reactor/i, 'This module is not in the root pom.xml on the current branch. Refresh the project.'],
  [/No compiler is provided in this environment/i, 'JAVA_HOME points to a JRE. Choose a JDK in Settings.'],
  [/OutOfMemoryError|insufficient memory/i, 'The PC ran out of memory during the build. Close other programs and try again.']
]

export const hintFor = (output: string): string | null => HINTS.find(([pattern]) => pattern.test(output))?.[1] ?? null

export interface BuildOutcome { exitCode: number; errors: string[]; hint: string | null }

export async function runBuild(build: PreparedBuild, cwd: string, signal: AbortSignal, onLine: (line: string, level: 'info' | 'warn' | 'error') => void): Promise<BuildOutcome> {
  const errors: string[] = []
  const exitCode = await runStreaming(build.file, build.args, {
    cwd, env: build.env, signal,
    onLine: (raw) => {
      const line = stripAnsi(raw)
      const level = /^\[ERROR\]|^FAILURE:|^ERROR/.test(line) ? 'error' : /^\[WARNING\]/.test(line) ? 'warn' : 'info'
      if (level === 'error' && errors.length < 60) errors.push(line.replace(/^\[ERROR\]\s*/, ''))
      onLine(line, level)
    }
  })
  return { exitCode, errors: errors.filter(Boolean), hint: exitCode === 0 ? null : hintFor(errors.join('\n')) }
}
