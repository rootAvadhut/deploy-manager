import { existsSync, readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Settings, ToolInfo } from '@shared/types'
import { capture } from './process'

/** JDKs record their own version in a "release" file, so none has to be started. */
function jdkVersion(home: string): string | null {
  try { return /JAVA_VERSION="([^"]+)"/.exec(readFileSync(join(home, 'release'), 'utf8'))?.[1] ?? null }
  catch { return null }
}

async function findJdks(): Promise<ToolInfo['jdks']> {
  const base = process.env['ProgramFiles'] ?? 'C:\\Program Files'
  const parents = [...['Java', 'Eclipse Adoptium', 'Amazon Corretto', 'Microsoft', 'Zulu', 'BellSoft'].map((name) => join(base, name)), join(homedir(), '.jdks')]
  const homes = (await Promise.all(parents.map(async (parent) => (await readdir(parent).catch(() => [] as string[])).map((name) => join(parent, name))))).flat()
  if (process.env['JAVA_HOME']) homes.unshift(process.env['JAVA_HOME'])
  return [...new Set(homes)]
    .filter((home) => existsSync(join(home, 'bin', 'javac.exe')) || existsSync(join(home, 'bin', 'javac')))
    .map((path) => ({ path, version: jdkVersion(path) ?? 'unknown' }))
}

async function onPath(command: string): Promise<string | null> {
  const result = await capture(process.platform === 'win32' ? 'where.exe' : 'which', [command]).catch(() => null)
  return result?.code === 0 ? (result.stdout.split(/\r?\n/)[0]?.trim() || null) : null
}

export async function findMavenHome(settings: Settings): Promise<string | null> {
  const options = [settings.mavenHome, process.env['MAVEN_HOME'], process.env['M2_HOME']]
  const command = await onPath('mvn.cmd')
  if (command) options.push(dirname(dirname(command)))
  return options.find((home): home is string => !!home && existsSync(join(home, 'bin', 'mvn.cmd'))) ?? null
}

const mavenVersion = async (home: string): Promise<string | null> =>
  (await readdir(join(home, 'lib')).catch(() => [] as string[])).map((name) => /^maven-core-(.+)\.jar$/.exec(name)?.[1]).find(Boolean) ?? null

export async function detectTools(settings: Settings): Promise<ToolInfo> {
  const [jdks, mavenHome, gradle, git] = await Promise.all([findJdks(), findMavenHome(settings), onPath('gradle.bat'), capture('git', ['--version']).catch(() => null)])
  const javaHome = settings.javaHome ?? jdks[0]?.path ?? null
  return {
    jdks, javaHome, mavenHome,
    javaVersion: javaHome ? jdkVersion(javaHome) : null,
    mavenVersion: mavenHome ? await mavenVersion(mavenHome) : null,
    gradleVersion: gradle ? /gradle-([\d.]+)/.exec(gradle)?.[1] ?? 'installed' : null,
    gitVersion: git?.stdout.replace('git version', '').trim() ?? null
  }
}
