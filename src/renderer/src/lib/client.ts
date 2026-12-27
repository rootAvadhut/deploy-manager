import type { Api, EventMap, Project } from '@shared/types'
import { API_METHODS } from '@shared/types'

type Reply = { ok: true; value: unknown } | { ok: false; message: string; hint: string | null }
interface Bridge {
  api: Record<string, (...args: unknown[]) => Promise<Reply>>
  on(event: string, listener: (payload: never) => void): () => void
}
const bridge = (window as unknown as { deployManager: Bridge }).deployManager

export class ApiError extends Error {
  constructor(message: string, readonly hint: string | null) { super(message) }
}

export const api = Object.fromEntries(API_METHODS.map((method) => [method, async (...args: unknown[]) => {
  const reply = await bridge.api[method]!(...args)
  if (!reply.ok) throw new ApiError(reply.message, reply.hint)
  return reply.value
}])) as unknown as Api

export const on = <K extends keyof EventMap>(event: K, listener: (payload: EventMap[K]) => void): (() => void) => bridge.on(event, listener as (payload: never) => void)

export const textOf = (error: unknown): string => (error instanceof ApiError ? [error.message, error.hint].filter(Boolean).join(' ') : error instanceof Error ? error.message : String(error))

const unbroken = (text: string): string => text.replace(/ /g, '\u00a0')
export const when = (iso: string): string => unbroken(new Date(iso).toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }))
export const clock = (iso: string): string => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
/** The folder is added when two clones have the same name. */
export const cloneName = (project: Project, all: Project[]): string => (all.some((other) => other.id !== project.id && other.name === project.name) ? `${project.name}, ${project.path}` : project.name)
export const duration = (ms: number | null): string => (ms === null ? '' : ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.floor(ms / 60_000)}m\u00a0${Math.round((ms % 60_000) / 1000)}s`)
export const megabytes = (bytes: number | null): string => (bytes === null ? '' : `${(bytes / 1048576).toFixed(1)} MB`)
