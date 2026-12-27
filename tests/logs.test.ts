import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { LogUpdate, ServiceLine } from '@shared/types'
import { LineReader, LogWatcher, sourceOf } from '../src/main/core/logs'
import { LoginRefusedError, type SshSession } from '../src/main/core/ssh'
import { composeProfile, tempDir } from './helpers'

const shape = (lines: ServiceLine[]): string[] => lines.map((line) => `${line.entry} ${line.level} ${line.text}`)

describe('Lines that belong together', () => {
  const read = (...texts: string[]): string[] => { const reader = new LineReader(['s3cret-word']); return shape(texts.map((text) => reader.line(text, null))) }

  it('keeps the whole stack trace with its error', () => {
    expect(read(
      '2026-12-27 21:18:52.305 INFO  svc=lead cid=1 Saved', '2026-12-27 21:18:53,001 ERROR [http-1] Could not save', 'java.lang.IllegalStateException: no row',
      '\tat com.x.Lead.save(Lead.java:10)', 'Caused by: java.sql.SQLException: gone', '\t... 40 more', '2026-12-27 21:18:54.000 WARN  slow'
    )).toEqual([
      '1 info 2026-12-27 21:18:52.305 INFO  svc=lead cid=1 Saved', '2 error 2026-12-27 21:18:53,001 ERROR [http-1] Could not save', '2 error java.lang.IllegalStateException: no row',
      '2 error \tat com.x.Lead.save(Lead.java:10)', '2 error Caused by: java.sql.SQLException: gone', '2 error \t... 40 more', '3 warn 2026-12-27 21:18:54.000 WARN  slow'
    ])
  })
  it('finds an error that was printed without a time', () => {
    expect(read('27-Dec-2026 21:18:52.305 INFO [main] ok', 'java.lang.NullPointerException', '\tat a.B.c(B.java:1)', 'Hibernate: select 1').map((line) => line.slice(0, 8))).toEqual(['1 info 2', '2 error ', '2 error ', '3 info H'])
  })
  it('does not take the word error inside a normal message for an error', () => {
    expect(read('2026-12-27T21:18:52.305+05:30  INFO 1 --- [main] ERROR count is 0')[0]).toMatch(/^1 info/)
  })
  it('hides passwords', () => { expect(read('2026-12-27 21:18:52.305 INFO password=abc and s3cret-word').join()).not.toMatch(/abc|s3cret/) })
})

describe('A Docker log', () => {
  const container = (id: string, started: string, restarts = 0, status = 'running'): string => `container ${id} ${started} ${restarts} ${status}`
  const line = (second: number, text = `line ${second}`): string => `2026-12-27T10:00:${String(second).padStart(2, '0')}.000000000Z ${text}`

  it('continues after the last line, without repeating or losing one', () => {
    const source = sourceOf(composeProfile())
    expect(source.command()).toContain('--tail 2000')
    expect(source.read([container('a', '2026-12-27T09:00:00Z'), line(1), line(2)].join('\n')).map((item) => item.text)).toEqual(['line 1', 'line 2'])
    expect(source.command()).toContain('--since 2026-12-27T10:00:02.000000000Z')
    // Docker gives the last known line again.
    expect(source.read([container('a', '2026-12-27T09:00:00Z'), line(2), line(3)].join('\n')).map((item) => item.text)).toEqual(['line 3'])
    expect(source.read(container('a', '2026-12-27T09:00:00Z'))).toEqual([])
    expect(source.problem).toBeNull()
  })
  it('says when a new container took over, and keeps the numbers of the lines going', () => {
    const source = sourceOf(composeProfile())
    source.read([container('a', '2026-12-27T09:00:00Z'), line(1)].join('\n'))
    const next = source.read([container('b', '2026-12-27T10:00:05Z'), line(6), line(7)].join('\n'))
    expect(next.map((item) => [item.seq, item.level])).toEqual([[2, 'mark'], [3, 'info'], [4, 'info']])
    expect(next[0]!.text).toMatch(/new container/)
  })
  it('puts a crash and restart of the same container in its place', () => {
    const source = sourceOf(composeProfile())
    source.read([container('a', '2026-12-27T09:00:00Z'), line(1)].join('\n'))
    const next = source.read([container('a', '2026-12-27T10:00:05Z', 3, 'restarting'), line(1), line(4, 'dying'), line(6, 'starting')].join('\n'))
    expect(next.map((item) => item.text)).toEqual(['dying', 'The service restarted. Docker has restarted it 3 times', 'starting'])
    expect(source.problem).toMatch(/keeps restarting/)
  })
  it('says so when lines had to be left out', () => {
    const source = sourceOf(composeProfile())
    source.read([container('a', '2026-12-27T09:00:00Z'), line(1)].join('\n'))
    expect(source.read([container('a', '2026-12-27T09:00:00Z'), 'rest of a cut line', line(9)].join('\n')).map((item) => item.level)).toEqual(['mark', 'info'])
  })
  it('reports a missing container, a stopped one and a Docker error', () => {
    const source = sourceOf(composeProfile())
    expect(source.read('none')).toEqual([])
    expect(source.problem).toMatch(/no container/)
    source.read(container('a', '2026-12-27T09:00:00Z', 0, 'exited'))
    expect(source.problem).toMatch(/not running/)
    expect(() => source.read('failed Cannot connect to the Docker daemon')).toThrow(/Cannot connect to the Docker daemon/)
  })
})

describe('A log file, read by a real shell', () => {
  it('reads the end once, then only what is new, also after the file was replaced', () => {
    const home = tempDir().replace(/\\/g, '/')
    mkdirSync(join(home, 'logs'))
    const file = join(home, 'logs', 'catalina.out')
    const source = sourceOf(composeProfile({ deploymentType: 'TOMCAT', remoteDirectory: `${home}/webapps`, remoteFileName: 'a.war' }))
    const look = (): string[] => source.read(execFileSync('sh', ['-c', `(${source.command()}\n)`], { encoding: 'utf8' })).map((line) => line.text)

    expect(look()).toEqual([])
    expect(source.problem).toMatch(/does not exist/)
    const old = Array.from({ length: 9_000 }, (_, index) => `2026-12-27 10:00:00.000 INFO old line number ${index} ${'x'.repeat(20)}`)
    writeFileSync(file, `${old.join('\n')}\n`)
    const first = look()
    expect(source.problem).toBeNull()
    expect(first.at(-1)).toBe(old.at(-1))
    expect(first.length).toBeLessThan(9_000)
    expect(first).toEqual(old.slice(-first.length))

    expect(look()).toEqual([])
    appendFileSync(file, 'one\ntwo\nhalf a li')
    expect(look()).toEqual(['one', 'two'])
    appendFileSync(file, 'ne\n')
    expect(look()).toEqual(['half a line'])

    appendFileSync(file, `${'y'.repeat(99)}\n`.repeat(5_000))
    expect(look()[0]).toMatch(/grew too fast/)
    writeFileSync(file, 'emptied\n')
    expect(look()).toEqual(['The server started a new log file', 'emptied'])
    renameSync(file, `${file}.1`)
    writeFileSync(file, 'a new file that is longer than the one before\n')
    expect(look()).toEqual(['The server started a new log file', 'a new file that is longer than the one before'])
  }, 30_000)
})

describe('Which logs are open', () => {
  const watcher = (connect: () => Promise<SshSession>): { watcher: LogWatcher; updates: LogUpdate[] } => {
    const updates: LogUpdate[] = []
    return { updates, watcher: new LogWatcher({ profile: (id) => composeProfile({ id, name: `service ${id}` }), connect, secrets: () => [], emit: (update) => updates.push(update) }) }
  }
  it('opens each service once and at most six', () => {
    const { watcher: logs, updates } = watcher(() => new Promise(() => undefined))
    logs.set([1, 2, 2])
    expect(updates.at(-1)!.logs.map((log) => log.name)).toEqual(['service 1', 'service 2'])
    expect(() => logs.set([1, 2, 3, 4, 5, 6, 7])).toThrow(/Up to 6/)
    expect(updates).toHaveLength(1)
    logs.set([])
    expect(updates.at(-1)!.logs).toEqual([])
  })
  it('stops after a refused login, because more tries can lock the account', async () => {
    const connect = vi.fn(() => Promise.reject(new LoginRefusedError('The server refused the login.')))
    const { watcher: logs, updates } = watcher(connect)
    logs.set([1])
    await vi.waitFor(() => expect(updates.at(-1)!.logs[0]!.state).toBe('STOPPED'))
    expect(connect).toHaveBeenCalledTimes(1)
  })
  it('refuses a service that runs with its own commands', () => { expect(() => sourceOf(composeProfile({ deploymentType: 'CUSTOM' }))).toThrow(/does not know where its log is/) })
})
