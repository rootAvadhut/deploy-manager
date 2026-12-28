import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { utils } from 'ssh2'
import type { Server } from '@shared/types'
import { messageOf, UserError } from './errors'
import { person } from './person'
import { sh } from './shell'
import { SshSession } from './ssh'

/**
 * Adds one line at the end and never rewrites the file, so nobody else can lose their login.
 * Several people can do this at the same moment, so nothing here may empty the file. What is new gets its rights at once: umask alone is not enough, because a default ACL on the home folder overrides it.
 */
export const addKeyCommand = (publicKey: string): string => [
  'umask 077; D=~/.ssh; F=$D/authorized_keys; { [ -d "$D" ] || { mkdir "$D" 2>/dev/null && chmod 700 "$D"; } || [ -d "$D" ]; }',
  '{ [ -e "$F" ] || { : >> "$F" && chmod 600 "$F"; }; }',
  '{ [ ! -s "$F" ] || [ -z "$(tail -c 1 "$F")" ] || echo >> "$F"; }',
  `printf '%s\\n' ${sh(publicKey)} >> "$F"`,
  '{ restorecon -F "$D" "$F" 2>/dev/null || true; }'
].join(' && ')

/**
 * Makes a key for one server, adds it there with the password, and proves that it works.
 * The key file is encrypted. Its random passphrase is returned, so that Windows can keep it like a password.
 */
export async function createServerKey(server: Server, password: string, folder: string): Promise<{ path: string; passphrase: string }> {
  const passphrase = randomBytes(24).toString('base64url')
  const comment = `deploy-manager ${person()}`
  const path = join(folder, `server-${server.id}-${randomBytes(4).toString('hex')}`)
  try {
    // With sudo the key would go to root instead of this user.
    const ssh = await SshSession.connect({ ...server, useSudo: false }, password)
    try {
      if (!ssh.acceptsKeys) throw new UserError('This server does not accept SSH keys.')
      const pair = utils.generateKeyPairSync('ed25519', { comment, passphrase, cipher: 'aes256-ctr', rounds: 16 })
      await mkdir(folder, { recursive: true })
      await writeFile(path, pair.private, { mode: 0o600, flag: 'wx' })
      await ssh.must(addKeyCommand(pair.public), 'The key could not be added on the server')
    } finally { ssh.close() }
    const proof = await SshSession.connect({ ...server, authMethod: 'KEY', privateKeyPath: path }, passphrase)
      .catch((error: unknown) => { throw new UserError(`The key was added, but the server does not accept it: ${messageOf(error)}`) })
    proof.close()
    return { path, passphrase }
  } catch (error) {
    await rm(path, { force: true })
    throw new UserError(`No key was created, so the password stays in use. ${messageOf(error)}`, error instanceof UserError ? error.hint : null)
  }
}
