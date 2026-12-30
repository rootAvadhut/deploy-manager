import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { Holder, LogLine, RunState, UpdateState } from '@shared/types'
import { api, on, textOf } from './client'

/** Loads data, and keeps showing the last result while it reloads. */
export function useData<T>(load: () => Promise<T>, deps: unknown[] = []): { data: T | null; error: string | null; reload: () => Promise<void>; loading: boolean } {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true })
  const latest = useRef(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reload = useCallback(async () => {
    const turn = ++latest.current
    setState((current) => ({ ...current, loading: true }))
    try {
      const data = await load()
      if (turn === latest.current) setState({ data, error: null, loading: false })
    } catch (error) {
      if (turn === latest.current) setState((current) => ({ ...current, error: textOf(error), loading: false }))
    }
  }, deps)
  useEffect(() => { void reload() }, [reload])
  return { ...state, reload }
}

interface Runs { runs: RunState[]; lines(runId: string): LogLine[]; finished: number }
const RunsContext = createContext<Runs>({ runs: [], lines: () => [], finished: 0 })
export const useRuns = (): Runs => useContext(RunsContext)

export function RunsProvider({ children }: { children: ReactNode }): ReactNode {
  const [runs, setRuns] = useState<RunState[]>([])
  const [, redraw] = useState(0)
  const [finished, setFinished] = useState(0)
  const logs = useRef(new Map<string, LogLine[]>())

  useEffect(() => {
    const add = (lines: LogLine[]): void => {
      const first = lines[0]
      if (!first) return
      const known = logs.current.get(first.runId) ?? []
      const last = known.at(-1)?.seq ?? 0
      // The first load and live events can overlap, so lines are matched by number.
      const merged = first.seq > last ? [...known, ...lines] : [...new Map([...known, ...lines].map((line) => [line.seq, line])).values()].sort((a, b) => a.seq - b.seq)
      logs.current.set(first.runId, merged.slice(-6000))
      redraw((n) => n + 1)
    }
    const put = (run: RunState): void => {
      setRuns((current) => (current.some((item) => item.id === run.id) ? current.map((item) => (item.id === run.id ? run : item)) : [run, ...current]))
      if (run.finishedAt) setFinished((n) => n + 1)
    }
    const stop = [on('run:state', put), on('run:log', add)]
    void api.runsList().then((list) => {
      setRuns((current) => [...current, ...list.filter((run) => !current.some((item) => item.id === run.id))])
      list.forEach((run) => void api.runsLog(run.id).then(add))
    })
    return () => stop.forEach((off) => off())
  }, [])

  const lines = useCallback((runId: string) => logs.current.get(runId) ?? [], [])
  return <RunsContext.Provider value={{ runs, lines, finished }}>{children}</RunsContext.Provider>
}

const LOOK_MS = 5_000
const LOOK_AFTER_PROBLEM_MS = 30_000
export interface Others {
  /** Who is changing which service now, by profile. */
  holders: Record<number, Holder>
  /** Who has just finished with a service while it was on the screen. */
  finished: Record<number, string>
  problem: string | null
  lookAgain(): void
}
const NOBODY: Omit<Others, 'lookAgain'> = { holders: {}, finished: {}, problem: null }
/** Keeps looking who else is changing these services, as long as they are on the screen. The server refuses a second person in any case. */
export function useOthers(profileIds: number[]): Others {
  const [others, setOthers] = useState(NOBODY)
  const [turn, setTurn] = useState(0)
  const key = profileIds.join()
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let open = true
    setOthers(NOBODY)
    const look = async (): Promise<void> => {
      let next: number | null = LOOK_MS
      if (!document.hidden) {
        const { holders, problem, retry } = await api.profilesHolders(profileIds).catch((error: unknown) => ({ holders: {}, problem: textOf(error), retry: false }))
        if (!open) return
        setOthers((before) => {
          // Without an answer from the server nobody can say who is finished.
          if (problem) return { ...before, holders, problem }
          const finished = { ...before.finished }
          for (const [id, { who }] of Object.entries(before.holders)) finished[Number(id)] = who
          for (const id of Object.keys(holders)) delete finished[Number(id)]
          return { holders, finished, problem }
        })
        if (problem) next = retry ? LOOK_AFTER_PROBLEM_MS : null
      }
      if (next !== null) timer = setTimeout(() => void look(), next)
    }
    if (profileIds.length > 0) void look()
    return () => { open = false; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, turn])
  return { ...others, lookAgain: () => setTurn((n) => n + 1) }
}

/** The version of this app, and a newer one when there is one. */
export function useUpdate(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null)
  useEffect(() => {
    const stop = on('app:update', setState)
    void api.updateGet().then((first) => setState((current) => current ?? first))
    return stop
  }, [])
  return state
}

export type Page = 'dashboard' | 'projects' | 'build' | 'received' | 'servers' | 'profiles' | 'logs' | 'history' | 'settings' | 'help'
/** `fileId` is a received file. On the profiles page it means that this file still needs a place to go. */
export interface Target { /** Services whose logs should be opened. */ profileIds?: number[]; projectId?: number; modulePath?: string; profileId?: number; runId?: string; deploymentId?: number; fileId?: number }
interface Shell { go(page: Page, target?: Target): void; notify(text: string, kind?: 'good' | 'bad'): void; clearErrors(): void }
export const ShellContext = createContext<Shell>({ go: () => undefined, notify: () => undefined, clearErrors: () => undefined })
export const useShell = (): Shell => useContext(ShellContext)

/** Wraps a button action: blocks double clicks and shows any error. */
export function useAction(): [busy: boolean, run: (action: () => Promise<unknown>) => Promise<boolean>] {
  const { notify, clearErrors } = useShell()
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const run = useCallback(async (action: () => Promise<unknown>) => {
    if (active.current) return false
    active.current = true
    setBusy(true)
    clearErrors()
    try { await action(); return true }
    catch (error) { notify(textOf(error), 'bad'); return false }
    finally { active.current = false; setBusy(false) }
  }, [notify, clearErrors])
  return [busy, run]
}
