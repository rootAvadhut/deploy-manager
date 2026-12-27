import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { LogState, ServiceLine } from '@shared/types'
import { api, on } from './client'

const KEEP_LINES = 10_000

/** What the Logs page shows. Kept here, so it is still the same after a visit to another page. */
export interface LogView { main: number | null; beside: number | null; find: string; errors: boolean }
interface Logs {
  logs: LogState[]
  lines(profileId: number): ServiceLine[]
  /** Errors that arrived while this log was not on the screen. */
  unseen(profileId: number): number
  open(profileIds: number[]): Promise<void>
  /** These logs are on the screen now. */
  look(profileIds: number[]): void
  view: LogView
  setView(change: Partial<LogView>): void
}
const LogsContext = createContext<Logs>(null as unknown as Logs)
export const useLogs = (): Logs => useContext(LogsContext)

const errorsIn = (lines: ServiceLine[]): number => new Set(lines.filter((line) => line.level === 'error').map((line) => line.entry)).size

export function LogsProvider({ children }: { children: ReactNode }): ReactNode {
  const [logs, setLogs] = useState<LogState[]>([])
  const [view, change] = useState<LogView>({ main: null, beside: null, find: '', errors: false })
  const lines = useRef(new Map<number, ServiceLine[]>())
  const unseen = useRef(new Map<number, number>())
  const looking = useRef<number[]>([])

  useEffect(() => {
    const stop = on('logs:update', (update) => {
      const open = new Set(update.logs.map((log) => log.profileId))
      for (const id of [...lines.current.keys()]) if (!open.has(id)) { lines.current.delete(id); unseen.current.delete(id) }
      for (const [key, added] of Object.entries(update.lines)) {
        const id = Number(key)
        const known = lines.current.get(id)
        lines.current.set(id, [...(known ?? []), ...added].slice(-KEEP_LINES))
        // The first lines are history. Only what comes later is news.
        if (known && !looking.current.includes(id)) unseen.current.set(id, (unseen.current.get(id) ?? 0) + errorsIn(added))
      }
      // An empty log was read too, so its first line later on is news.
      for (const log of update.logs) if (log.checkedAt && !lines.current.has(log.profileId)) lines.current.set(log.profileId, [])
      setLogs(update.logs)
    })
    // After a reload of this window the main process may still follow logs that nobody sees.
    void api.logsSet([])
    return stop
  }, [])

  const look = useCallback((profileIds: number[]) => { looking.current = profileIds; profileIds.forEach((id) => unseen.current.delete(id)) }, [])
  const setView = useCallback((next: Partial<LogView>) => change((current) => ({ ...current, ...next })), [])
  const value = useMemo<Logs>(() => ({
    logs, view, setView, look, open: (profileIds) => api.logsSet(profileIds), lines: (id) => lines.current.get(id) ?? [], unseen: (id) => unseen.current.get(id) ?? 0
  }), [logs, view, setView, look])
  return <LogsContext.Provider value={value}>{children}</LogsContext.Provider>
}
