import { posix } from 'node:path'
import { profileFromProperties } from './artifact'
import { buildNameOf } from '@shared/names'
import type { DeploymentProfile, RemoteWebApp } from '@shared/types'
import { UserError } from './errors'
import { sh, shJoin } from './shell'
import { CommandFailedError, type SshSession } from './ssh'

export interface TomcatApp { home: string; live: string; log: string; context: string }

/** Tomcat takes the address of an app from its file name: shop.war answers at /shop. */
export function tomcatOf(profile: Pick<DeploymentProfile, 'remoteDirectory' | 'remoteFileName'>): TomcatApp {
  const home = posix.dirname(profile.remoteDirectory)
  const name = profile.remoteFileName.replace(/\.war$/i, '')
  return { home, live: posix.join(profile.remoteDirectory, profile.remoteFileName), log: posix.join(home, 'logs', 'catalina.out'), context: name === 'ROOT' ? '' : `/${name}` }
}

/** What catalina.out has said since the file was replaced. */
export interface TomcatWatch { position: number; rest: string; started: boolean; finishedAt: number | null; failure: string | null; others: string[] }

export async function watchTomcat(ssh: SshSession, app: TomcatApp): Promise<TomcatWatch> {
  const position = Number(await ssh.must(shJoin('stat', '-c', '%s', app.log), 'Could not read catalina.out'))
  return { position, rest: '', started: false, finishedAt: null, failure: null, others: [] }
}

/** Tomcat hosts several clients, so only lines that name exactly this app count. */
export function readTomcatLine(watch: TomcatWatch, line: string, app: TomcatApp, now: number): void {
  if (line.includes(`Deploying web application archive [${app.live}]`)) Object.assign(watch, { started: true, finishedAt: null, failure: null })
  // Until our file starts to load, every line is about the version before it.
  else if (watch.started && line.includes(`Error deploying web application archive [${app.live}]`)) watch.failure = 'Tomcat could not deploy the WAR.'
  else if (watch.started && line.includes(`Context [${app.context}] startup failed`)) watch.failure = 'The app failed to start inside Tomcat.'
  // Tomcat writes "has finished" after a failure too, and for an empty WAR, so this alone proves nothing.
  else if (watch.started && line.includes(`Deployment of web application archive [${app.live}] has finished`)) watch.finishedAt = now
  const other = /HostConfig\.undeploy Undeploying context \[([^\]]*)\]/.exec(line)?.[1]
  if (other !== undefined && other !== app.context) watch.others.push(other || '/')
}

const CHUNK = 1_000_000
/** Reads the new part of catalina.out and returns its complete lines. */
export async function followTomcat(ssh: SshSession, app: TomcatApp, watch: TomcatWatch, now: number): Promise<string[]> {
  const log = sh(app.log)
  // A smaller file means the log was rotated, so reading starts again from its beginning.
  const result = await ssh.exec(`S=$(stat -c %s ${log}) || exit 1; P=${watch.position}; [ "$S" -ge "$P" ] || P=0; E=$((P+${CHUNK})); [ "$E" -le "$S" ] || E=$S; echo "$E"; tail -c +$((P+1)) ${log} | head -c $((E-P))`)
  const end = result.stdout.indexOf('\n')
  const position = Number(result.stdout.slice(0, end))
  if (result.code !== 0 || end < 0 || !Number.isFinite(position)) throw new CommandFailedError('Could not read catalina.out.')
  watch.position = position
  const lines = (watch.rest + result.stdout.slice(end + 1)).split(/\r?\n/)
  watch.rest = lines.pop() ?? ''
  for (const line of lines) readTomcatLine(watch, line, app, now)
  return lines
}

/** 401 and 403 are fine: the app is up and asks for a login. 404 means Tomcat has no working app there. */
export const appAnswers = (code: number): boolean => code >= 200 && code < 500 && code !== 404

export function describeAnswer(code: number): string {
  if (code === 401 || code === 403) return `The app is up. It answers with HTTP ${code}, which means it asks for a login.`
  if (appAnswers(code)) return `The app is up. It answers with HTTP ${code}.`
  return code ? `The app does NOT work at this address. It answers with HTTP ${code}.` : 'Nothing answers at this address.'
}

/** The client a WAR was built for. The server sends back only this one line, never the other settings. */
export async function liveProfile(ssh: SshSession, war: string): Promise<string | null> {
  const result = await ssh.exec(`unzip -p ${sh(war)} WEB-INF/classes/application.properties 2>/dev/null | grep -aE '^[[:space:]]*spring[.]profiles[.]active[[:space:]]*[=:]'`)
  return profileFromProperties(result.stdout)
}

/** Tomcat gives this file the time of the WAR it unpacked, so equal times mean that this WAR is the one in use. */
export async function loadedWar(ssh: SshSession, app: TomcatApp): Promise<'SAME' | 'OTHER' | 'UNKNOWN'> {
  const tracker = `${app.live.replace(/\.war$/i, '')}/META-INF/war-tracker`
  const times = (await ssh.exec(`stat -c %Y -- ${sh(app.live)} ${sh(tracker)}`)).stdout.trim().split('\n')
  return times.length !== 2 ? 'UNKNOWN' : times[0] === times[1] ? 'SAME' : 'OTHER'
}

export async function httpCode(ssh: SshSession, url: string): Promise<number> {
  return Number((await ssh.exec(`curl -ks -o /dev/null -m 10 -w '%{http_code}' ${sh(url)}`)).stdout.trim() || 0)
}

/** What the other apps in the same Tomcat answer. One bad reload can take its neighbours down. */
export async function siblingCodes(ssh: SshSession, app: TomcatApp, healthUrl: string): Promise<Map<string, number>> {
  const result = await ssh.exec(`cd ${sh(posix.dirname(app.live))} && for f in *.war; do [ -f "$f" ] && [ "$f" != ${sh(posix.basename(app.live))} ] || continue; n=\${f%.war}; [ "$n" = ROOT ] && p= || p="/$(printf %s "$n" | tr '#' /)"; echo "$(curl -ks -o /dev/null -m 10 -w '%{http_code}' ${sh(new URL(healthUrl).origin)}"$p/") \${p:-/}"; done`, { timeoutMs: 180_000 })
  return new Map([...result.stdout.matchAll(/^(\d{3}) (\/.*)$/gm)].map((match) => [match[2]!, Number(match[1])]))
}

/** Apps that answered before and do not answer now. */
export const stoppedSiblings = (before: Map<string, number>, now: Map<string, number>): string[] =>
  [...before].filter(([context, code]) => appAnswers(code) && !appAnswers(now.get(context) ?? 0)).map(([context]) => context)

/** The real folders of all running Tomcats, also when one was started through a link. */
const RUNNING_TOMCATS = `ps -eo args | grep -oE -- '-Dcatalina\\.base=[^ ]+' | cut -d= -f2- | while read -r b; do readlink -f "$b"; done | sort -u`

/** Proves that this really is a running Tomcat that reloads changed files. Read-only. */
export async function checkTomcat(ssh: SshSession, app: TomcatApp, uploadDirectory: string, serverName: string): Promise<string[]> {
  const config = sh(posix.join(app.home, 'conf', 'server.xml'))
  const facts = await ssh.must(`[ -f ${config} ] && echo config; [ -f ${sh(app.log)} ] && echo log; [ -d ${sh(uploadDirectory)} ] && echo upload; echo "real $(readlink -f ${sh(posix.dirname(app.live))})"; command -v curl >/dev/null && echo curl; grep -q 'autoDeploy="false"' ${config} 2>/dev/null && echo manual
    ${RUNNING_TOMCATS} | grep -qxF -- "$(readlink -f ${sh(app.home)})" && echo running; true`, 'Could not read the Tomcat folder')
  const has = (fact: string): boolean => new RegExp(`^${fact}$`, 'm').test(facts)
  if (!has('config')) throw new UserError(`${app.home} is not a Tomcat folder on ${serverName}.`, 'The remote folder must be the webapps folder of Tomcat.')
  const real = /^real (.+)$/m.exec(facts)?.[1]
  // Tomcat writes the real path in its log, so a link would make the app miss every line.
  if (real !== posix.dirname(app.live)) throw new UserError(`${posix.dirname(app.live)} is a link to ${real ?? 'another folder'}.`, `Set the remote folder to ${real ?? 'the real folder'}.`)
  if (!has('running')) throw new UserError(`The Tomcat in ${app.home} is not running, so it would not load the new file.`, 'Start Tomcat first.')
  if (!has('log')) throw new UserError(`${app.log} does not exist, so the result of a deployment could not be checked.`)
  if (!has('upload')) throw new UserError(`The upload folder ${uploadDirectory} does not exist on ${serverName}.`)
  if (!has('curl')) throw new UserError(`${serverName} has no curl, so the app could not check whether the service answers.`)
  return has('manual') ? ['server.xml contains autoDeploy="false", so Tomcat may not load the new file by itself.'] : []
}

/** Reads the app folder and the plain HTTP port. The file also holds keystore passwords, so its text is never logged. */
export function readServerXml(text: string): { appBase: string; port: number | null } {
  const xml = text.replace(/<!--[\s\S]*?-->/g, '')
  const attribute = (tag: string, name: string): string | null => new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`).exec(tag)?.[1] ?? null
  const plain = (xml.match(/<Connector\b[^>]*>/g) ?? []).find((tag) => !/^AJP/i.test(attribute(tag, 'protocol') ?? '') && attribute(tag, 'SSLEnabled') !== 'true')
  return { appBase: attribute(/<Host\b[^>]*>/.exec(xml)?.[0] ?? '', 'appBase') ?? 'webapps', port: plain ? Number(attribute(plain, 'port')) || null : null }
}

/** The name people give new WARs of this app. `uploaded` starts with the newest. A copy of the live WAR proves it, otherwise the client name has to be in it. */
export function buildNameFor(uploaded: { name: string; size: number }[], live: { size: number; springProfile: string | null }): string | null {
  const plain = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '')
  const names = uploaded.flatMap((item) => { const base = buildNameOf(item.name); return base ? [{ ...item, base }] : [] })
  return (names.find((item) => item.size === live.size) ?? names.find((item) => live.springProfile && plain(item.base).includes(plain(live.springProfile))))?.base ?? null
}

/** Every WAR of every running Tomcat. Read-only. */
export async function listWebApps(ssh: SshSession): Promise<RemoteWebApp[]> {
  const bases = (await ssh.exec(RUNNING_TOMCATS)).stdout.split('\n').map((line) => line.trim()).filter((path) => path.startsWith('/'))
  if (bases.length === 0) return []
  const apps: RemoteWebApp[] = []
  // The folder in the home directory with the newest WAR is the one people upload to.
  const uploadDirectory = (await ssh.exec(`find "$HOME" -mindepth 2 -maxdepth 2 -type f -name '*.war' -printf '%T@ %h\\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-`)).stdout.trim() || null
  const uploaded = uploadDirectory ? (await ssh.exec(`find ${sh(uploadDirectory)} -maxdepth 1 -type f -name '*.war' -printf '%T@ %s %f\\n' 2>/dev/null | sort -rn`)).stdout.split('\n').filter(Boolean)
    .map((line) => { const [, size, ...name] = line.split(' '); return { name: name.join(' '), size: Number(size) } }) : []
  for (const home of bases) {
    const { appBase, port } = readServerXml(await ssh.must(`cat -- ${sh(posix.join(home, 'conf', 'server.xml'))}`, 'Could not read the Tomcat settings'))
    const directory = posix.resolve(home, appBase)
    const files = await ssh.must(`find ${sh(directory)} -maxdepth 1 -type f -name '*.war' -printf '%s %T@ %f\\n'`, 'Could not list the Tomcat apps')
    for (const line of files.split('\n').filter(Boolean)) {
      const [size, time, ...name] = line.split(' ')
      const fileName = name.join(' ')
      const { context } = tomcatOf({ remoteDirectory: directory, remoteFileName: fileName })
      const springProfile = await liveProfile(ssh, posix.join(directory, fileName))
      apps.push({ fileName, directory, url: port ? `http://localhost:${port}${context}/` : null, springProfile, buildName: buildNameFor(uploaded, { size: Number(size), springProfile }), size: Number(size), modifiedAt: new Date(Number(time) * 1000).toISOString(), uploadDirectory: uploadDirectory === directory ? null : uploadDirectory })
    }
  }
  return apps.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
}
