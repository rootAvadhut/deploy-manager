/** An error whose message is written for the user. */
export class UserError extends Error {
  constructor(message: string, readonly hint: string | null = null) {
    super(message)
    this.name = 'UserError'
  }
}

export class CancelledError extends UserError {
  constructor(message = 'Cancelled by you.') {
    super(message)
    this.name = 'CancelledError'
  }
}

/** For everything that goes wrong before the server is changed. */
export function untouched(error: unknown): UserError {
  const message = `The live site was not touched. ${messageOf(error)}`
  return error instanceof CancelledError ? new CancelledError(message) : new UserError(message, error instanceof UserError ? error.hint : null)
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
