import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Server } from '@shared/types'
import { type HostKeyError, SshSession } from '../../src/main/core/ssh'

/** github.com is a real server that accepts only keys. Nobody is logged in here, and no account is touched. */
const github = { id: 1, name: 'github', host: 'github.com', port: 22, username: 'git', environment: 'DEVELOPMENT', useSudo: false, defaultDirectory: null, privateKeyPath: null, hostFingerprint: null } as unknown as Server
const refusal = (server: Partial<Server>, secret: string | null): Promise<Error> => SshSession.connect({ ...github, ...server }, secret).then(() => { throw new Error('This must not log in') }, (error: Error) => error)

describe('Login without a usable key (real server)', () => {
  const folder = mkdtempSync(join(tmpdir(), 'deploy-manager-key-'))
  const key = join(folder, 'new_key')
  let hostFingerprint: string
  beforeAll(async () => {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key])
    hostFingerprint = (await refusal({ authMethod: 'PASSWORD' }, 'not a real password') as HostKeyError).fingerprint
  })
  afterAll(() => rmSync(folder, { recursive: true }))

  it('does not send a password to a server that takes only keys', async () => {
    expect((await refusal({ authMethod: 'PASSWORD', hostFingerprint }, 'not a real password')).message).toMatch(/accepts only SSH keys, so the password was not sent/)
  })
  it('says that the server does not know a new key', async () => {
    expect((await refusal({ authMethod: 'KEY', privateKeyPath: key, hostFingerprint }, null)).message).toBe('The server does not know this key.')
  })
})
