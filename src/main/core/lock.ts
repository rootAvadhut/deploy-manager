import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { Holder, LogLine, Server, Stage } from '@shared/types'
import { UserError } from './errors'
import { person } from './person'
import { sh } from './shell'
import { refusedForGood, type SshSession } from './ssh'

/** Longer than the app tries to come back after a lost connection, and short enough when a PC is switched off in the middle. */
const LEASE_SECONDS = 10 * 60
const RENEW_MS = 60_000
/** Two renewals were missed, so that PC is probably asleep or offline. */
const SILENT_SECONDS = 150
const STAGES: Stage[] = ['BUILD', 'ANSWER', 'WAIT', 'DEPLOY', 'ROLLBACK']

export interface Lock { live: string; file: string; token: string }

/**
 * The lock of one live file. It lies next to that file, because two people can use different upload folders for the same app.
 * The token stays the same for this app and this place, so after a crash the same person can go on at once.
 * The file holds "<token> <user@pc>" and below it "<taken at> <stage>". Version 0.2.3 only knows the first line.
 */
export function lockOf(live: string, server: Pick<Server, 'host' | 'port'>, installation: string): Lock {
  return {
    live, file: posix.join(posix.dirname(live), `.deploy-manager-${posix.basename(live)}.lock`),
    token: createHash('sha256').update(`${installation} ${server.host}:${server.port} ${live}`).digest('hex').slice(0, 32)
  }
}

/** One live file of a reservation. `lostTo` is set once it is not ours any more, and is empty when nobody has it now. */
interface Part extends Lock { stage: Stage; lostTo: string | null }

/** One command for all locks. Each part answers with its number, so a missing answer is noticed. */
const each = <T extends Lock>(locks: T[], part: (lock: T) => string): string => locks.map((lock, index) => `(F=${sh(lock.file)}; I=${index}; T=; W=; S=; D=; ${part(lock)})`).join('\n')
const READ = '[ ! -f "$F" ] || { read -r T W; read -r S D; } < "$F"'
/** `flock` lets one command at a time look at the lock and change it, so two people can never both find it free. */
const alone = ({ file }: Lock): string => {
  const folder = sh(posix.dirname(file))
  return `[ -d ${folder} ] || { echo "$I NOFOLDER"; exit 0; }; command -v flock > /dev/null 2>&1 || { echo "$I NONE"; exit 0; }; exec 9< ${folder}; flock 9 || { echo "$I NONE"; exit 0; }; ${READ}`
}
/** The age is the time of the file, so only the clock of the server counts. */
const AGE = 'A=$(($(date +%s) - $(stat -c %Y -- "$F")))'
const othersHold = ({ token }: Lock): string => `[ -n "$T" ] && [ "$T" != ${token} ] && ${AGE} && [ "$A" -lt ${LEASE_SECONDS} ]`
/** A new file takes the place of the old one, so nobody ever reads half a lock, and the old one may belong to another user. */
const write = ({ token }: Lock, stage: Stage, since: string): string =>
  `{ umask 022; rm -f -- "$F.new"; printf '%s %s\\n%s %s\\n' ${token} ${sh(person())} "${since}" ${stage} > "$F.new" && mv -f -- "$F.new" "$F" && echo "$I MINE"; }`

const takeAll = (locks: Lock[], stage: Stage): string => each(locks, (lock) =>
  `${alone(lock)}; if ${othersHold(lock)}; then echo "$I BUSY $W"; else ${write(lock, stage, '$(date +%s)')}; fi`)
/** Never takes back a lock that was lost, because somebody else can have changed the live file since. */
const renewAll = (parts: Part[]): string => each(parts, (part) =>
  `${alone(part)}; if [ "$T" = ${part.token} ]; then ${write(part, part.stage, '$S')}; else echo "$I LOST $W"; fi`)
const freeAll = (locks: Lock[]): string => each(locks, (lock) => `${alone(lock)}; [ "$T" != ${lock.token} ] || rm -f -- "$F"`)
const lookAll = (locks: Lock[]): string => each(locks, (lock) => `${READ}; if ${othersHold(lock)}; then echo "$I BY $A $(($(date +%s) - \${S:-0})) \${D:--} $W"; fi`)

/** Another app wrote the name, so only plain characters of it are shown. */
const nameOf = (text: string): string => text.replace(/[^\w .@-]/g, '_').slice(0, 80).trim() || 'Somebody else'
function answersOf(output: string, locks: Lock[]): { state: string; rest: string }[] {
  const answers = new Map([...output.matchAll(/^(\d+) ([A-Z]+) ?(.*)$/gm)].map((match) => [Number(match[1]), { state: match[2]!, rest: match[3]! }]))
  return locks.map((_, index) => answers.get(index) ?? { state: '', rest: '' })
}

/** Who else has reserved these live files, in the order of `locks`. Changes nothing on the server. */
export async function holdersOf(ssh: SshSession, locks: Lock[]): Promise<(Holder | null)[]> {
  const { stdout } = await ssh.exec(lookAll(locks), { timeoutMs: 20_000 })
  const at = (seconds: number): string => new Date(Date.now() + seconds * 1000).toISOString()
  return answersOf(stdout, locks).map(({ state, rest }) => {
    const [, silent, taken, stage, who] = /^(-?\d+) (-?\d+) (\S+) (.*)$/.exec(rest) ?? []
    if (state !== 'BY' || silent === undefined) return null
    const known = STAGES.find((item) => item === stage) ?? null
    return { who: nameOf(who!), stage: known, since: known && at(-Number(taken)), freeAt: Number(silent) > SILENT_SECONDS ? at(LEASE_SECONDS - Number(silent)) : null }
  })
}

/** What a deployment needs to know about its reservation. */
export interface Claim {
  /** Fails when the live file is not reserved for this run any more. */
  confirm(): Promise<void>
  free(): Promise<void>
}

const held = new Set<string>()

/**
 * Keeps other people away from some live files, from before the build until each of them is finished.
 * It has its own connection, so it goes on during a long build and while a deployment connects again.
 */
export class Reservation {
  private ssh: SshSession | null = null
  private last: Promise<void> = Promise.resolve()
  private timer: NodeJS.Timeout | undefined
  private canLock = true

  private constructor(private readonly connect: () => Promise<SshSession>, private parts: Part[]) {}

  /** Takes all of them or none. */
  static async take(connect: () => Promise<SshSession>, locks: Lock[], stage: Stage, log: (text: string, level: LogLine['level']) => void): Promise<Reservation> {
    const own = locks.find((lock) => held.has(lock.token))
    if (own) throw new UserError(`This app is already changing ${own.live}.`, 'Wait for it to finish.')
    locks.forEach((lock) => held.add(lock.token))
    const reservation = new Reservation(connect, locks.map((lock) => ({ ...lock, stage, lostTo: null })))
    try {
      const answers = answersOf(await reservation.ask(takeAll(locks, stage), 'Could not lock the file on the server'), locks)
      const busy = answers.flatMap(({ state, rest }, index) => (state === 'BUSY' ? [`${nameOf(rest)} is changing ${locks[index]!.live} on the server now.`] : []))
      if (busy.length > 0) {
        throw new UserError(busy.join(' '), `Ask them, or wait until they are finished. Other services can be deployed now. If their app was closed in the middle, this ends by itself after at most ${LEASE_SECONDS / 60} minutes.`)
      }
      if (answers.some(({ state }) => state === '')) throw new UserError('Could not lock the file on the server.')
      reservation.canLock = answers.every(({ state }) => state !== 'NONE')
      if (!reservation.canLock) log('This server cannot lock files, so other people are not kept away during this run.', 'warn')
    } catch (error) { await reservation.close(); throw error }
    reservation.timer = setInterval(() => { void reservation.renew().catch(() => undefined) }, RENEW_MS)
    return reservation
  }

  /** Tells other people what is happening to everything that is still reserved. Without a connection the next renewal says it. */
  show(stage: Stage): void {
    for (const part of this.parts) part.stage = stage
    void this.renew().catch(() => undefined)
  }

  /** Proves that this file is still reserved. A PC that slept for too long has lost it. */
  async confirm(live: string, stage: Stage): Promise<void> {
    const part = this.parts.find((item) => item.live === live)
    if (part) part.stage = stage
    await this.renew()
    if (!part || part.lostTo === null) return
    throw new UserError(`${live} is not reserved for this run any more${part.lostTo && `, because ${part.lostTo} is changing it now`}.`,
      `This PC was offline or asleep for more than ${LEASE_SECONDS / 60} minutes, so somebody else may have deployed. Make sure that your code has their change, then deploy again.`)
  }

  /** Gives one file free, while the others stay reserved. */
  release(live: string): Promise<void> { return this.free(this.parts.filter((part) => part.live === live)) }

  async close(): Promise<void> {
    clearInterval(this.timer)
    await this.free(this.parts)
    this.ssh?.close()
  }

  private async free(gone: Part[]): Promise<void> {
    this.parts = this.parts.filter((part) => !gone.includes(part))
    // A renewal that is still on its way would lock the file again.
    await this.last
    // Without a connection the lock ends by itself.
    if (this.ssh && gone.length > 0) await this.ssh.exec(freeAll(gone)).catch(() => undefined)
    gone.forEach((part) => held.delete(part.token))
  }

  /** One renewal after the other, so an older one never overwrites a newer stage. */
  private renew(): Promise<void> {
    const next = this.last.then(async () => {
      const parts = this.parts.filter((part) => part.lostTo === null)
      if (!this.canLock || parts.length === 0) return
      const ask = (): Promise<string> => this.ask(renewAll(parts), 'Could not renew the lock on the server')
      const said = await ask().catch((error: unknown) => { if (refusedForGood(error)) throw error; return ask() })
      answersOf(said, parts).forEach(({ state, rest }, index) => { if (state === 'LOST') parts[index]!.lostTo = rest && nameOf(rest) })
    })
    this.last = next.catch(() => undefined)
    return next
  }

  /** Connects again when the connection was lost. */
  private async ask(command: string, failure: string): Promise<string> {
    try {
      this.ssh ??= await this.connect()
      return await this.ssh.must(command, failure)
    } catch (error) {
      this.ssh?.close()
      this.ssh = null
      // Trying a refused login again and again can lock the account.
      if (refusedForGood(error)) clearInterval(this.timer)
      throw error
    }
  }
}
