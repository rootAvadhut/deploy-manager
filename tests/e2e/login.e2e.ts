import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ServerInput } from '@shared/types'
import { createServerKey } from '../../src/main/core/serverKey'
import { SshSession } from '../../src/main/core/ssh'
import { openDatabase } from '../../src/main/db/database'
import { Store } from '../../src/main/db/store'
import { tempDir } from '../helpers'
import { apps, asRoot, password, serverInput, trusted } from './bench'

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
    const server = await trusted(newStore(), serverInput(key('locked-key')), password)
    for (const secret of ['wrong', null]) await expect(SshSession.connect(server, secret)).rejects.toThrow('The private key needs its passphrase, or the passphrase is wrong.')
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

describe('A new key after a login with a password', () => {
  const keysOf = (user: string): string => asRoot(`cat ~${user}/.ssh/authorized_keys 2>/dev/null || true`)
  const rightsOf = (user: string): string => asRoot(`stat -c '%U %a' ~${user}/.ssh ~${user}/.ssh/authorized_keys 2>/dev/null || true`)

  it('is added for this user, also with sudo, and then logs in without the password', async () => {
    const store = newStore()
    const folder = join(tempDir(), 'keys')
    // The file of root ends without a line break, so a careless new line would break the last key.
    asRoot(`printf %s "$(cat /root/.ssh/authorized_keys)" > /root/.ssh/authorized_keys`)
    for (const [index, change] of [{ username: 'root' }, { username: 'plain' }, { username: 'deployer', useSudo: true }].entries()) {
      const before = [keysOf('root'), keysOf(change.username), rightsOf(change.username)]
      const server = await trusted(store, serverInput({ name: change.username, ...change }), password)
      const { path, passphrase } = await createServerKey(server, password, folder)
      const ssh = await SshSession.connect({ ...server, authMethod: 'KEY', privateKeyPath: path }, passphrase)
      expect(await ssh.must('id -un', 'Could not run a command').finally(() => ssh.close())).toBe(change.useSudo ? 'root' : change.username)

      expect(keysOf(change.username).startsWith(before[1]!), 'the keys of other people are still there').toBe(true)
      expect(keysOf(change.username).split('\n').filter((line) => line.includes(' deploy-manager '))).toHaveLength(1)
      if (change.username !== 'root') expect(keysOf('root'), 'root gets no key').toBe(before[0])
      expect(rightsOf(change.username), 'only a new file gets its rights from the app').toBe(before[2] || 'plain 700\nplain 600')
      expect(readFileSync(path, 'utf8')).not.toContain(passphrase)
      expect(readdirSync(folder)).toHaveLength(index + 1)
    }
    expect(await login(key('key'), null), 'the last old key still works').toBe('root')
    expect(await login(key('locked-key'), password)).toBe('root')
  })

  it('works for several people at the same moment', async () => {
    asRoot('rm -rf ~plain/.ssh')
    const made = await Promise.all([1, 2, 3, 4, 5].map(async () => {
      const server = await trusted(newStore(), serverInput({ username: 'plain' }), password)
      return { server, ...(await createServerKey(server, password, join(tempDir(), 'keys'))) }
    }))
    expect(keysOf('plain').trim().split('\n')).toHaveLength(5)
    expect(rightsOf('plain')).toBe('plain 700\nplain 600')
    for (const { server, path, passphrase } of made) {
      const ssh = await SshSession.connect({ ...server, authMethod: 'KEY', privateKeyPath: path }, passphrase)
      expect(await ssh.must('id -un', 'Could not run a command').finally(() => ssh.close())).toBe('plain')
    }
  })

  it('is not made when the server takes no keys, and nothing is left behind', async () => {
    const folder = join(tempDir(), 'keys')
    const before = keysOf('root')
    const server = await trusted(newStore(), serverInput({ port: 2223 }), password)
    await expect(createServerKey(server, password, folder)).rejects.toThrow('No key was created, so the password stays in use. This server does not accept SSH keys.')
    expect(keysOf('root')).toBe(before)
  })

  it('is not kept when the server ignores it', async () => {
    const folder = join(tempDir(), 'keys')
    const server = await trusted(newStore(), serverInput({ username: 'plain' }), password)
    // A folder that everybody may write to makes the SSH server ignore the keys in it.
    asRoot('chmod 777 ~plain/.ssh')
    try { await expect(createServerKey(server, password, folder)).rejects.toThrow('The key was added, but the server does not accept it: The server does not know this key.') }
    finally { asRoot('chmod 700 ~plain/.ssh') }
    expect(readdirSync(folder)).toEqual([])
  })
})
