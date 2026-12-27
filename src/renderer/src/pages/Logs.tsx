import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Columns2, Copy, X } from 'lucide-react'
import { MAX_OPEN_LOGS, type DeploymentProfile, type LogState, type ServiceLine } from '@shared/types'
import { api, clock, when } from '../lib/client'
import { useAction, useData, useShell, type Target } from '../lib/hooks'
import { useLogs } from '../lib/logs'
import { Button, Dialog, Empty, EnvironmentTag, PageHeader, Problem, Waiting } from '../components/ui'

const STEP = 1500
/** In the list of errors a longer stack trace shows only its beginning and its causes. */
const FOLD = 12
const count = (number: number, one: string, many = `${one}s`): string => `${number.toLocaleString()} ${number === 1 ? one : many}`

interface Entry { id: number; level: ServiceLine['level']; lines: ServiceLine[] }
function entriesOf(lines: ServiceLine[]): Entry[] {
  const entries: Entry[] = []
  for (const line of lines) {
    const last = entries.at(-1)
    if (last?.id === line.entry) last.lines.push(line)
    else entries.push({ id: line.entry, level: line.level, lines: [line] })
  }
  return entries
}
const textOf = (entries: Entry[]): string => entries.flatMap((entry) => entry.lines.map((line) => (line.level === 'mark' ? `---- ${markText(line)} ----` : line.text))).join('\n')
const markText = (line: ServiceLine): string => `${line.text}${line.at ? `, ${when(line.at)}` : ''}`

export function Logs({ target }: { target: Target }): ReactNode {
  const { logs, view, setView, look, open, lines, unseen } = useLogs()
  const { data, error } = useData(async () => (await api.profilesList()).filter((profile) => profile.deploymentType !== 'CUSTOM'))
  const [wanted, setWanted] = useState<number[] | null>(null)
  const [, act] = useAction()
  const { go } = useShell()

  const ids = logs.map((log) => log.profileId)
  const main = logs.find((log) => log.profileId === view.main) ?? logs[0]
  const beside = view.beside === null ? undefined : logs.find((log) => log.profileId === view.beside && log !== main) ?? logs.find((log) => log !== main)

  // A log button on another page brings one or more services along.
  useEffect(() => {
    const asked = target.profileIds ?? []
    if (asked.length === 0) return
    const all = [...new Set([...ids, ...asked])]
    if (all.length > MAX_OPEN_LOGS) return setWanted(asked)
    setView({ main: asked[0]! })
    if (all.length > ids.length) void act(() => open(all))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const shown = [main?.profileId, beside?.profileId].filter((id) => id !== undefined)
  useEffect(() => { look(shown); return () => look([]) }, [shown.join(), look])

  const find = view.find.trim().toLowerCase()
  const show = (id: number): void => setView(id === beside?.profileId ? { main: id, beside: main!.profileId } : { main: id })
  const close = (id: number): void => {
    const next = logs[ids.indexOf(id) + 1] ?? logs[ids.indexOf(id) - 1]
    if (id === main?.profileId) setView({ main: beside?.profileId ?? next?.profileId ?? null })
    if (id === beside?.profileId || logs.length <= 2) setView({ beside: null })
    void act(() => open(ids.filter((other) => other !== id)))
  }
  const retry = (id: number): void => void act(async () => { await open(ids.filter((other) => other !== id)); await open(ids); setView({ main: id }) })

  if (!data) return <Waiting error={error} />
  return <>
    <PageHeader title="Logs">{data.length > 0 && <Button look="primary" onClick={() => setWanted([])}>{logs.length === 0 ? 'Open logs' : 'Choose logs'}</Button>}</PageHeader>
    <Problem text={error} />
    {logs.length === 0 && (data.length === 0
      ? <Empty title="No services yet" action={<Button look="primary" onClick={() => go('profiles')}>Deployment Profiles</Button>}>Every service with a deployment profile can show its log here.</Empty>
      : <Empty title="No log is open">Open up to {MAX_OPEN_LOGS} services at a time. Each one gets its own tab and updates by itself.</Empty>)}
    {main && <>
      <div className="log-bar">
        <div className="log-tabs" role="tablist" aria-label="Open logs">
          {logs.map((log) => {
            const found = find ? entriesOf(lines(log.profileId)).filter((entry) => matches(entry, find)).length : 0
            const news = unseen(log.profileId)
            return (
              <div key={log.profileId} className={`log-tab ${shown.includes(log.profileId) ? 'on' : ''}`}>
                <button type="button" role="tab" aria-selected={log === main} onClick={() => show(log.profileId)}>
                  <span className={`dot ${log.state === 'CONNECTING' ? '' : log.state === 'LIVE' && !log.problem ? 'good' : 'bad'}`} aria-hidden="true" />{log.name}
                  {find ? <span className="badge">{found.toLocaleString()} found</span> : news > 0 && <span className="badge bad">{count(news, 'new error')}</span>}
                </button>
                <button type="button" className="icon" aria-label={`Close the log of ${log.name}`} onClick={() => close(log.profileId)}><X size={14} /></button>
              </div>
            )
          })}
        </div>
        <div className="log-tools">
          <input type="search" placeholder="Find in all open logs" aria-label="Find in all open logs" value={view.find} onChange={(event) => setView({ find: event.target.value })} />
          <label className="check"><input type="checkbox" checked={view.errors} onChange={(event) => setView({ errors: event.target.checked })} /><span>Errors only</span></label>
          <span className="spacer" />
          <Button look="quiet" aria-pressed={!!beside} disabled={logs.length < 2} title={logs.length < 2 ? 'Open a second log first' : undefined}
            onClick={() => setView({ beside: beside ? null : logs.find((log) => log !== main)!.profileId })}><Columns2 size={15} /> {beside ? 'Show one' : 'Side by side'}</Button>
        </div>
      </div>
      <div className="logs">
        <LogPane key={main.profileId} log={main} lines={lines(main.profileId)} find={find} errors={view.errors} onRetry={() => retry(main.profileId)} />
        {beside && <LogPane key={beside.profileId} log={beside} lines={lines(beside.profileId)} find={find} errors={view.errors} onRetry={() => retry(beside.profileId)}
          choices={logs.filter((log) => log !== main)} onChoose={(id) => setView({ beside: id })} />}
      </div>
    </>}
    {wanted && <PickLogs profiles={data} open={ids} wanted={wanted} onClose={() => setWanted(null)} onOpen={(next) => {
      setWanted(null)
      const added = next.find((id) => !ids.includes(id))
      if (added) setView({ main: added })
      void act(() => open(next))
    }} />}
  </>
}

function PickLogs({ profiles, open, wanted, onClose, onOpen }: { profiles: DeploymentProfile[]; open: number[]; wanted: number[]; onClose(): void; onOpen(ids: number[]): void }): ReactNode {
  const [chosen, setChosen] = useState(open)
  const full = chosen.length >= MAX_OPEN_LOGS
  const waiting = profiles.filter((profile) => wanted.includes(profile.id) && !chosen.includes(profile.id))
  const projects = [...new Set(profiles.map((profile) => profile.projectName))]
  return (
    <Dialog wide title="Choose logs" onClose={onClose} actions={<><Button onClick={onClose}>Cancel</Button><Button look="primary" onClick={() => onOpen(chosen)}>{chosen.length === 0 ? 'Close all logs' : `Show ${count(chosen.length, 'log')}`}</Button></>}>
      <p role="status" className={full ? 'warn' : 'muted'}>{full && waiting.length > 0 ? `${MAX_OPEN_LOGS} logs are open, which is the most. Untick one, then tick ${waiting.map((profile) => profile.name).join(' and ')}.`
        : full ? `${MAX_OPEN_LOGS} logs are chosen, which is the most. Untick one to choose another.` : `${chosen.length} of ${MAX_OPEN_LOGS} chosen.`}</p>
      {projects.map((project) => (
        <div key={project} className="pick-logs"><h3>{project}</h3>
          <div className="services">{profiles.filter((profile) => profile.projectName === project).map((profile) => {
            const on = chosen.includes(profile.id)
            return <label key={profile.id} className="check"><input type="checkbox" checked={on} disabled={!on && full} onChange={() => setChosen(on ? chosen.filter((id) => id !== profile.id) : [...chosen, profile.id])} /><span>{profile.name}<small>{profile.serverName}</small></span></label>
          })}</div>
        </div>
      ))}
    </Dialog>
  )
}

const matches = (entry: Entry, find: string): boolean => entry.lines.some((line) => line.text.toLowerCase().includes(find))

function LogPane({ log, lines, find, errors, choices, onChoose, onRetry }: {
  log: LogState; lines: ServiceLine[]; find: string; errors: boolean; choices?: LogState[]; onChoose?(id: number): void; onRetry(): void
}): ReactNode {
  const box = useRef<HTMLDivElement>(null)
  const [follow, setFollow] = useState(true)
  /** Where the shown part begins while the reader looks at older lines. It must not move under their eyes. */
  const [from, setFrom] = useState<number | null>(null)
  const [seen, setSeen] = useState(0)
  const keepBottom = useRef<number | null>(null)
  /** Errors whose whole stack trace is shown in the list of errors. */
  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(new Set())
  const { notify } = useShell()

  const all = useMemo(() => entriesOf(lines), [lines])
  const visible = useMemo(() => all.filter((entry) => (!errors || entry.level === 'error') && (!find || matches(entry, find))), [all, errors, find])
  const start = useMemo(() => (from === null ? startOf(visible, visible.length) : Math.max(0, visible.findIndex((entry) => entry.id >= from))), [visible, from])
  const shown = useMemo(() => visible.slice(start), [visible, start])
  const news = follow ? 0 : visible.filter((entry) => entry.lines.at(-1)!.seq > seen).length

  const toNewest = (): void => { setFrom(null); setFollow(true); box.current!.scrollTop = box.current!.scrollHeight }
  useEffect(() => { toNewest() }, [find, errors])
  useLayoutEffect(() => {
    const el = box.current!
    if (keepBottom.current !== null) { el.scrollTop = el.scrollHeight - keepBottom.current; keepBottom.current = null; return }
    const selection = window.getSelection()
    // Scrolling would pull the text away from someone who is marking it.
    if (follow && !(selection && !selection.isCollapsed && el.contains(selection.anchorNode))) el.scrollTop = el.scrollHeight
  }, [shown, follow])
  const scrolled = (): void => {
    const el = box.current!
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    if (atEnd === follow) return
    setFollow(atEnd)
    setFrom(atEnd ? null : shown[0]?.id ?? null)
    if (!atEnd) setSeen(lines.at(-1)?.seq ?? 0)
  }
  const earlier = (): void => { keepBottom.current = box.current!.scrollHeight - box.current!.scrollTop; setFollow(false); setSeen(lines.at(-1)?.seq ?? 0); setFrom(visible[startOf(visible, start)]!.id) }
  const copy = (entries: Entry[], what: string): void => {
    void navigator.clipboard.writeText(`${log.name} on ${log.serverName}, copied ${when(new Date().toISOString())}\n\n${textOf(entries)}`)
      .then(() => notify(`${what} copied. It can contain customer data, so check it before you send it.`), () => notify('Windows did not allow copying. Mark the text and press Ctrl+C.', 'bad'))
  }

  const folded = (entry: Entry): boolean => errors && !find && entry.lines.length > FOLD && !unfolded.has(entry.id)
  const unfold = (entry: Entry): void => { keepBottom.current = box.current!.scrollHeight - box.current!.scrollTop; setUnfolded(new Set([...unfolded, entry.id])) }
  const rows = useMemo(() => shown.map((entry) => (
    <div key={entry.id} className={`entry ${entry.level}`}>
      {entry.level === 'error' && <button type="button" className="copy-error" onClick={() => copy([entry], entry.lines.length === 1 ? 'Error' : `Error with ${count(entry.lines.length, 'line')}`)}><Copy size={12} aria-hidden="true" /> Copy error</button>}
      {(folded(entry) ? entry.lines.filter((line, index) => index < FOLD / 2 || line.text.startsWith('Caused by')) : entry.lines).map((line) => <div key={line.seq} className={`line ${line.level}`}>{line.level === 'mark' ? markText(line) : find ? <Marked text={line.text} find={find} /> : line.text || ' '}</div>)}
      {folded(entry) && <button type="button" className="unfold" onClick={() => unfold(entry)}>Show all {entry.lines.length} lines of this error</button>}
    </div>
    // eslint-disable-next-line react-hooks/exhaustive-deps
  )), [shown, find, errors, unfolded])
  const total = visible.reduce((sum, entry) => sum + entry.lines.length, 0)
  return (
    <section className="log-pane" aria-label={`Log of ${log.name}`}>
      <header>
        {choices && choices.length > 1 ? <select aria-label="Log on the right" value={log.profileId} onChange={(event) => onChoose!(Number(event.target.value))}>{choices.map((item) => <option key={item.profileId} value={item.profileId}>{item.name}</option>)}</select> : <h2>{log.name}</h2>}
        <EnvironmentTag value={log.environment} />
        <Freshness log={log} />
        <span className="spacer" />
        {log.state === 'STOPPED' && <Button onClick={onRetry}>Try again</Button>}
        <Button look="quiet" disabled={total === 0} onClick={() => copy(visible, count(total, 'line'))}><Copy size={14} /> {errors || find ? 'Copy found lines' : 'Copy all'}</Button>
      </header>
      {log.shared && <p className="shared">This Tomcat writes all its clients into one log. A line here may belong to another client.</p>}
      {log.problem && <Problem text={log.problem} />}
      <div className="console-lines" ref={box} tabIndex={0} onScroll={scrolled}>
        {start > 0 && <button type="button" className="earlier" onClick={earlier}>Show earlier lines</button>}
        {rows}
        {visible.length === 0 && <div className="line info">{lines.length === 0 ? (log.checkedAt ? 'This service has not logged anything.' : 'Reading the log…') : errors && !find ? `No errors in the last ${count(lines.length, 'line')}.` : `Not found in the last ${count(lines.length, 'line')}.`}</div>}
      </div>
      {!follow && <button type="button" className="newest" onClick={toNewest}>{news > 0 ? `${count(news, 'new message')}. Go to newest` : 'Go to newest'}</button>}
    </section>
  )
}

/** The entry to begin with, so that about one screenful of lines comes before `end`. A long log would make the window slow. */
function startOf(entries: Entry[], end: number): number {
  let index = end
  for (let lines = 0; index > 0 && lines < STEP; index--) lines += entries[index - 1]!.lines.length
  return index
}

function Marked({ text, find }: { text: string; find: string }): ReactNode {
  const parts: ReactNode[] = []
  const lower = text.toLowerCase()
  let at = 0
  for (let next = lower.indexOf(find); next >= 0; next = lower.indexOf(find, at)) {
    parts.push(text.slice(at, next), <mark key={next}>{text.slice(next, next + find.length)}</mark>)
    at = next + find.length
  }
  return <>{parts}{text.slice(at) || (parts.length === 0 ? ' ' : '')}</>
}

function ago(iso: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (seconds < 60) return `${seconds} s ago`
  if (seconds < 3600) return `${count(Math.floor(seconds / 60), 'minute')} ago`
  return seconds < 86_400 ? `${count(Math.floor(seconds / 3600), 'hour')} ago` : when(iso)
}

/** Says in words whether the log is up to date. A quiet service and a dead connection must never look the same. */
function Freshness({ log }: { log: LogState }): ReactNode {
  const [now, setNow] = useState(Date.now)
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer) }, [])
  const late = log.checkedAt !== null && now - Date.parse(log.checkedAt) > 20_000
  if (log.state === 'STOPPED') return <span className="status failed">Not updating</span>
  if (log.state === 'LOST') return <span className="status failed">{log.checkedAt ? `Not updating since ${clock(log.checkedAt)}. Trying again` : 'No connection yet. Trying again'}</span>
  if (log.state === 'CONNECTING' || !log.checkedAt) return <span className="status running">Connecting</span>
  if (late) return <span className="status failed">Not updating. Last check {ago(log.checkedAt, now)}</span>
  return <span className={`status ${log.problem ? 'warned' : 'success'}`} title={log.startedAt ? `Running since ${when(log.startedAt)}` : undefined}>Checked {ago(log.checkedAt, now)}{log.lastLineAt && <span className="muted">. Last line {ago(log.lastLineAt, now)}</span>}</span>
}
