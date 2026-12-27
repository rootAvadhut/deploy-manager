import { UserError } from './errors'

/** Quotes one value for a POSIX shell. Everything sent to a server goes through this. */
export function sh(value: string): string {
  if (/[\0\r\n]/.test(value)) throw new UserError('A server value contains a line break, which is not allowed.')
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

export const shJoin = (...args: string[]): string => args.map(sh).join(' ')

/** An absolute, normal Linux path. Refuses "..", so a typo cannot reach another client's folder. */
export function remotePath(value: string, label: string): string {
  const path = value.trim().replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1')
  if (!path.startsWith('/')) throw new UserError(`${label} must be a full path starting with "/".`)
  if (path.split('/').some((part) => part === '..' || part === '.')) throw new UserError(`${label} must not contain "." or ".." parts.`)
  if (path === '/') throw new UserError(`${label} cannot be the root folder.`)
  return path
}
