import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mavenArgs, parseProgress, hintFor, producesArtifact } from '../src/main/core/build'
import { quoteForCmd, runStreaming, splitArgs } from '../src/main/core/process'
import { redact } from '../src/main/core/redact'
import { remotePath, sh } from '../src/main/core/shell'
import type { BuildRequest } from '@shared/types'
import { tempDir, writeFiles } from './helpers'

const request = (changes: Partial<BuildRequest> = {}): BuildRequest => ({ projectId: 1, modulePaths: [''], action: 'CLEAN_PACKAGE', customArgs: '', skipTests: true, mavenProfiles: [], ...changes })
// These reach a real shell, so every sample must be harmless even if the quoting were broken.
const awkward = [`it's`, 'a b', '$(echo INJECTED)', '`echo INJECTED`', '; echo INJECTED', '"quoted"', 'a\\b', '*', '&& echo INJECTED', '-n', '~root', '']

describe('Linux shell quoting', () => {
  const shell = ['C:\\Program Files\\Git\\bin\\sh.exe', '/bin/sh'].find(existsSync)
  it.skipIf(!shell)('a real shell gives back exactly the same text', () => {
    // One shell for all samples, because starting one takes long on a busy PC.
    expect(execFileSync(shell!, ['-c', `printf '%s\\0' ${awkward.map(sh).join(' ')}`], { encoding: 'utf8' }).split('\0').slice(0, -1)).toEqual(awkward)
  })
  it('refuses line breaks', () => expect(() => sh('a\necho INJECTED')).toThrow())
  it('accepts normal folders and refuses risky ones', () => {
    expect(remotePath(' /root//acme/ ', 'Folder')).toBe('/root/acme')
    for (const bad of ['relative/path', '/', '//', '/root/../etc', '/root/./x']) expect(() => remotePath(bad, 'Folder')).toThrow()
  })
})

describe('Windows command quoting', () => {
  it.runIf(process.platform === 'win32')('a real .cmd file receives exactly the same arguments', async () => {
    const dir = tempDir()
    writeFiles(dir, { 'my tool/show.js': 'console.log(JSON.stringify(process.argv.slice(2)))', 'my tool/show.cmd': `@echo off\r\n"${process.execPath}" "%~dp0show.js" %*\r\n` })
    const args = ['clean', '-Dname=a b', '-Dx=1&echo INJECTED', 'C:\\Some Folder\\', '-Pa,b', '-Dy=(z)']
    const lines: string[] = []
    const code = await runStreaming(join(dir, 'my tool', 'show.cmd'), args, { cwd: dir, env: process.env, signal: new AbortController().signal, onLine: (line) => lines.push(line) })
    expect(code).toBe(0)
    expect(JSON.parse(lines[0]!)).toEqual(args)
  })
  it('refuses characters that cmd would expand', () => { for (const bad of ['%PATH%', 'a"b', 'a\nb']) expect(() => quoteForCmd(bad)).toThrow() })
  it('splits typed arguments', () => {
    expect(splitArgs('clean  package "-Dname=a b" -U')).toEqual(['clean', 'package', '-Dname=a b', '-U'])
    expect(() => splitArgs('"open')).toThrow()
  })
  it.runIf(process.platform === 'win32')('cancelling stops the whole process tree', async () => {
    const dir = tempDir()
    writeFiles(dir, { 'wait.cmd': `@"${process.execPath}" -e "console.log(process.pid);setTimeout(()=>{},60000)"\r\n` })
    const controller = new AbortController()
    let pid = 0
    await expect(runStreaming(join(dir, 'wait.cmd'), [], { cwd: dir, env: process.env, signal: controller.signal, onLine: (line) => { pid = Number(line); controller.abort() } })).rejects.toThrow('Cancelled')
    expect(pid).toBeGreaterThan(0)
    expect(() => process.kill(pid, 0)).toThrow()
  })
})

describe('Maven commands', () => {
  it('builds the chosen modules together with the modules they need', () =>
    expect(mavenArgs(request({ modulePaths: ['lead-service', 'auth-service'], mavenProfiles: ['globex'] }))).toEqual(['-B', '-ntp', '-Dstyle.color=never', '-Pglobex', '-pl', 'lead-service,auth-service', '-am', 'clean', 'package', '-DskipTests']))
  it('builds everything when the project itself is chosen', () => expect(mavenArgs(request())).not.toContain('-pl'))
  it('does not repeat a skip flag that was typed', () => expect(mavenArgs(request({ action: 'CUSTOM', customArgs: 'clean package -DskipTests=false' })).filter((arg) => arg.includes('skipTests'))).toEqual(['-DskipTests=false']))
  it('knows which actions leave a file', () => {
    expect(producesArtifact(request())).toBe(true)
    expect(producesArtifact(request({ action: 'BUILD' }))).toBe(false)
    expect(producesArtifact(request({ action: 'CUSTOM', customArgs: 'clean verify' }))).toBe(true)
  })
  it('reads progress and explains common failures', () => {
    expect(parseProgress('[INFO] Building Acme Lead Service 1.0.0-SNAPSHOT                     [3/3]')).toMatchObject({ index: 3, total: 3 })
    expect(parseProgress('[INFO] Building jar: D:\\x\\target\\x.jar')).toBeNull()
    expect(hintFor('Failed to delete D:\\x\\target\\x.jar')).toMatch(/in use/)
  })
})

describe('Hiding secrets in logs', () => {
  it('removes known secrets, key=value pairs and URL logins', () => {
    const text = redact('login hunter2! DB_PASSWORD=abc123 token: xyz http://me:pw@host/x {"password":"json-one"} Authorization: Bearer eyJhbGci.abc authorization: Basic bWU6cHc=', ['hunter2!'])
    for (const secret of ['hunter2!', 'abc123', 'xyz', 'me:pw', 'json-one', 'eyJhbGci', 'bWU6cHc']) expect(text).not.toContain(secret)
  })
  it('keeps the message of an exception whose name contains such a word', () => {
    for (const line of ['a.b.BadCredentialsException: Bad credentials', 'TokenExpiredException: JWT expired']) expect(redact(line)).toBe(line)
    expect(redact('userCredentials: abc')).not.toContain('abc')
  })
})
