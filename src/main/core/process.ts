import { execFile, spawn } from 'node:child_process'
import { CancelledError, UserError } from './errors'

export interface CommandResult { code: number; stdout: string; stderr: string }

/** Runs a short command without a shell and collects its output. */
export function capture(file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, timeout: options.timeout ?? 30_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error)
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr })
    })
  })
}

/** Splits a typed argument string the way a person expects: spaces separate, double quotes group. */
export function splitArgs(text: string): string[] {
  const args: string[] = []
  let current = ''
  let quoted = false
  let started = false
  for (const char of text.trim()) {
    if (char === '"') { quoted = !quoted; started = true }
    else if (/\s/.test(char) && !quoted) { if (started) args.push(current); current = ''; started = false }
    else { current += char; started = true }
  }
  if (quoted) throw new UserError('The build arguments have an unclosed quote.')
  if (started) args.push(current)
  return args
}

/** Quotes one argument for cmd.exe. Characters cmd expands even inside quotes are refused. */
export function quoteForCmd(arg: string): string {
  if (/["%\r\n\0]/.test(arg)) throw new UserError(`This argument has a character that is not allowed (" or %): ${arg}`)
  if (/^[\w.:=,/\\+@-]+$/.test(arg)) return arg
  // A trailing backslash would escape the closing quote.
  return `"${arg.replace(/\\+$/, (slashes) => slashes + slashes)}"`
}

export interface StreamOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  onLine(line: string, stream: 'stdout' | 'stderr'): void
}

/** Runs a build tool (.cmd or .bat on Windows) and reports each output line as it arrives. */
export function runStreaming(file: string, args: string[], options: StreamOptions): Promise<number> {
  if (options.signal.aborted) return Promise.reject(new CancelledError())
  const isBatch = /\.(cmd|bat)$/i.test(file)
  const child = isBatch
    ? spawn(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', `"${[file, ...args].map(quoteForCmd).join(' ')}"`],
        { cwd: options.cwd, env: options.env, windowsHide: true, windowsVerbatimArguments: true })
    : spawn(file, args, { cwd: options.cwd, env: options.env, windowsHide: true })

  return new Promise((resolve, reject) => {
    const abort = (): void => {
      if (child.pid === undefined) return
      if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => undefined)
      else child.kill('SIGTERM')
    }
    options.signal.addEventListener('abort', abort, { once: true })
    const pipe = (name: 'stdout' | 'stderr'): (() => void) => {
      let rest = ''
      child[name].setEncoding('utf8')
      child[name].on('data', (chunk: string) => {
        const lines = (rest + chunk).split(/\r?\n/)
        rest = lines.pop() ?? ''
        for (const line of lines) options.onLine(line, name)
      })
      return () => { if (rest) options.onLine(rest, name) }
    }
    const flush = [pipe('stdout'), pipe('stderr')]
    child.on('error', (error) => { options.signal.removeEventListener('abort', abort); reject(error) })
    child.on('close', (code) => {
      options.signal.removeEventListener('abort', abort)
      flush.forEach((f) => f())
      if (options.signal.aborted) reject(new CancelledError())
      else resolve(code ?? -1)
    })
  })
}
