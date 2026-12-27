import { safeStorage } from 'electron'
import { UserError } from './core/errors'

/** Encrypts with Windows DPAPI: only this Windows user on this PC can read the value back. */
export function encryptSecret(value: string): Buffer {
  if (!safeStorage.isEncryptionAvailable()) throw new UserError('Windows secure storage is not available, so the password was not saved.')
  return safeStorage.encryptString(value)
}

export function decryptSecret(value: Buffer): string {
  try { return safeStorage.decryptString(value) }
  catch { throw new UserError('The saved password cannot be read on this PC or Windows account.', 'Edit the server and enter the password again.') }
}
