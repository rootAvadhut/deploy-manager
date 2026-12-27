import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { XMLParser } from 'fast-xml-parser'

type Node = Record<string, unknown>
const LISTS = new Set(['module', 'profile', 'plugin', 'dependency', 'execution'])
const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true, isArray: (name) => LISTS.has(name) })

const node = (value: unknown): Node => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Node) : {})
const list = (parent: unknown, child: string): Node[] => {
  const value = node(parent)[child]
  return Array.isArray(value) ? value.map(node) : []
}
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

export interface Pom {
  dir: string
  artifactId: string
  version: string | null
  packaging: string
  modules: string[]
  profiles: string[]
  properties: Record<string, string>
  finalName: string
  javaVersion: string | null
  hasBootPlugin: boolean
  bootSkipped: boolean
  bootOutputDirectory: string | null
  bootClassifier: string | null
  hasActuator: boolean
  parent: Pom | null
}

const bootPlugin = (build: unknown): Node | undefined =>
  list(node(build)['plugins'], 'plugin').find((plugin) => plugin['artifactId'] === 'spring-boot-maven-plugin')

/** Reads one pom.xml. `parent` supplies inherited values; `activeProfiles` are the Maven -P profiles. */
export function readPom(dir: string, parent: Pom | null = null, activeProfiles: string[] = []): Pom {
  const project = node(node(parser.parse(readFileSync(join(dir, 'pom.xml'), 'utf8')))['project'])
  const build = node(project['build'])
  const profiles = list(project['profiles'], 'profile')
  const properties: Record<string, string> = { ...parent?.properties }
  const addProperties = (source: unknown): void => {
    for (const [key, value] of Object.entries(node(source))) if (typeof value === 'string') properties[key] = value
  }
  addProperties(project['properties'])
  for (const profile of profiles) if (activeProfiles.includes(String(profile['id']))) addProperties(profile['properties'])

  const artifactId = text(project['artifactId']) ?? 'unknown'
  const version = text(project['version']) ?? text(node(project['parent'])['version']) ?? parent?.version ?? null
  properties['project.artifactId'] = artifactId
  properties['project.version'] = version ?? ''
  properties['project.basedir'] = properties['basedir'] = dir
  properties['project.build.directory'] = join(dir, 'target')

  const own = bootPlugin(build)
  const config = node(own?.['configuration'])
  const inheritedSkip = parent?.bootSkipped ?? false
  const skip = text(config['skip'])
  const outputDirectory = text(config['outputDirectory'])
  const repackage = list(own?.['executions'], 'execution').map((execution) => node(execution['configuration']))
  const classifier = text(config['classifier']) ?? repackage.map((item) => text(item['classifier'])).find(Boolean) ?? null

  return {
    dir, artifactId, version, properties, parent,
    packaging: text(project['packaging']) ?? 'jar',
    modules: ((node(project['modules'])['module'] as unknown[]) ?? []).filter((m): m is string => typeof m === 'string'),
    profiles: profiles.map((profile) => String(profile['id'] ?? '')).filter(Boolean),
    finalName: interpolate(text(build['finalName']) ?? '${project.artifactId}-${project.version}', properties),
    javaVersion: interpolate(properties['java.version'] ?? properties['maven.compiler.release'] ?? properties['maven.compiler.source'] ?? '', properties) || null,
    hasBootPlugin: own !== undefined || (parent?.hasBootPlugin ?? false),
    bootSkipped: skip ? interpolate(skip, properties) === 'true' : inheritedSkip,
    bootOutputDirectory: outputDirectory ? resolve(dir, interpolate(outputDirectory, properties)) : null,
    bootClassifier: classifier ? interpolate(classifier, properties) : null,
    hasActuator: list(project['dependencies'], 'dependency').some((d) => d['artifactId'] === 'spring-boot-starter-actuator')
  }
}

export function interpolate(value: string, properties: Record<string, string>): string {
  let out = value
  for (let depth = 0; depth < 10 && out.includes('${'); depth++) {
    const next = out.replace(/\$\{([^}]+)\}/g, (match, key: string) => properties[key] ?? match)
    if (next === out) break
    out = next
  }
  return out
}

export interface PomModule { path: string; pom: Pom }

/** Reads a root pom.xml and all modules below it, including nested aggregators. */
export function readPomTree(root: string, activeProfiles: string[] = []): PomModule[] {
  const found: PomModule[] = []
  const visit = (dir: string, path: string, parent: Pom | null): void => {
    const pom = readPom(dir, parent, activeProfiles)
    found.push({ path, pom })
    for (const module of pom.modules) {
      const child = resolve(dir, module)
      if (existsSync(join(child, 'pom.xml'))) visit(child, path ? `${path}/${module}` : module, pom)
    }
  }
  visit(root, '', null)
  return found
}

export const isDeployable = (pom: Pom): boolean =>
  (pom.packaging === 'jar' || pom.packaging === 'war') && pom.hasBootPlugin && !pom.bootSkipped

export function expectedArtifact(pom: Pom): string | null {
  if (!isDeployable(pom) || pom.finalName.includes('${')) return null
  const suffix = pom.bootClassifier ? `-${pom.bootClassifier}` : ''
  return join(pom.bootOutputDirectory ?? join(pom.dir, 'target'), `${pom.finalName}${suffix}.${pom.packaging}`)
}
