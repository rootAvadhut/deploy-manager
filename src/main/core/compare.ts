import type { LiveComparison } from '@shared/types'
import { parseAllDocuments } from 'yaml'
import { readApp, type AppFile, type ArtifactFacts, type ZipEntry } from './artifact'
import { UserError } from './errors'
import { sh } from './shell'
import { UnknownOutcomeError, type SshSession } from './ssh'

/** Reads the live file through SSH: its lists of files and two small files that name it, never all of it. */
export async function readLiveApp(ssh: SshSession, path: string): Promise<AppFile> {
  const size = Number(await ssh.must(`stat -c %s -- ${sh(path)}`, 'Could not read the live file'))
  return readApp(async (offset, length) => Buffer.from(
    await ssh.must(`tail -c +${offset + 1} -- ${sh(path)} | head -c ${length} | base64 | tr -d '\\n'`, 'Could not read the live file'), 'base64'), size, { withSettings: false, withLibraries: true })
}

const SETTINGS = /(?:^|\/)classes\/application[\w-]*\.(?:ya?ml|properties)$/

/** The parts a person recognises: classes and settings by their own name, libraries by file name. */
function partsOf(entries: ZipEntry[]): Map<string, { name: string; library: boolean; mark: string }> {
  const parts = new Map<string, { name: string; library: boolean; marks: string[] }>()
  for (const entry of entries) {
    if (entry.name.endsWith('/') || /^(?:.+!\/)?META-INF\//.test(entry.name) || entry.name.startsWith('org/springframework/boot/loader/')) continue
    const library = /^(?:BOOT|WEB)-INF\/lib\/[^!]+$/.test(entry.name)
    // "Order$1.class" and "Order$Builder.class" are parts of "Order". A new version number does not make all classes of a library new.
    const key = library ? entry.name : entry.name.replace(/(\$[^/]*)?\.class$/, '').replace(/-\d[\w.]*-SNAPSHOT\.jar!/, '!')
    const part = parts.get(key) ?? { name: key.split('/').at(-1)!, library, marks: [] }
    // A library is told apart by the version in its name, because packing it again changes its bytes.
    if (!library) part.marks.push(`${entry.name.split('/').at(-1)}:${entry.crc}`)
    parts.set(key, part)
  }
  return new Map([...parts].map(([key, { name, library, marks }]) => [key, { name, library, mark: marks.sort().join() }]))
}

/** `lost` holds the removed parts that are not libraries. Settings files come first, because they matter most. */
export function differences(live: ZipEntry[], next: ZipEntry[]): { added: string[]; changed: string[]; removed: string[]; lost: string[] } {
  const [before, after] = [partsOf(live), partsOf(next)]
  const names = (parts: [string, { name: string }][]): string[] => parts.sort(([a, x], [b, y]) => Number(SETTINGS.test(b)) - Number(SETTINGS.test(a)) || x.name.localeCompare(y.name)).map(([, part]) => part.name)
  const removed = [...before].filter(([key]) => !after.has(key))
  return {
    added: names([...after].filter(([key]) => !before.has(key))),
    changed: names([...after].filter(([key, part]) => before.has(key) && before.get(key)!.mark !== part.mark)),
    removed: names(removed), lost: names(removed.filter(([, part]) => !part.library))
  }
}

/** Every setting by its full name. The values are only compared, never shown or logged, because some are passwords. */
export function settingsIn(fileName: string, text: string): Map<string, string> {
  const found = new Map<string, string>()
  if (fileName.endsWith('.properties')) {
    for (const line of text.replace(/\\\r?\n[ \t]*/g, '').split(/\r?\n/)) {
      const [, key, value] = /^[ \t]*([^#!\s=:][^\s=:]*)[ \t]*[=:]?[ \t]*(.*?)[ \t]*$/.exec(line) ?? []
      if (key) found.set(key, value ?? '')
    }
    return found
  }
  const walk = (value: unknown, path: string): void => {
    if (value !== null && typeof value === 'object') for (const [key, child] of Object.entries(value)) walk(child, path ? `${path}.${key}` : key)
    else if (path) found.set(path, String(value))
  }
  for (const [index, document] of parseAllDocuments(text).entries()) if ('toJS' in document) walk(document.toJS(), index === 0 ? '' : `part ${index + 1}`)
  return found
}

/** The names of the settings that differ in the settings files both versions have. Only changed files are read. */
async function changedSettings(live: AppFile, next: AppFile): Promise<string[]> {
  const before = new Map(live.entries.map((entry) => [entry.name, entry.crc]))
  const changed: string[] = []
  for (const entry of next.entries) {
    if (!SETTINGS.test(entry.name) || !before.has(entry.name) || before.get(entry.name) === entry.crc) continue
    const [old, now] = await Promise.all([live.text(entry.name), next.text(entry.name)])
    if (old === null || now === null) { changed.push(entry.name.split('/').at(-1)!); continue }
    const [was, is] = [settingsIn(entry.name, old), settingsIn(entry.name, now)]
    for (const key of new Set([...was.keys(), ...is.keys()])) if (was.get(key) !== is.get(key)) changed.push(key)
  }
  return [...new Set(changed)]
}

const few = (names: string[], most: number): string => (names.length > most ? `${names.slice(0, most).join(', ')} and ${names.length - most} more` : names.join(', '))
export const shortDate = (iso: string): string => new Date(iso).toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })

/**
 * Compares a new file with the live one. `runsWith` are the Spring profiles the live service was started with.
 * Acme and Globex services have the same names inside, but a Globex service is started with "globex" and needs its settings file.
 */
export function judge(live: ArtifactFacts, next: ArtifactFacts, runsWith: string[]): { problem: string | null; doubts: string[] } {
  const lost = runsWith.find((name) => live.settings.includes(name) && !next.settings.includes(name))
  const foreign = next.settings.filter((name) => !live.settings.includes(name))
  const problem = live.artifactId && next.artifactId && live.artifactId !== next.artifactId ? `The live file is "${live.artifactId}", but this file is "${next.artifactId}".`
    : lost ? `The live service runs with the settings "${lost}", and this file has no settings with that name. It was built for another product.` : null
  const doubts: string[] = []
  // Two minutes, because the parts of one build are not written at the same moment.
  if (live.madeAt && next.madeAt && Date.parse(next.madeAt) < Date.parse(live.madeAt) - 120_000) doubts.push(`This file is older than the live one. It was built ${shortDate(next.madeAt)}, the live one ${shortDate(live.madeAt)}. Anything added in between would be lost.`)
  if (foreign.length > 0) doubts.push(`This file has settings for "${foreign.join('", "')}", and the live file has none with that name. Check that it is for this product.`)
  return { problem, doubts }
}

const NOTHING = { liveMadeAt: null, problem: null, doubts: [], notes: [], added: [], changed: [], removed: [] }

/** The whole comparison. A live file that cannot be read is a doubt, never silently ignored. */
export async function compareWithLive(live: Promise<AppFile>, next: AppFile, runsWith: string[]): Promise<Omit<LiveComparison, 'liveSha256'>> {
  try {
    const current = await live
    const { lost, ...lists } = differences(current.entries, next.entries)
    const { problem, doubts } = judge(current.facts, next.facts, runsWith)
    const settings = await changedSettings(current, next)
    if (lost.length > 0) doubts.push(`${lost.length === 1 ? 'One part' : `${lost.length} parts`} of the live version ${lost.length === 1 ? 'is' : 'are'} missing in this file: ${few(lost, 8)}. It may have been built without the work of a colleague.`)
    // Your projects keep SQL scripts in the file, and people run them by hand.
    const scripts = lists.added.filter((name) => name.toLowerCase().endsWith('.sql'))
    if (scripts.length > 0) doubts.push(`It brings ${scripts.length === 1 ? 'a new SQL script' : `${scripts.length} new SQL scripts`}: ${few(scripts, 8)}. This app never runs SQL, and the service may not start without it.`)
    if (settings.length > 0) doubts.push(`These settings are not the same as on the live site: ${few(settings, 12)}.`)
    return { ...NOTHING, liveMadeAt: current.facts.madeAt, problem, doubts, ...lists }
  } catch (error) {
    // A lost connection is not an answer about the file.
    if (error instanceof UnknownOutcomeError || !(error instanceof UserError)) throw error
    return { ...NOTHING, doubts: [`The live file could not be compared: ${error.message}`] }
  }
}
