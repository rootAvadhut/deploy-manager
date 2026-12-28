import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ServerInput } from '@shared/types'
import { SshSession } from '../../src/main/core/ssh'
import { openDatabase } from '../../src/main/db/database'
import { Store } from '../../src/main/db/store'
import { tempDir } from '../helpers'
import { apps, password, serverInput, trusted } from './bench'

const newStore = (): Store => new Store(openDatabase(join(tempDir(), 'test.db')))
async function login(changes: Partial<ServerInput>, secret: string | null): Promise<string> {
  const server = await trusted(newStore(), serverInput(changes), secret)
  const ssh = await SshSession.connect(server, secret)
  try { return await ssh.must('id -un', 'Could not run a command') } finally { ssh.close() }
}
const key = (name: string): Partial<ServerInput> => ({ authMethod: 'KEY', privateKeyPath: join(apps, name) })

describe('Login on a real SSH server', () => {
  it('accepts the right password', async () => expect(await login({}, password)).toBe('root'))
  it('accepts the password when the server asks for it like a question', async () => expect(await login({ port: 2223 }, password)).toBe('root'))
  it('refuses a wrong password and does not repeat it', async () => {
    for (const port of [2222, 2223]) {
      const error: Error = await login({ port }, 'wrong-Password-1').then(() => { throw new Error('logged in') }, (reason: Error) => reason)
      expect(error.message).toBe('The server refused the login.')
    }
  })
  it('accepts a key', async () => expect(await login(key('key'), null)).toBe('root'))
  it('accepts a key with a passphrase', async () => expect(await login(key('locked-key'), password)).toBe('root'))
  it('says that the passphrase is wrong or missing', async () => {
    for (const secret of ['wrong', null]) await expect(login(key('locked-key'), secret)).rejects.toThrow('The private key needs its passphrase, or the passphrase is wrong.')
  })
  it('says that the server does not know the key', async () => expect(login(key('unknown-key'), null)).rejects.toThrow('The server does not know this key.'))
  it('says that the server takes no keys', async () => expect(login({ ...key('key'), port: 2223 }, null)).rejects.toThrow('This server does not accept SSH keys.'))
  it('refuses a server whose identity changed', async () => {
    const store = newStore()
    const server = store.trustServer((await trusted(store, serverInput(), password)).id, `SHA256:${'A'.repeat(43)}`)
    await expect(SshSession.connect(server, password)).rejects.toThrow('The server identity has CHANGED')
  })
  it('works as root through sudo, and says when sudo is not allowed', async () => {
    expect(await login({ username: 'deployer', useSudo: true }, password)).toBe('root')
    expect(await login({ username: 'deployer' }, password)).toBe('deployer')
    await expect(login({ username: 'plain', useSudo: true }, password)).rejects.toMatchObject({ hint: expect.stringContaining('passwordless sudo') })
  })
  it('uploads a file after a login with a password', async () => {
    const ssh = await SshSession.connect(await trusted(newStore(), serverInput(), password), password)
    const file = join(tempDir(), 'file.bin')
    writeFileSync(file, Buffer.alloc(3_000_000, 7))
    try {
      await ssh.upload(file, '/root/uploaded.bin', new AbortController().signal, () => undefined)
      expect(await ssh.must('stat -c %s /root/uploaded.bin', 'Could not read the file')).toBe('3000000')
    } finally { ssh.close() }
  })
})
