import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { composeCommand } from '../src/main/core/docker'
import { UserError } from '../src/main/core/errors'
import { detachedCommand, keepLooking, keepTrying, readDetached, type Link, type Look } from '../src/main/core/link'
import { CommandFailedError, UnknownOutcomeError, type SshSession } from '../src/main/core/ssh'
import { composeProfile } from './helpers'

const MINUTE = 60_000
const lost = (): never => { throw new UnknownOutcomeError('dropped') }

describe('Waiting while the connection comes and goes', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const wait = async (look: (turn: number) => Look<string>, connect: () => SshSession = () => ({ close: () => undefined }) as unknown as SshSession): Promise<string> => {
    let turn = 0
    const link: Link = { ssh: { close: () => undefined } as unknown as SshSession, connect: async () => connect() }
    const result = keepLooking(link, 10 * MINUTE, 5_000, async () => look(++turn), () => undefined, (waiting) => new UserError(`too late, ${waiting}`)).catch((error: Error) => `${error.name === 'UserError' && !(error instanceof UnknownOutcomeError) ? 'FAILED' : 'UNKNOWN'} ${error.message}`)
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    return result
  }
  it('looks again after a lost connection', async () => expect(await wait((turn) => (turn === 1 ? lost() : { done: 'healthy' }))).toBe('healthy'))
  it('does not fail a healthy service because the PC slept for hours', async () =>
    expect(await wait((turn) => { if (turn === 1) { vi.setSystemTime(Date.now() + 5 * 60 * MINUTE); return lost() } return { done: 'healthy' } })).toBe('healthy'))
  it('says "unknown", not "failed", when the server stays unreachable', async () =>
    expect(await wait(lost, () => { throw new UserError('no network') })).toMatch(/^UNKNOWN .*no network/))
  it('fails when it can see that the service is not healthy in time', async () => expect(await wait(() => ({ waiting: 'HTTP 503' }))).toBe('FAILED too late, HTTP 503'))
  it('repeats a safe step after one failed command, but not forever', async () => {
    const link = { ssh: { close: () => undefined }, connect: async () => link.ssh } as unknown as Link
    const failing = (times: number): Promise<string> => {
      let turn = 0
      const result = keepTrying(link, 10 * MINUTE, 5_000, async () => { if (++turn <= times) throw new CommandFailedError('docker is busy'); return `worked on turn ${turn}` }, () => undefined).catch((error: Error) => error.message)
      return vi.advanceTimersByTimeAsync(MINUTE).then(() => result)
    }
    expect(await failing(2)).toBe('worked on turn 3')
    expect(await failing(3)).toBe('docker is busy')
  })
  it('passes on a real error at once', async () => expect(await wait(() => { throw new UserError('crashed') })).toBe('FAILED crashed'))
})

describe('Commands that outlive the connection', () => {
  it('reads the state, the position and the new text', () => {
    expect(readDetached('run 12 40\nStarting\nab')).toEqual({ code: null, end: 12, size: 40, text: 'Starting\nab' })
    expect(readDetached('0 40 40\n')).toEqual({ code: 0, end: 40, size: 40, text: '' })
    expect(() => readDetached('')).toThrow()
  })
  it('accepts every restart command the app can send', () => {
    for (const command of [composeCommand(composeProfile({ composeEnvFiles: ['/root/a b/.env'] }), 'up', '-d', '--build', '--no-deps', 'lead-service'), `cd /opt/app && ./run.sh "it's fine" # note`]) {
      const text = detachedCommand(command, '/x/run-1')
      expect(text).toContain('mkdir /x/run-1')
      expect(text.endsWith('&')).toBe(true)
    }
  })
})
