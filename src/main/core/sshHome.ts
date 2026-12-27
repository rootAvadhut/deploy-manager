import { createHmac } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fingerprintOf } from './ssh'

const folder = (): string => join(homedir(), '.ssh')

/** The key that the normal `ssh` command would use, so nobody has to set up a second one. */
export const defaultKeyPath = (): string | null => ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((name) => join(folder(), name)).find(existsSync) ?? null

/** Fingerprints stored for one address in a known_hosts file. */
export function knownFingerprints(knownHosts: string, host: string, port: number): string[] {
  const name = port === 22 ? host : `[${host}]:${port}`
  const matches = (field: string): boolean => {
    const hashed = /^\|1\|([^|]+)\|(.+)$/.exec(field)
    return hashed ? createHmac('sha1', Buffer.from(hashed[1]!, 'base64')).update(name).digest('base64') === hashed[2] : field.split(',').includes(name)
  }
  const trusted = new Set<string>()
  const revoked = new Set<string>()
  for (const line of knownHosts.split(/\r?\n/)) {
    const words = line.trim().split(/\s+/)
    const marker = words[0]?.startsWith('@') ? words.shift()! : null
    const [names, , key] = words
    if (!names || !key || names.startsWith('#') || !matches(names)) continue
    if (marker === null) trusted.add(fingerprintOf(Buffer.from(key, 'base64')))
    else if (marker === '@revoked') revoked.add(fingerprintOf(Buffer.from(key, 'base64')))
  }
  return [...trusted].filter((print) => !revoked.has(print))
}

/** True when this Windows user already accepted exactly this server identity with the normal `ssh` command. */
export function alreadyKnown(host: string, port: number, fingerprint: string): boolean {
  const file = join(folder(), 'known_hosts')
  return existsSync(file) && knownFingerprints(readFileSync(file, 'utf8'), host, port).includes(fingerprint)
}
