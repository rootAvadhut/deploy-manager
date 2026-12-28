import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { LogLine, Server } from '@shared/types'
import { UserError } from './errors'
import type { Link } from './link'
import { person } from './person'
import { sh } from './shell'

/** Longer than the app tries to come back after a lost connection, and short enough when a PC is switched off in the middle. */
const LEASE_MINUTES = 10
const RENEW_MS = 60_000

interface Lock { live: string; file: string; token: string }

/**
 * The lock of one live file. It lies next to that file, because two people can use different upload folders for the same app.
 * The token stays the same for this app and this place, so after a crash the same person can go on at once.
 */
export function lockOf(live: string, server: Pick<Server, 'host' | 'port'>, installation: string): Lock {
  return {
    live, file: posix.join(posix.dirname(live), `.deploy-manager-${posix.basename(live)}.lock`),
    token: createHash('sha256').update(`${installation} ${server.host}:${server.port} ${live}`).digest('hex').slice(0, 32)
  }
}

/** `flock` lets one command at a time look at the lock and change it, so two people can never both find it free. */
const alone = ({ file }: Lock): string => {
  const folder = sh(posix.dirname(file))
  return `[ -d ${folder} ] || exit 0; command -v flock > /dev/null 2>&1 || { echo NONE; exit 0; }; exec 9< ${folder}; flock 9 || { echo NONE; exit 0; }; F=${sh(file)}; T=; [ ! -f "$F" ] || read -r T W < "$F"`
}

/** Takes the lock, or keeps it for longer. Its age is the time of the file, so only the clock of the server counts. */
const takeCommand = (lock: Lock, who: string): string =>
  `${alone(lock)}; if [ "$T" = ${lock.token} ] && touch -- "$F"; then echo MINE; exit 0; fi; ` +
  `if [ -n "$T" ] && [ $(($(date +%s) - $(stat -c %Y -- "$F"))) -lt ${LEASE_MINUTES * 60} ]; then printf 'BUSY %s\\n' "$W"; exit 0; fi; ` +
  // The old file can belong to another user, so it is removed and not overwritten.
  `umask 022; rm -f -- "$F" && printf '%s %s\\n' ${lock.token} ${sh(who)} > "$F" && echo MINE`

const freeCommand = (lock: Lock): string => `${alone(lock)}; if [ "$T" = ${lock.token} ]; then rm -f -- "$F"; fi`

const held = new Set<string>()

/** Keeps other people away from one live file until the returned function is called. */
export async function hold(link: Link, lock: Lock, log: (text: string, level: LogLine['level']) => void): Promise<() => Promise<void>> {
  if (held.has(lock.token)) throw new UserError(`This app is already changing ${lock.live}.`, 'Wait for it to finish.')
  held.add(lock.token)
  const take = takeCommand(lock, person())
  try {
    const said = await link.ssh.must(take, 'Could not lock the file on the server')
    const other = /^BUSY (.*)$/m.exec(said)?.[1]
    if (other !== undefined) {
      throw new UserError(`${other} is changing ${lock.live} on the server now.`, `Ask them, or wait until they are finished and compare again. If their app was closed in the middle, this ends by itself after at most ${LEASE_MINUTES} minutes.`)
    }
    if (said === 'NONE') log('This server cannot lock files, so other people are not kept away during this run.', 'warn')
  } catch (error) { held.delete(lock.token); throw error }

  let renewal: Promise<unknown> = Promise.resolve()
  // While the connection is lost this fails, and the next turn tries again. If somebody else has the lock by then, the last check before replacing the file still protects theirs.
  const timer = setInterval(() => { renewal = renewal.then(() => link.ssh.exec(take)).catch(() => undefined) }, RENEW_MS)
  return async () => {
    clearInterval(timer)
    // A renewal that is still on its way would lock the file again.
    await renewal
    // Without a connection the lock ends by itself.
    await link.ssh.exec(freeCommand(lock)).catch(() => undefined)
    held.delete(lock.token)
  }
}
