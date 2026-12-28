import { hostname, userInfo } from 'node:os'

/** Who uses this app, as other people see it on the server. */
export const person = (): string => `${userInfo().username}@${hostname()}`.replace(/[^\w .@-]/g, '_')
