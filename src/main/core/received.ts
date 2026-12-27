import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflateRaw } from 'node:zlib'
import type { BuildRecord, DeploymentProfile, DiscoveredProject, ReceivedFit } from '@shared/types'
import { readZipEntries, type ZipEntry } from './artifact'
import { CancelledError, UserError } from './errors'

const MB = 1024 * 1024
const MAX_DOWNLOAD = 2048 * MB
const MAX_APP = 1024 * MB
const MAX_APPS = 30
const BY_HAND = 'You can also download it in your browser, where you are signed in, and choose the file here.'
const megabytes = (bytes: number): string => (bytes / MB).toFixed(0)

export interface DriveFile { id: string; url: string; link: string }

/** Accepts the links Google Drive hands out for one file. Only the file id is used, never the pasted address itself. */
export function parseDriveLink(text: string): DriveFile {
  const found = /https?:\/\/\S+/.exec(text)?.[0]
  if (!found || !URL.canParse(found)) throw new UserError('This is not a link. Copy the whole address that starts with https://.')
  const url = new URL(found)
  if (!['drive.google.com', 'docs.google.com', 'drive.usercontent.google.com'].includes(url.hostname)) {
    throw new UserError(`Only Google Drive links can be opened here, and this one goes to ${url.hostname}.`, 'Download the file in your browser, then choose it here.')
  }
  if (/\/folders\//.test(url.pathname)) throw new UserError('This link opens a folder, not a file.', 'Open it in your browser, right-click the ZIP and copy its own link.')
  const id = /\/file\/(?:u\/\d+\/)?d\/([\w-]+)/.exec(url.pathname)?.[1] ?? (/^\/(open|uc|download)$/.test(url.pathname) ? url.searchParams.get('id') : null)
  if (!id || !/^[\w-]{15,100}$/.test(id)) throw new UserError('This Google Drive link does not point to a file.', 'In Drive, right-click the ZIP and copy its link.')
  const download = new URL('https://drive.usercontent.google.com/download')
  // "confirm" answers the page that Drive shows for files too large for its virus scan.
  download.search = new URLSearchParams({ id, export: 'download', confirm: 't' }).toString()
  const key = url.searchParams.get('resourcekey')
  if (key) download.searchParams.set('resourcekey', key)
  return { id, url: download.href, link: `https://drive.google.com/file/d/${id}/view${key ? `?resourcekey=${encodeURIComponent(key)}` : ''}` }
}

/** Drive answers with a web page instead of the file when something is wrong. Null means the file itself is coming. */
export function driveProblem(status: number, contentType: string | null, page: string): UserError | null {
  if (status === 200 && !contentType?.startsWith('text/html')) return null
  if (status === 404) return new UserError('Google Drive has no file behind this link.', 'It may have been deleted, or the link is not complete. Ask the developer for a new one.')
  if (/quota exceeded|too many users/i.test(page)) return new UserError('Google Drive has paused downloads of this file, because it was fetched too often.', 'Ask the developer to upload it again.')
  if (status === 429 || status >= 500) return new UserError(`Google Drive could not answer (${status}).`, `Try again in a minute. ${BY_HAND}`)
  return new UserError('This file is private, so it cannot be downloaded with the link alone.', 'Best: download it in your browser, where you are signed in, and choose the file here. Or ask the developer to set it to "Anyone with the link" for a short time. Your settings and passwords are inside this file, so that setting must be removed again.')
}

/** The file name from a Content-Disposition header, without any folder. */
export function nameFromHeader(header: string | null): string | null {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header ?? '')?.[1]
  let name = /filename="((?:[^"\\]|\\.)*)"/i.exec(header ?? '')?.[1] ?? /filename=([^;]+)/i.exec(header ?? '')?.[1] ?? null
  if (encoded) try { name = decodeURIComponent(encoded) } catch { /* the plain name is used */ }
  return name ? safeName(name) : null
}

/** A name from outside must never choose a folder or hold a character Windows refuses. */
export const safeName = (name: string): string => name.split(/[\\/]/).at(-1)!.replace(/[<>:"|?*\x00-\x1f]/g, '_').trim().slice(-150) || 'file'

export async function downloadDrive(drive: DriveFile, folder: string, signal: AbortSignal, progress: (text: string) => void): Promise<string> {
  try {
    const response = await fetch(drive.url, { signal, headers: { 'accept-encoding': 'identity' } })
    const type = response.headers.get('content-type')
    const refused = response.status !== 200 || type?.startsWith('text/html')
    const problem = driveProblem(response.status, type, refused ? (await response.text()).slice(0, 200_000) : '')
    if (problem || !response.body) throw problem ?? new UserError('Google Drive sent an empty answer.', BY_HAND)
    const total = Number(response.headers.get('content-length')) || null
    const tooLarge = new UserError(`This file is larger than ${megabytes(MAX_DOWNLOAD)} MB, so it was not downloaded.`)
    if (total && total > MAX_DOWNLOAD) throw tooLarge
    const path = join(folder, nameFromHeader(response.headers.get('content-disposition')) ?? 'download.zip')
    let received = 0
    let shown = 0
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length
        if (received > MAX_DOWNLOAD) return done(tooLarge)
        if (Date.now() - shown > 400) { shown = Date.now(); progress(`${megabytes(received)}${total ? ` of ${megabytes(total)}` : ''} MB`) }
        done(null, chunk)
      }
    }), createWriteStream(path, { flags: 'wx' }), { signal })
    if (total !== null && received !== total) throw new UserError('The download stopped before the end.', 'Try again.')
    return path
  } catch (error) {
    if (signal.aborted) throw new CancelledError()
    if (error instanceof UserError || (error as NodeJS.ErrnoException).code === 'ENOSPC') throw error
    throw new UserError('Google Drive could not be reached, or the connection was lost.', `Check the internet connection and try again. ${BY_HAND}`)
  }
}

const isApp = (name: string): boolean => /\.(jar|war)$/i.test(name) && !/-(sources|javadoc|tests|test-sources)\.jar$/i.test(name)
/** Libraries that belong to an app, and the hidden copies macOS adds, are not apps. */
const isInside = (name: string): boolean => /(^|[\\/])(lib|BOOT-INF|WEB-INF|__MACOSX)[\\/]/i.test(name)

async function unpack(zip: string, entry: ZipEntry, target: string, signal: AbortSignal): Promise<void> {
  const damaged = new UserError(`"${basename(target)}" inside this ZIP is damaged.`, 'Get the file again. If it still fails, ask the developer to upload it again.')
  const file = await open(zip, 'r')
  const header = Buffer.alloc(30)
  try { await file.read(header, 0, 30, entry.offset) } finally { await file.close() }
  if (header.readUInt32LE(0) !== 0x04034b50) throw damaged
  const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
  let size = 0
  let checksum = 0
  const check = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length
      checksum = crc32(chunk, checksum)
      // A ZIP that unpacks to more than it promised is broken or hostile.
      done(size > entry.size ? damaged : null, chunk)
    }
  })
  const source = createReadStream(zip, { start, end: start + entry.compressedSize - 1 })
  const output = createWriteStream(target, { flags: 'wx' })
  try { await (entry.method === 8 ? pipeline(source, createInflateRaw(), check, output, { signal }) : pipeline(source, check, output, { signal })) }
  catch (error) {
    if (signal.aborted) throw new CancelledError()
    throw (error as NodeJS.ErrnoException).code?.startsWith('Z_') ? damaged : error
  }
  if (size !== entry.size || checksum !== entry.crc) throw damaged
}

/** `folder` is the folder inside the ZIP, only to show it. */
export interface ReceivedApp { path: string; name: string; folder: string }

/**
 * Finds the JAR or WAR files in what a developer sent. A JAR or WAR is used as it is, a ZIP is unpacked into `folder`.
 * The received file itself is never changed.
 */
export async function findApps(path: string, folder: string, signal: AbortSignal): Promise<ReceivedApp[]> {
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) throw new UserError('This file no longer exists.')
  const name = safeName(basename(path))
  const file = await open(path, 'r')
  let entries: ZipEntry[]
  try {
    const start = Buffer.alloc(8)
    await file.read(start, 0, 8, 0)
    const kind = start.toString('latin1')
    if (kind.startsWith('Rar!') || kind.startsWith('7z\xbc\xaf')) throw new UserError(`"${name}" is a ${kind.startsWith('R') ? 'RAR' : '7-Zip'} file, which this app cannot open.`, 'Unpack it yourself, then choose the JAR or WAR here.')
    if (!kind.startsWith('PK')) throw new UserError(`"${name}" is not a ZIP, JAR or WAR.`)
    entries = await readZipEntries(async (offset, length) => (await file.read(Buffer.alloc(length), 0, length, offset)).buffer, info.size)
  } finally { await file.close() }

  const has = (prefix: string): boolean => entries.some((entry) => entry.name.startsWith(prefix))
  // Some browsers save a JAR with the ending .zip, so the content decides.
  if (has('META-INF/MANIFEST.MF') && (isApp(name) || has('BOOT-INF/') || has('WEB-INF/'))) {
    return [{ path, name: isApp(name) ? name : `${name.replace(/\.zip$/i, '')}.${has('WEB-INF/') ? 'war' : 'jar'}`, folder: '' }]
  }
  const files = entries.filter((entry) => !/[\\/]$/.test(entry.name))
  const apps = files.filter((entry) => isApp(entry.name) && !isInside(entry.name))
  if (apps.length === 0) {
    const list = files.slice(0, 5).map((entry) => safeName(entry.name)).join(', ')
    throw new UserError(`There is no JAR or WAR in "${name}".`, files.length === 0 ? 'The ZIP is empty.' : `It holds ${list}${files.length > 5 ? ` and ${files.length - 5} more` : ''}. Ask the developer for the built file.`)
  }
  if (apps.length > MAX_APPS) throw new UserError(`There are ${apps.length} JAR and WAR files in "${name}", which is too many to be a build to deploy.`, 'Unpack it yourself, then choose the right file here.')
  const found: ReceivedApp[] = []
  for (const [index, entry] of apps.entries()) {
    const app = safeName(entry.name)
    if (entry.encrypted) throw new UserError(`"${name}" is protected with a password.`, 'Unpack it yourself, then choose the JAR or WAR here.')
    if (entry.size > MAX_APP || entry.compressedSize > MAX_APP) throw new UserError(`"${app}" is larger than ${megabytes(MAX_APP)} MB, so it was not unpacked.`)
    if ((entry.method !== 0 && entry.method !== 8) || entry.compressedSize === 0) throw new UserError(`"${app}" cannot be unpacked by this app.`, 'Unpack it yourself, then choose the JAR or WAR here.')
    // Two folders in one ZIP can hold files with the same name.
    const target = join(folder, String(index), app)
    await mkdir(join(folder, String(index)), { recursive: true })
    await unpack(path, entry, target, signal)
    found.push({ path: target, name: app, folder: entry.name.split(/[\\/]/).slice(0, -1).map(safeName).join('/') })
  }
  return found
}

type SourceProject = Pick<DiscoveredProject, 'path' | 'buildTool' | 'modules'>
const stem = (path: string): string => path.split(/[\\/]/).at(-1)!.replace(/\.(jar|war)$/i, '').toLowerCase()
const endingOf = (name: string): string => name.slice(-4).toLowerCase()

/**
 * Tells for every deployment profile whether a received file belongs there.
 * Acme and Globex services have the same service names, so the file name and the settings files inside tell those two apart.
 */
export function fitsOf(file: Pick<BuildRecord, 'artifactName' | 'artifactBakedProfile' | 'received'>, profiles: DeploymentProfile[], projects: SourceProject[]): ReceivedFit[] {
  const name = file.artifactName ?? ''
  const moduleOf = (profile: DeploymentProfile): { service: string | null; names: string[] } => {
    const project = projects.find((item) => item.path.toLowerCase() === profile.projectPath.toLowerCase())
    const module = project?.modules.find((item) => item.path === profile.modulePath)
    return { service: project?.buildTool === 'MAVEN' && module ? module.name : null, names: [profile.remoteFileName, ...(module?.expectedArtifact ? [module.expectedArtifact] : [])].map(stem) }
  }
  const allNames = [...profiles.flatMap((profile) => moduleOf(profile).names), ...projects.flatMap((project) => project.modules.flatMap((module) => (module.deployable && module.expectedArtifact ? [stem(module.expectedArtifact)] : [])))]
  // "acme-onboarding-service-14-12-26" carries the name "acme-onboarding-service". The longest name wins.
  const carried = allNames.filter((item) => stem(name) === item || stem(name).startsWith(`${item}-`) || stem(name).startsWith(`${item} `) || stem(name).startsWith(`${item}_`)).sort((a, b) => b.length - a.length)[0] ?? null
  const received = file.received?.artifactId ?? null
  // "acme-lead-service" and "globex-lead-service" differ only in the first word, which names the product.
  const words = stem(name).split(/[-_ ]/)
  const twin = (names: string[]): boolean => names.some((item) => { const [first, ...rest] = item.split(/[-_ ]/); return rest.length > 0 && words[0] !== first && rest.every((word, index) => words[index + 1] === word) })
  // Globex files bring application-globex.yml, and Globex files are called globex-something.
  const brands = (names: string[]): string[] => (file.received?.settings ?? []).filter((setting) => names.some((item) => item.startsWith(`${setting.toLowerCase()}-`)))
  return profiles.map((profile) => {
    const { service, names } = moduleOf(profile)
    const client = profile.expectedSpringProfile
    const problem = endingOf(name) !== endingOf(profile.remoteFileName) ? `It needs a ${endingOf(profile.remoteFileName)} file.`
      : received && service && received !== service ? `It deploys "${service}", but this file is "${received}".`
        : client && file.artifactBakedProfile !== client ? `It needs a file for client "${client}", but this file ${file.artifactBakedProfile ? `is for "${file.artifactBakedProfile}"` : 'does not name any client'}.`
          : !client && !(carried && names.includes(carried)) && (carried || twin(names)) ? `It runs ${profile.remoteFileName}, but this file is called ${name}.`
            : !client && brands(allNames).length > 0 && brands(names).length === 0 ? `This file was built for "${brands(allNames)[0]}".` : null
    const warning = problem ? null
      : !received || !service ? 'This file does not say which service it is.'
        : !client && !carried && brands(names).length === 0 ? `This file is called ${name}, but it would replace ${profile.remoteFileName}. The name does not prove that it belongs there.` : null
    return { profileId: profile.id, name: profile.name, serverName: profile.serverName, environment: profile.environment, problem, warning }
  })
}
