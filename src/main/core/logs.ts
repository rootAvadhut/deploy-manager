import { randomBytes } from 'node:crypto'
import { MAX_OPEN_LOGS, type DeploymentProfile, type LogState, type LogUpdate, type ServiceLine } from '@shared/types'
import { messageOf, UserError } from './errors'
import { redact, stripAnsi } from './redact'
import { sh, shJoin } from './shell'
import { HostKeyError, LoginRefusedError, type SshSession } from './ssh'
import { tomcatOf } from './tomcat'

const EVERY_MS = 3_000
const SLOWEST_RETRY_MS = 30_000
const FIRST_LINES = 2_000
/** Most bytes read for one service in one look. Six services stay below what a connection keeps of one command. */
const MAX_BYTES = 400_000

const TIME = /^\W{0,3}(?:\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d|\d\d-[A-Z][a-z]{2}-\d{4} \d\d:\d\d:\d\d|\d\d:\d\d:\d\d[.,]\d{3})/
const LEVEL = /\b(ERROR|FATAL|SEVERE|WARN|WARNING|INFO|DEBUG|TRACE)\b/
const THROWN = /^(?:Exception in thread |(?:[\w$]+\.)+[\w$]*(?:Exception|Error)\b)/
const levelOf = (text: string): ServiceLine['level'] => {
  const word = LEVEL.exec(text.slice(0, 160))?.[1]
  return word === 'ERROR' || word === 'FATAL' || word === 'SEVERE' ? 'error' : word?.startsWith('WARN') ? 'warn' : 'info'
}

/** Numbers the lines and keeps the lines of one message together, so an error never loses its stack trace. */
export class LineReader {
  private seq = 0
  private entry = 0
  private level: ServiceLine['level'] = 'info'

  constructor(private readonly secrets: readonly string[]) {}

  line(text: string, at: string | null): ServiceLine {
    if (TIME.test(text) || /^(?:ERROR|FATAL|WARN|INFO|DEBUG|TRACE)\b/.test(text)) this.begin(levelOf(text))
    else if (THROWN.test(text) && this.level === 'info') this.begin('error')
    else if (text.startsWith('Hibernate:')) this.begin('info')
    return { seq: ++this.seq, entry: this.entry, level: this.level, at, text: redact(text, this.secrets) }
  }

  /** A line of the app itself, such as "The service restarted". */
  mark(text: string, at: string | null): ServiceLine {
    this.begin('mark')
    const mark: ServiceLine = { seq: ++this.seq, entry: this.entry, level: 'mark', at, text }
    this.begin('info')
    return mark
  }

  private begin(level: ServiceLine['level']): void { this.entry++; this.level = level }
}

const clean = (text: string): string => stripAnsi(text).replace(/\r$/, '')

/** Where one service writes its log, and how far it has been read. `command` never changes anything on the server. */
abstract class Source {
  problem: string | null = null
  startedAt: string | null = null
  lastLineAt: string | null = null
  constructor(protected readonly profile: DeploymentProfile, protected readonly reader: LineReader) {}
  abstract command(): string
  abstract read(output: string): ServiceLine[]
}

/** The newest container of one compose service. A deployment replaces it, and Docker deletes the old log with it. */
class DockerSource extends Source {
  private id: string | null = null
  private restarts = 0

  command(): string {
    const { composeProject, composeService } = this.profile
    // A container that was created but not started yet has nothing to say, so the old one is followed until then.
    const find = shJoin('docker', 'ps', '-aq', '--no-trunc', ...['running', 'restarting', 'exited', 'paused', 'dead'].flatMap((status) => ['--filter', `status=${status}`]),
      '--filter', `label=com.docker.compose.project=${composeProject}`, '--filter', `label=com.docker.compose.service=${composeService}`, '--filter', 'label=com.docker.compose.oneoff=False')
    const all = `docker logs --timestamps --tail ${FIRST_LINES} "$1"`
    const next = this.id && this.lastLineAt ? `if [ "$1" = ${sh(this.id)} ]; then docker logs --timestamps --since ${sh(this.lastLineAt)} "$1"; else ${all}; fi` : all
    return `found=$(${find} 2>&1) || { echo "failed $found"; exit 0; }; set -- $found; [ -n "$1" ] || { echo none; exit 0; }
      docker inspect -f 'container {{.Id}} {{.State.StartedAt}} {{.RestartCount}} {{.State.Status}}' "$1" 2>/dev/null || { echo none; exit 0; }
      { ${next}; } 2>&1 | tail -c ${MAX_BYTES}`
  }

  read(output: string): ServiceLine[] {
    const [facts, ...rest] = output.split('\n')
    if (facts === 'none') { this.problem = 'There is no container for this service on the server right now.'; return [] }
    const [, id, startedAt, restarts, status] = /^container (\S+) (\S+) (\d+) (\S+)$/.exec(facts!) ?? []
    if (!id) throw new UserError(`Docker did not answer: ${output.replace(/^failed /, '').trim().slice(0, 300) || 'no output'}`)
    const known = this.id === id
    const seen = known ? this.lastLineAt : null
    const mark = this.id === null || startedAt === this.startedAt ? null
      : known ? `The service restarted${Number(restarts) > this.restarts ? `. Docker has restarted it ${restarts} times` : ''}` : 'A new container started. Lines above are from the old one'
    const lines: ServiceLine[] = []
    let marked = mark === null
    for (const [index, raw] of rest.entries()) {
      const match = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*)$/.exec(raw)
      if (!match) {
        if (raw === '') continue
        // The output was cut at its start.
        if (index === 0) { if (seen) lines.push(this.reader.mark('The log grew too fast, so some lines are missing here', null)); continue }
        lines.push(this.reader.line(clean(raw), this.lastLineAt))
        continue
      }
      const [, at, text] = match
      if (seen && at! <= seen) continue
      if (!marked && at! >= startedAt!) { lines.push(this.reader.mark(mark!, startedAt!)); marked = true }
      lines.push(this.reader.line(clean(text!), at!))
      this.lastLineAt = at!
    }
    if (!marked) lines.push(this.reader.mark(mark!, startedAt!))
    this.id = id
    this.startedAt = startedAt!
    this.restarts = Number(restarts)
    this.problem = status === 'running' ? null : status === 'restarting' ? `The container keeps restarting. Docker has restarted it ${restarts} times.` : `The container is not running. Its state is "${status}".`
    return lines
  }
}

/** A growing file, such as catalina.out. Only its end and what is added later are read. */
class FileSource extends Source {
  private inode: string | null = null
  private position = 0
  private rest = ''

  command(): string {
    const file = sh(tomcatOf(this.profile).log)
    return `set -- $(stat -L -c '%i %s %Y' -- ${file} 2>/dev/null); [ $# = 3 ] || { echo none; exit 0; }
      from=0; [ "$1" = ${sh(this.inode ?? '-')} ] && [ "$2" -ge ${this.position} ] && from=${this.position}
      [ "$from" -lt $(($2 - ${MAX_BYTES})) ] && from=$(($2 - ${MAX_BYTES}))
      echo "file $1 $from $2 $3"; tail -c +$((from + 1)) -- ${file} | head -c $(($2 - from))`
  }

  read(output: string): ServiceLine[] {
    const end = output.indexOf('\n')
    const facts = /^file (\d+) (\d+) (\d+) (\d+)$/.exec(end < 0 ? output : output.slice(0, end))
    if (!facts) { this.problem = `${tomcatOf(this.profile).log} does not exist on the server right now.`; return [] }
    const [inode, from, size, changed] = [facts[1]!, Number(facts[2]), Number(facts[3]), Number(facts[4])]
    const first = this.inode === null
    const continues = !first && inode === this.inode && from === this.position
    const grewTooFast = !first && inode === this.inode && from > this.position
    const pieces = ((continues ? this.rest : '') + (end < 0 ? '' : output.slice(end + 1))).split('\n')
    this.rest = pieces.pop()!
    // Reading began in the middle of a line.
    if (from > 0 && !continues) pieces.shift()
    const at = new Date(changed * 1000).toISOString()
    const lines: ServiceLine[] = []
    if (grewTooFast) lines.push(this.reader.mark('The log grew too fast, so some lines are missing here', null))
    else if (!first && !continues) lines.push(this.reader.mark('The server started a new log file', at))
    for (const piece of pieces) lines.push(this.reader.line(clean(piece), at))
    this.inode = inode
    this.position = size
    this.lastLineAt = at
    this.problem = null
    return lines
  }
}

class JournalSource extends Source {
  private cursor: string | null = null

  command(): string {
    return `${shJoin('journalctl', '--no-pager', '-o', 'short-iso', '--show-cursor', '-u', this.profile.systemdService!, ...(this.cursor ? [`--after-cursor=${this.cursor}`] : ['-n', String(FIRST_LINES)]))} 2>&1 | tail -c ${MAX_BYTES}`
  }

  read(output: string): ServiceLine[] {
    const lines: ServiceLine[] = []
    for (const raw of output.split('\n')) {
      const cursor = /^-- cursor: (.+)$/.exec(raw)?.[1]
      if (cursor) this.cursor = cursor
      const [, time, message] = /^(\d{4}-\d\d-\d\dT\S+) \S+ [^:]+: ?(.*)$/.exec(raw) ?? []
      if (!time) continue
      const at = new Date(time.replace(/([+-]\d\d)(\d\d)$/, '$1:$2')).toISOString()
      const text = clean(message!)
      // Spring Boot writes its own time, and a second one in front would only push the text aside.
      lines.push(this.reader.line(TIME.test(text) || /^\s|^Caused by|^\.\.\. /.test(text) ? text : `${time.slice(0, 19).replace('T', ' ')} ${text}`, at))
      this.lastLineAt = at
    }
    if (!this.cursor) throw new UserError(`The journal could not be read: ${output.trim().slice(0, 300) || 'no output'}`)
    return lines
  }
}

export function sourceOf(profile: DeploymentProfile, secrets: readonly string[] = []): Source {
  const reader = new LineReader(secrets)
  switch (profile.deploymentType) {
    case 'DOCKER_COMPOSE': return new DockerSource(profile, reader)
    case 'TOMCAT': return new FileSource(profile, reader)
    case 'SYSTEMD': return new JournalSource(profile, reader)
    default: throw new UserError(`${profile.name} runs with its own commands, so the app does not know where its log is.`)
  }
}

/** One command for all open logs of a server, so many logs still use only one of its connections. */
export async function look(ssh: SshSession, sources: Source[]): Promise<(ServiceLine[] | UserError)[]> {
  // Random, so no log line can pretend to be the start of another log.
  const nonce = randomBytes(9).toString('hex')
  const { stdout, stderr } = await ssh.exec(sources.map((source, index) => `echo '${nonce} ${index}'; (${source.command()}\n); echo`).join('\n'), { timeoutMs: 30_000 })
  const answers = new Map(stdout.split(`${nonce} `).slice(1).map((part) => { const end = part.indexOf('\n'); return [Number(part.slice(0, end)), part.slice(end + 1).replace(/\n$/, '')] }))
  return sources.map((source, index) => {
    const answer = answers.get(index)
    if (answer === undefined) return new UserError(`The server gave no answer. ${stderr.trim().slice(0, 300)}`.trim())
    try { return source.read(answer) }
    catch (error) { if (error instanceof UserError) return error; throw error }
  })
}

interface OpenLog { profile: DeploymentProfile; source: Source; state: LogState['state']; problem: string | null; checkedAt: string | null }
interface Dependencies {
  profile(id: number): DeploymentProfile
  connect(serverId: number): Promise<SshSession>
  secrets(serverId: number): string[]
  emit(update: LogUpdate): void
}

/** Follows the logs that are open on the screen. Looks every few seconds, so nothing keeps running on the server. */
export class LogWatcher {
  private readonly open = new Map<number, OpenLog>()
  private readonly wake = new Map<number, () => void>()
  constructor(private readonly deps: Dependencies) {}

  /** Opens and closes logs until exactly these are open. A log that stays open keeps its place. */
  set(profileIds: number[]): void {
    const wanted = [...new Set(profileIds)]
    if (wanted.length > MAX_OPEN_LOGS) throw new UserError(`Up to ${MAX_OPEN_LOGS} logs can be open at a time.`, 'Close one first.')
    const added = wanted.filter((id) => !this.open.has(id)).map((id): [number, OpenLog] => {
      const profile = this.deps.profile(id)
      return [id, { profile, source: sourceOf(profile, this.deps.secrets(profile.serverId)), state: 'CONNECTING', problem: null, checkedAt: null }]
    })
    for (const id of [...this.open.keys()]) if (!wanted.includes(id)) this.open.delete(id)
    for (const [id, log] of added) this.open.set(id, log)
    this.publish()
    for (const serverId of new Set(added.map(([, log]) => log.profile.serverId))) if (!this.wake.has(serverId)) void this.follow(serverId)
    this.wake.forEach((wake) => wake())
  }

  private publish(lines: LogUpdate['lines'] = {}): void {
    this.deps.emit({ lines, logs: [...this.open.values()].map(({ profile, source, state, problem, checkedAt }) => ({
      profileId: profile.id, name: profile.name, serverName: profile.serverName, environment: profile.environment, shared: profile.deploymentType === 'TOMCAT',
      state, problem: problem ?? source.problem, checkedAt, startedAt: source.startedAt, lastLineAt: source.lastLineAt
    })) })
  }

  private async follow(serverId: number): Promise<void> {
    let ssh: SshSession | null = null
    let failures = 0
    this.wake.set(serverId, () => undefined)
    try {
      for (;;) {
        const logs = [...this.open.values()].filter((log) => log.profile.serverId === serverId && log.state !== 'STOPPED')
        if (logs.length === 0) return
        try {
          ssh ??= await this.deps.connect(serverId)
          const answers = await look(ssh, logs.map((log) => log.source))
          const lines: LogUpdate['lines'] = {}
          failures = 0
          for (const [index, log] of logs.entries()) {
            // Closed, or closed and opened again, while the server was answering.
            if (this.open.get(log.profile.id) !== log) continue
            const answer = answers[index]!
            log.state = 'LIVE'
            log.checkedAt = new Date().toISOString()
            log.problem = answer instanceof UserError ? answer.message : null
            if (!(answer instanceof UserError) && answer.length > 0) lines[log.profile.id] = answer
          }
          this.publish(lines)
        } catch (error) {
          ssh?.close()
          ssh = null
          failures++
          // Trying a refused login again and again can lock the account.
          const final = error instanceof LoginRefusedError || error instanceof HostKeyError
          for (const log of logs) { log.state = final ? 'STOPPED' : 'LOST'; log.problem = redact(messageOf(error), this.deps.secrets(serverId)) }
          this.publish()
        }
        const fresh = [...this.open.values()].some((log) => log.profile.serverId === serverId && log.state === 'CONNECTING')
        if (!fresh || failures > 0) await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, failures === 0 ? EVERY_MS : Math.min(SLOWEST_RETRY_MS, EVERY_MS * 2 ** (failures - 1)))
          this.wake.set(serverId, () => { clearTimeout(timer); resolve() })
        })
      }
    } finally {
      ssh?.close()
      this.wake.delete(serverId)
    }
  }
}
