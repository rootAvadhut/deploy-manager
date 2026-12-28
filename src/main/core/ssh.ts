import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { Client, type AuthenticationType, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2'
import type { AuthMethod, Server } from '@shared/types'
import { CancelledError, messageOf, UserError } from './errors'

export const fingerprintOf = (key: Buffer): string => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`

export class HostKeyError extends UserError {
  constructor(readonly fingerprint: string, readonly previous: string | null) {
    super(previous
      ? 'The server identity has CHANGED since you trusted it. The connection was refused.'
      : 'This server has not been trusted yet.',
    previous ? 'If the server was not rebuilt, someone may be intercepting the connection. Ask your server admin.' : 'Open Servers, press Test connection and confirm the fingerprint.')
    this.name = 'HostKeyError'
  }
}

/** The command may or may not have run, and may still be running on the server. */
export class UnknownOutcomeError extends UserError {}
/** The server knows this login and says no. Trying again and again can lock the account. */
export class LoginRefusedError extends UserError {}
/** Trying these again and again changes nothing, and can lock the account. */
export const refusedForGood = (error: unknown): boolean => error instanceof LoginRefusedError || error instanceof HostKeyError
/** A command ended with an error. While waiting for a service this only means that one look failed. */
export class CommandFailedError extends UserError {}

export interface ExecResult { code: number; stdout: string; stderr: string }
export interface ExecOptions {
  timeoutMs?: number
  signal?: AbortSignal
  onLine?(line: string, stream: 'stdout' | 'stderr'): void
}

const KEEP = 4 * 1024 * 1024

/** What each kind of login tries, in order. The server must accept the method next to it. */
const ATTEMPTS: Record<AuthMethod, readonly (readonly [AuthenticationType, string])[]> = {
  PASSWORD: [['password', 'password'], ['keyboard-interactive', 'keyboard-interactive']],
  KEY: [['publickey', 'publickey']],
  AGENT: [['agent', 'publickey']]
}
export const attemptsFor = (method: AuthMethod, accepted: readonly string[]): AuthenticationType[] => ATTEMPTS[method].filter(([, needed]) => accepted.includes(needed)).map(([attempt]) => attempt)

export function refusedLogin(method: AuthMethod, accepted: readonly string[]): LoginRefusedError {
  const possible = attemptsFor(method, accepted).length > 0
  if (method === 'PASSWORD') return possible
    ? new LoginRefusedError('The server refused the login.', 'Check the username and the password. Some servers never let root log in with a password.')
    : new LoginRefusedError('This server accepts only SSH keys, so the password was not sent.', 'If you have no key, run ssh-keygen -t ed25519 in a terminal and send the new .pub file to your server admin. Then edit the server and choose Private key file.')
  return possible
    ? new LoginRefusedError(method === 'KEY' ? 'The server does not know this key.' : 'The server knows no key of the Windows SSH agent.', 'Check the username. Ask your server admin to add your .pub file to authorized_keys, or edit the server and log in with a password.')
    : new LoginRefusedError('This server does not accept SSH keys.', 'Edit the server and log in with a password.')
}

function explain(error: Error & { level?: string; code?: string }): UserError {
  if (error instanceof UserError) return error
  if (error.code === 'ENOTFOUND') return new UserError('The server name could not be found.', 'Check the host name and your VPN.')
  if (error.code === 'ECONNREFUSED') return new UserError('The server refused the connection.', 'Check the SSH port.')
  if (error.level === 'client-timeout' || error.code === 'ETIMEDOUT') return new UserError('The server did not answer in time.', 'Check the address, the firewall and your VPN.')
  return new UserError(`SSH connection failed: ${error.message}`)
}

/** One SSH connection. Commands run without a terminal, so nothing can stop to ask a question. */
export class SshSession {
  private lost: Error | null = null
  private constructor(private readonly client: Client, readonly server: Server, /** The server also lets people in with a key. */ readonly acceptsKeys: boolean) {
    client.on('error', (error) => { this.lost = error })
    client.on('close', () => { this.lost ??= new Error('The SSH connection was closed.') })
  }

  static connect(server: Server, secret: string | null): Promise<SshSession> {
    const config: ConnectConfig = {
      host: server.host, port: server.port, username: server.username,
      readyTimeout: 20_000, keepaliveInterval: 15_000, keepaliveCountMax: 8
    }
    if (server.authMethod === 'PASSWORD') {
      if (!secret) throw new UserError('No password is saved for this server.', 'Edit the server and enter the password.')
      config.password = secret
      config.tryKeyboard = true
    } else if (server.authMethod === 'KEY') {
      if (!server.privateKeyPath || !existsSync(server.privateKeyPath)) throw new UserError(`The private key file was not found: ${server.privateKeyPath ?? '(not set)'}`)
      config.privateKey = readFileSync(server.privateKeyPath)
      if (secret) config.passphrase = secret
    } else config.agent = process.env['SSH_AUTH_SOCK'] ?? (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined)

    return new Promise((resolve, reject) => {
      const client = new Client()
      let refused: HostKeyError | null = null
      let accepted: readonly string[] | null = null
      let attempts: AuthenticationType[] = []
      // The first attempt carries no login at all. The server answers with what it accepts, and only that is tried.
      config.authHandler = (left, _partial, next) => {
        if (!left) return next('none')
        if (!accepted) attempts = attemptsFor(server.authMethod, accepted = left)
        // false means that nothing is left to try. The types of ssh2 do not know it.
        next(attempts.shift() ?? false as never)
      }
      // Runs before the password or key is used, so an unknown server never receives them.
      config.hostVerifier = (key: Buffer): boolean => {
        const seen = fingerprintOf(key)
        if (seen === server.hostFingerprint) return true
        refused = new HostKeyError(seen, server.hostFingerprint)
        return false
      }
      client.on('keyboard-interactive', (_name, _instructions, _language, prompts, finish) => finish(prompts.map((prompt) => (prompt.echo ? '' : secret ?? ''))))
      client.once('ready', () => { client.removeListener('error', failed); resolve(new SshSession(client, server, accepted?.includes('publickey') ?? false)) })
      const failed = (error: Error & { level?: string }): void => { client.end(); reject(refused ?? (error.level === 'client-authentication' ? refusedLogin(server.authMethod, accepted ?? []) : explain(error))) }
      client.on('error', failed)
      try { client.connect(config) }
      catch (error) {
        reject(new UserError(/passphrase|encrypted/i.test(messageOf(error)) ? 'The private key needs its passphrase, or the passphrase is wrong.' : `The SSH key could not be used: ${messageOf(error)}`))
      }
    })
  }

  /** Runs a command. A non-zero exit code is returned, not thrown. */
  exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const full = this.server.useSudo ? `sudo -n -- sh -c ${sh2(command)}` : command
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) return reject(new CancelledError())
      if (this.lost) return reject(new UnknownOutcomeError(`The SSH connection was lost: ${this.lost.message}`))
      const started = (error: Error | undefined, stream: ClientChannel): void => {
        if (error) return reject(new UnknownOutcomeError(`Could not run a command on the server: ${error.message}`))
        const output = { stdout: '', stderr: '' }
        const rest = { stdout: '', stderr: '' }
        let code: number | null = null
        let failure: Error | null = null
        // Rejects at once: the server may keep the channel open until its command ends.
        const stop = (reason: Error): void => { failure = reason; clearTimeout(timer); stream.signal('TERM'); stream.close(); reject(reason) }
        const timer = setTimeout(() => stop(new UnknownOutcomeError(`A server command took longer than ${Math.round((options.timeoutMs ?? 60_000) / 1000)} seconds.`)), options.timeoutMs ?? 60_000)
        const abort = (): void => stop(new CancelledError())
        options.signal?.addEventListener('abort', abort, { once: true })
        const read = (name: 'stdout' | 'stderr') => (chunk: string): void => {
          if (output[name].length < KEEP) output[name] += chunk
          if (!options.onLine) return
          const lines = (rest[name] + chunk).split(/\r\n|\n|\r/)
          rest[name] = lines.pop() ?? ''
          for (const line of lines) if (line.trim()) options.onLine(line, name)
        }
        stream.setEncoding('utf8').on('data', read('stdout'))
        stream.stderr.setEncoding('utf8').on('data', read('stderr'))
        stream.on('exit', (exit: number | null) => { code = exit })
        stream.on('close', () => {
          clearTimeout(timer)
          options.signal?.removeEventListener('abort', abort)
          for (const name of ['stdout', 'stderr'] as const) if (rest[name].trim()) options.onLine?.(rest[name], name)
          if (failure) reject(failure)
          // No exit code means the connection dropped, so the result is unknown. Never treat that as success.
          else if (code === null) reject(new UnknownOutcomeError('The connection dropped while a server command was running.', 'Check the server before trying again.'))
          else resolve({ code, ...output })
        })
      }
      // ssh2 throws at once when the socket is already gone. That says nothing about the service either.
      try { this.client.exec(full, started) }
      catch (error) { reject(new UnknownOutcomeError(`The SSH connection was lost: ${messageOf(error)}`)) }
    })
  }

  /** Runs a command that must succeed and returns its trimmed output. */
  async must(command: string, failure: string, options: ExecOptions = {}): Promise<string> {
    const result = await this.exec(command, options)
    if (result.code !== 0) {
      const reason = (result.stderr.trim() || result.stdout.trim()).split('\n').slice(-4).join('\n')
      const noSudo = this.server.useSudo && /sudo:/.test(result.stderr)
      throw new CommandFailedError(`${failure}${reason ? `: ${reason}` : ` (exit code ${result.code})`}`, noSudo ? 'This user needs passwordless sudo, or turn off "Use sudo" for the server.' : null)
    }
    return result.stdout.trim()
  }

  /** Uploads with parallel requests. Callers use a unique new path and check the checksum afterwards. */
  async upload(local: string, remote: string, signal: AbortSignal, onProgress: (percent: number) => void): Promise<void> {
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) =>
      this.client.sftp((error, channel) => (error ? reject(new UserError(`SFTP is not available on this server: ${error.message}`)) : resolve(channel))))
    let shown = -1
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => { sftp.end(); reject(new CancelledError()) }
      if (signal.aborted) return abort()
      signal.addEventListener('abort', abort, { once: true })
      const dropped = (): void => reject(new UserError('The connection dropped during the upload.', 'Nothing on the server was replaced. Try again.'))
      sftp.once('close', dropped)
      sftp.fastPut(local, remote, {
        concurrency: 32, mode: 0o600,
        step: (sent, _chunk, total) => {
          const percent = Math.floor((sent / total) * 100)
          if (percent !== shown) { shown = percent; onProgress(percent) }
        }
      }, (error) => {
        signal.removeEventListener('abort', abort)
        sftp.removeListener('close', dropped)
        sftp.end()
        if (error) reject(new UserError(`The upload failed: ${error.message}`, 'Check that the SSH user can write to this folder and that the disk is not full.'))
        else resolve()
      })
    })
  }

  close(): void {
    this.lost ??= new Error('The connection was closed.')
    this.client.end()
  }
}

/** Always quotes, because the whole script becomes one argument of `sh -c`. */
const sh2 = (script: string): string => `'${script.replace(/'/g, `'\\''`)}'`
