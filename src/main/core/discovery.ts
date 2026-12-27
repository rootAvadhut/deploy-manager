import { existsSync, readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, join, posix, resolve } from 'node:path'
import { parse } from 'yaml'
import type { ComposeServiceHint, DiscoveredProject, ModuleInfo } from '@shared/types'
import { messageOf, UserError } from './errors'
import { readGitInfo } from './git'
import { expectedArtifact, isDeployable, readPomTree, type Pom } from './pom'

const SKIP = new Set(['node_modules', 'target', 'build', 'out', 'dist', 'bin', 'src', 'system volume information', '$recycle.bin', 'windows', 'program files', 'program files (x86)'])
const GRADLE_FILES = ['build.gradle', 'build.gradle.kts']

const buildToolOf = (names: string[]): 'MAVEN' | 'GRADLE' | null =>
  names.includes('pom.xml') ? 'MAVEN' : GRADLE_FILES.some((file) => names.includes(file)) ? 'GRADLE' : null

/** Walks folders below `root` and returns the top folder of every Maven or Gradle project. */
export async function findProjectRoots(root: string, maxDepth: number): Promise<string[]> {
  const found: string[] = []
  const visit = async (dir: string, depth: number): Promise<void> => {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) }
    catch (error) {
      if (dir === root) throw new UserError(`Cannot read ${root}: ${messageOf(error)}`)
      return // Protected system folders are expected when scanning a whole drive.
    }
    if (buildToolOf(entries.filter((e) => e.isFile()).map((e) => e.name))) { found.push(dir); return }
    if (depth >= maxDepth) return
    // Dot-folders are skipped too: .claude and .idea hold worktrees and copies, not your clones.
    await Promise.all(entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIP.has(entry.name.toLowerCase()))
      .map((entry) => visit(join(dir, entry.name), depth + 1)))
  }
  await visit(resolve(root), 0)
  return found.sort((a, b) => a.localeCompare(b))
}

/** Resolves "${SERVER_PORT:9098}" to 9098. */
export function placeholderDefault(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  const match = /^\$\{[^:}]+:([^}]*)\}$/.exec(text)
  return match ? match[1]! : text.includes('${') ? null : text
}

function readWebSettings(pom: Pom): { port: number | null; healthPath: string | null } {
  const resources = join(pom.dir, 'src', 'main', 'resources')
  let port: string | null = null
  let context: string | null = null
  const properties = join(resources, 'application.properties')
  const yaml = ['application.yml', 'application.yaml'].map((name) => join(resources, name)).find(existsSync)
  if (existsSync(properties)) {
    const text = readFileSync(properties, 'utf8')
    port = placeholderDefault(/^[ \t]*server\.port[ \t]*[=:][ \t]*(\S+)/m.exec(text)?.[1])
    context = placeholderDefault(/^[ \t]*server\.servlet\.context-path[ \t]*[=:][ \t]*(\S+)/m.exec(text)?.[1])
  }
  if (yaml) {
    try {
      const first = readFileSync(yaml, 'utf8').split(/^---\s*$/m).find((part) => /^\s*server:/m.test(part))
      const server = first ? (parse(first) as { server?: { port?: unknown; servlet?: { 'context-path'?: unknown } } }).server : undefined
      port ??= placeholderDefault(server?.port)
      context ??= placeholderDefault(server?.servlet?.['context-path'])
    } catch { /* Only a suggestion for the form; an unusual YAML file simply gives no suggestion. */ }
  }
  const number = port && /^\d+$/.test(port) ? Number(port) : null
  return { port: number, healthPath: pom.hasActuator ? `${(context ?? '').replace(/\/$/, '')}/actuator/health` : null }
}

export function composeHints(root: string, names: string[], modulePaths: string[]): ComposeServiceHint[] {
  const hints: ComposeServiceHint[] = []
  for (const file of names.filter((name) => /^(docker-)?compose.*\.ya?ml$/i.test(name))) {
    let services: Record<string, { build?: string | { context?: string } } | null> | undefined
    try { services = (parse(readFileSync(join(root, file), 'utf8'), { merge: true }) as { services?: typeof services } | null)?.services }
    catch { continue }
    for (const [service, definition] of Object.entries(services ?? {})) {
      const build = definition?.build
      const context = typeof build === 'string' ? build : build?.context
      const path = context === undefined ? null : posix.normalize(context).replace(/^\.\/?|\/$/g, '')
      hints.push({ file, service, modulePath: path !== null && modulePaths.includes(path) ? path : null })
    }
  }
  return hints
}

function gradleModules(root: string): ModuleInfo[] {
  const file = GRADLE_FILES.map((name) => join(root, name)).find(existsSync)!
  const text = readFileSync(file, 'utf8')
  const java = /(?:sourceCompatibility\s*=\s*['"]?(?:JavaVersion\.VERSION_)?|JavaLanguageVersion\.of\()(\d+)/.exec(text)?.[1] ?? null
  return [{ path: '', name: basename(root), packaging: 'jar', deployable: text.includes('org.springframework.boot'), javaVersion: java, expectedArtifact: null, port: null, healthPath: null }]
}

export async function inspectProject(path: string, mavenProfiles: string[] = []): Promise<Omit<DiscoveredProject, 'registered'>> {
  const root = resolve(path)
  const names = await readdir(root)
  const buildTool = buildToolOf(names)
  if (!buildTool) throw new UserError(`${root} has no pom.xml or build.gradle.`)
  let modules: ModuleInfo[]
  let profiles: string[] = []
  if (buildTool === 'MAVEN') {
    const tree = readPomTree(root, mavenProfiles)
    profiles = [...new Set(tree.flatMap((module) => module.pom.profiles))]
    modules = tree.filter(({ pom }) => pom.packaging !== 'pom').map(({ path: modulePath, pom }) => ({
      path: modulePath, name: pom.artifactId, packaging: pom.packaging, deployable: isDeployable(pom),
      javaVersion: pom.javaVersion, expectedArtifact: expectedArtifact(pom), ...readWebSettings(pom)
    }))
  } else modules = gradleModules(root)
  return {
    name: basename(root), path: root, buildTool, modules, profiles,
    composeServices: composeHints(root, names, modules.map((module) => module.path)),
    hasWrapper: names.includes(buildTool === 'MAVEN' ? 'mvnw.cmd' : 'gradlew.bat'),
    git: await readGitInfo(root)
  }
}
