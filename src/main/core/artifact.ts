import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { basename, join, normalize } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { parseAllDocuments } from 'yaml'
import type { ArtifactCandidate } from '@shared/types'
import { CancelledError, UserError } from './errors'

export interface ZipEntry { name: string; method: number; compressedSize: number; size: number; crc: number; offset: number; encrypted: boolean; modified: Date }

/** ZIP files store the local time in two 16-bit numbers. */
const zipTime = (date: number, time: number): Date => new Date(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2)

/** Reads one part of a file. The same code reads files on this PC and on a server. */
export type ReadPart = (offset: number, length: number) => Promise<Buffer>

/** Reads only the ZIP directory, so inspecting a 90 MB JAR takes milliseconds. */
export async function readZipEntries(read: ReadPart, size: number): Promise<ZipEntry[]> {
  const tail = await read(Math.max(0, size - 65_557), Math.min(size, 65_557))
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) throw new UserError('This file is not complete, or it is not a ZIP, JAR or WAR.', 'Get the file again. The download may have stopped early.')
  if (tail.readUInt32LE(end + 16) === 0xffffffff) throw new UserError('This file uses a ZIP format for very large files, which this app cannot open.', 'Unpack it yourself, then choose the JAR or WAR.')
  const directory = await read(tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12))
  const entries: ZipEntry[] = []
  for (let at = 0; at + 46 <= directory.length && directory.readUInt32LE(at) === 0x02014b50;) {
    const nameLength = directory.readUInt16LE(at + 28)
    entries.push({
      name: directory.toString('utf8', at + 46, at + 46 + nameLength),
      method: directory.readUInt16LE(at + 10),
      compressedSize: directory.readUInt32LE(at + 20),
      size: directory.readUInt32LE(at + 24),
      crc: directory.readUInt32LE(at + 16),
      encrypted: (directory.readUInt16LE(at + 8) & 1) === 1,
      modified: zipTime(directory.readUInt16LE(at + 14), directory.readUInt16LE(at + 12)),
      offset: directory.readUInt32LE(at + 42)
    })
    at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32)
  }
  return entries
}

/** The bytes of an entry as they are stored. Read in one go, because every read of a live file is a trip to the server. */
async function storedBytes(read: ReadPart, entry: ZipEntry): Promise<Buffer> {
  const part = await read(entry.offset, 30 + 1024 + entry.compressedSize)
  if (part.length < 30 || part.readUInt32LE(0) !== 0x04034b50) throw new UserError('This file is damaged.')
  // The header in front of the bytes has its own length.
  const start = 30 + part.readUInt16LE(26) + part.readUInt16LE(28)
  return start + entry.compressedSize <= part.length ? part.subarray(start, start + entry.compressedSize) : read(entry.offset + start, entry.compressedSize)
}

async function readEntry(read: ReadPart, entry: ZipEntry | undefined): Promise<string | null> {
  if (!entry || entry.compressedSize > 1024 * 1024) return null
  const data = await storedBytes(read, entry)
  return (entry.method === 8 ? inflateRawSync(data) : data).toString('utf8')
}

/** The files inside your own libraries. "acme-common-1.0.0-SNAPSHOT.jar" keeps its name when its classes change. */
async function insideSnapshots(read: ReadPart, entries: ZipEntry[]): Promise<ZipEntry[]> {
  const inside: ZipEntry[] = []
  for (const library of entries.filter((entry) => /^(BOOT|WEB)-INF\/lib\/.+-SNAPSHOT\.jar$/.test(entry.name) && entry.compressedSize < 20 * 1024 * 1024)) {
    const stored = await storedBytes(read, library)
    const whole = library.method === 8 ? inflateRawSync(stored) : stored
    for (const entry of await readZipEntries(async (offset, length) => whole.subarray(offset, offset + length), library.size)) inside.push({ ...entry, name: `${library.name}!/${entry.name}` })
  }
  return inside
}

/** Reads every byte once and compares it with the checksums inside, so a broken copy is never deployed. */
export async function verifyApp(path: string, signal: AbortSignal): Promise<void> {
  const file = await open(path, 'r')
  const read: ReadPart = async (offset, length) => {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, offset)
    return buffer.subarray(0, bytesRead)
  }
  try {
    const { size } = await file.stat()
    for (const entry of await readZipEntries(read, size)) {
      if (signal.aborted) throw new CancelledError()
      let intact = false
      try {
        if (entry.offset + entry.compressedSize <= size && entry.size <= 1024 ** 3) {
          const data = await storedBytes(read, entry)
          const content = entry.method === 8 ? inflateRawSync(data, { maxOutputLength: Math.max(1, entry.size) }) : data
          intact = content.length === entry.size && crc32(content) === entry.crc
        }
      } catch { /* It cannot be unpacked, so it is not intact. */ }
      if (!intact) throw new UserError(`"${basename(path)}" is damaged: ${entry.name.split('/').at(-1) || entry.name} inside it cannot be read.`, 'Get the file again. If it still fails, ask the developer to send it again.')
    }
  } finally { await file.close() }
}

export function profileFromProperties(text: string): string | null {
  // Java keeps the last one when a key is written twice.
  return [...text.matchAll(/^[ \t]*spring\.profiles\.active[ \t]*[=:][ \t]*(\S.*?)[ \t]*$/gm)].at(-1)?.[1] ?? null
}

export function profileFromYaml(text: string): string | null {
  let found: string | null = null
  for (const document of parseAllDocuments(text)) {
    if ('errors' in document && document.errors.length > 0) continue
    const root = document.toJS() as Record<string, unknown> | null
    if (!root || typeof root !== 'object') continue
    const spring = root['spring'] as { profiles?: { active?: unknown } } | undefined
    const active = spring?.profiles?.active ?? root['spring.profiles.active']
    if (active !== undefined && active !== null) found = Array.isArray(active) ? active.join(',') : String(active)
  }
  return found
}

export interface ArtifactFacts {
  runnable: boolean; startClass: string | null; bootVersion: string | null; bakedProfile: string | null; version: string | null
  /** The service name from the POM it was built with. */
  artifactId: string | null
  /** The time of its newest own file. */
  madeAt: string | null
  /** The Spring profiles it brings settings for: "globex" for application-globex.yml. */
  settings: string[]
}
export interface AppFile {
  entries: ZipEntry[]
  facts: ArtifactFacts
  /** The text of one small file inside. */
  text(name: string): Promise<string | null>
}

/** Proves whether a JAR or WAR can run on its own, and which Spring profile is baked into it. */
export const inspectArtifact = async (path: string): Promise<ArtifactFacts> => (await openApp(path)).facts

export async function openApp(path: string, options?: { withLibraries: boolean }): Promise<AppFile> {
  return readApp(async (offset, length) => {
    const file = await open(path, 'r')
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, offset)
      return buffer.subarray(0, bytesRead)
    } finally { await file.close() }
  }, (await stat(path)).size, options)
}

export async function readApp(read: ReadPart, size: number, { withSettings = true, withLibraries = false } = {}): Promise<AppFile> {
  const entries = await readZipEntries(read, size)
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  const manifest = ((await readEntry(read, byName.get('META-INF/MANIFEST.MF'))) ?? '').replace(/\r?\n /g, '')
  const header = (name: string): string | null => new RegExp(`^${name}:\\s*(.+?)\\s*$`, 'm').exec(manifest)?.[1] ?? null
  const classes = byName.has('WEB-INF/') || entries.some((e) => e.name.startsWith('WEB-INF/classes/')) ? 'WEB-INF/classes/' : 'BOOT-INF/classes/'
  const properties = withSettings && await readEntry(read, byName.get(`${classes}application.properties`))
  const yaml = withSettings && await readEntry(read, byName.get(`${classes}application.yml`) ?? byName.get(`${classes}application.yaml`))
  const poms = entries.filter((entry) => /^META-INF\/maven\/[^/]+\/[^/]+\/pom\.properties$/.test(entry.name))
  // More than one means other projects were merged into this file, so none of them names it.
  const pom = poms.length === 1 ? await readEntry(read, poms[0]) : null
  const newest = Math.max(...entries.filter((entry) => !/^(BOOT|WEB)-INF\/lib/.test(entry.name)).map((entry) => entry.modified.getTime()))
  const facts: ArtifactFacts = {
    runnable: header('Start-Class') !== null && header('Main-Class') !== null && entries.some((e) => /^(BOOT|WEB)-INF\/lib\/.+\.jar$/.test(e.name)),
    startClass: header('Start-Class'),
    bootVersion: header('Spring-Boot-Version'),
    bakedProfile: (properties ? profileFromProperties(properties) : null) ?? (yaml ? profileFromYaml(yaml) : null),
    version: header('Implementation-Version'),
    artifactId: pom ? /^artifactId=(\S+)\s*$/m.exec(pom)?.[1] ?? null : null,
    // Some builds write a fixed date from long ago.
    madeAt: newest > Date.UTC(2015, 0) ? new Date(newest).toISOString() : null,
    settings: entries.flatMap((entry) => (entry.name.startsWith(classes) ? /^application-([\w-]+)\.(?:ya?ml|properties)$/.exec(entry.name.slice(classes.length))?.[1] ?? [] : []))
  }
  return { entries: withLibraries ? [...entries, ...(await insideSnapshots(read, entries))] : entries, facts, text: (name) => readEntry(read, byName.get(name)) }
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')))
  })
}

const samePath = (a: string, b: string): boolean => normalize(a).toLowerCase() === normalize(b).toLowerCase()

/**
 * Lists JARs and WARs this build produced. Files older than the build are ignored,
 * so a leftover from an earlier build can never be picked up.
 */
export async function findArtifacts(directories: string[], builtAfter: number, expected: string | null): Promise<ArtifactCandidate[]> {
  const candidates: ArtifactCandidate[] = []
  for (const directory of new Set(directories.map((d) => normalize(d)))) {
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return [] as string[]; throw error })
    for (const name of names) {
      if (!/\.(jar|war)$/i.test(name) || /-(sources|javadoc|tests|test-sources)\.jar$/i.test(name)) continue
      const path = join(directory, name)
      const info = await stat(path)
      // File times can be rounded down to two seconds on some drives.
      if (!info.isFile() || info.mtimeMs < builtAfter - 2_000) continue
      const facts = await inspectArtifact(path)
      candidates.push({
        path, fileName: basename(path), size: info.size, modifiedAt: info.mtime.toISOString(),
        runnable: facts.runnable, startClass: facts.startClass, bootVersion: facts.bootVersion, bakedProfile: facts.bakedProfile,
        expected: expected !== null && samePath(path, expected)
      })
    }
  }
  return candidates
}

/** Picks the artifact only when there is one safe answer. Returns null when a person must choose. */
export function selectArtifact(candidates: ArtifactCandidate[]): ArtifactCandidate | null {
  const runnable = candidates.filter((candidate) => candidate.runnable)
  if (runnable.length === 0) {
    throw new UserError(
      candidates.length === 0 ? 'The build finished but produced no JAR or WAR.' : 'The build produced only non-runnable JARs.',
      'Check that this module uses the Spring Boot Maven plugin and that the build ran the package phase.'
    )
  }
  if (runnable.length === 1) return runnable[0]!
  const expected = runnable.filter((candidate) => candidate.expected)
  return expected.length === 1 ? expected[0]! : null
}
