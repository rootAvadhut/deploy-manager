import { randomBytes } from 'node:crypto'
import { messageOf, UserError } from './errors'
import { sh } from './shell'
import { CommandFailedError, UnknownOutcomeError, type SshSession } from './ssh'

/** The current connection. It is replaced when the old one is lost. */
export interface Link { ssh: SshSession; connect(): Promise<SshSession> }
export type Look<T> = { done: T } | { waiting: string }

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/** One turn never counts for more than this, so a PC that slept for an hour does not use up the wait. */
const LONGEST_TURN_MS = 90_000

/**
 * Looks at the server again and again until there is an answer. A lost connection says nothing about the
 * service, so it only leads to a new connection. Ends with UnknownOutcomeError when the server stays unreachable.
 */
export async function keepLooking<T>(link: Link, limitMs: number, pollMs: number, look: (elapsed: number) => Promise<Look<T>>, show: (waiting: string, elapsed: number) => void, tooLate: (waiting: string) => Error): Promise<T> {
  let elapsed = 0
  let last = Date.now()
  for (;;) {
    let waiting = ''
    let connected = true
    let seen = false
    try {
      const result = await look(elapsed)
      if ('done' in result) return result.done
      waiting = result.waiting
      seen = true
    } catch (error) {
      if (!(error instanceof UnknownOutcomeError)) throw error
      waiting = 'the connection was lost, connecting again'
      link.ssh.close()
      try { link.ssh = await link.connect() }
      catch (problem) { connected = false; waiting = `cannot connect: ${messageOf(problem)}` }
    }
    const now = Date.now()
    elapsed += Math.min(now - last, LONGEST_TURN_MS)
    last = now
    show(waiting, elapsed)
    if (elapsed > limitMs) {
      if (seen) throw tooLate(waiting)
      // A fresh connection deserves one more look before giving up.
      if (!connected || elapsed > limitMs + 2 * LONGEST_TURN_MS) throw new UnknownOutcomeError(`The server could not be reached (${waiting}).`)
    }
    await sleep(pollMs)
  }
}

/** For steps that may safely run twice. A lost connection or one failed command only means trying again. */
export function keepTrying<T>(link: Link, limitMs: number, pollMs: number, action: () => Promise<T>, show: (waiting: string) => void): Promise<T> {
  let failures = 0
  return keepLooking<T>(link, limitMs, pollMs, async () => {
    try { return { done: await action() } }
    catch (error) {
      if (!(error instanceof CommandFailedError) || ++failures === 3) throw error
      return { waiting: error.message }
    }
  }, show, () => new UnknownOutcomeError('The server could not be read.'))
}

/** Starts a command in its own session. `mkdir` works only once, so sending this twice cannot start it twice. */
export const detachedCommand = (command: string, folder: string): string =>
  `mkdir ${sh(folder)} 2>/dev/null || { [ -d ${sh(folder)} ] && exit 0; echo 'Could not create the work folder'; exit 1; }; ` +
  `$(command -v setsid || echo nohup) sh -c ${sh(`sh -c ${sh(command)} > ${sh(`${folder}/log`)} 2>&1; echo $? > ${sh(`${folder}/new`)}; mv ${sh(`${folder}/new`)} ${sh(`${folder}/code`)}`)} > /dev/null 2>&1 < /dev/null &`

const CHUNK = 1_000_000
/** Prints "<exit code or run> <log size>" and then the unread part of the log. */
export const detachedStatus = (folder: string, position: number): string =>
  `C=$(cat ${sh(`${folder}/code`)} 2>/dev/null); S=$(stat -c %s ${sh(`${folder}/log`)} 2>/dev/null || echo 0); E=$((${position}+${CHUNK})); [ "$E" -le "$S" ] || E=$S; echo "\${C:-run} $E $S"; if [ "$E" -gt ${position} ]; then tail -c +$((${position}+1)) ${sh(`${folder}/log`)} | head -c $((E-${position})); fi`

export function readDetached(output: string): { code: number | null; end: number; size: number; text: string } {
  const at = output.indexOf('\n')
  const head = /^(run|\d+) (\d+) (\d+)$/.exec(at < 0 ? output : output.slice(0, at))
  if (!head) throw new UserError('Could not read the progress of the server command.')
  return { code: head[1] === 'run' ? null : Number(head[1]), end: Number(head[2]), size: Number(head[3]), text: at < 0 ? '' : output.slice(at + 1) }
}

/** Runs a command that finishes on the server even when this PC loses the connection or the app is closed. */
export async function runDetached(link: Link, command: string, workFolder: string, failure: string, limitMs: number, onLine: (line: string) => void): Promise<void> {
  const folder = `${workFolder}/run-${randomBytes(6).toString('hex')}`
  const lines: string[] = []
  let started = false
  let position = 0
  let rest = ''
  const take = (text: string): void => {
    const parts = (rest + text).split(/\r\n|\n|\r/)
    rest = parts.pop() ?? ''
    for (const line of parts) if (line.trim()) { lines.push(line); onLine(line) }
  }
  const code = await keepLooking(link, limitMs, 1_500, async () => {
    if (!started) { await link.ssh.must(detachedCommand(command, folder), failure); started = true }
    const result = await link.ssh.exec(detachedStatus(folder, position))
    // The command itself runs on, so a failed look says nothing about it.
    if (result.code !== 0) return { waiting: 'the progress cannot be read' }
    const now = readDetached(result.stdout)
    take(now.text)
    position = now.end
    return now.code !== null && now.end === now.size ? { done: now.code } : { waiting: 'running' }
  }, () => undefined, () => new UnknownOutcomeError(`The command did not finish within ${Math.round(limitMs / 60_000)} minutes.`))
  if (rest.trim()) take('\n')
  await link.ssh.exec(`rm -f -- ${sh(`${folder}/log`)} ${sh(`${folder}/code`)}; rmdir -- ${sh(folder)}`).catch(() => undefined)
  if (code !== 0) throw new UserError(`${failure}: ${lines.slice(-4).join('\n') || `exit code ${code}`}`)
}
