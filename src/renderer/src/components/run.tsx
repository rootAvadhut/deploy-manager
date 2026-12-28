import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check as Tick, Copy, Minus, TriangleAlert, X } from 'lucide-react'
import type { DeployPreview, DeploymentProfile, LiveComparison, LogLine, RunState, RunStep } from '@shared/types'
import { stampedName } from '@shared/names'
import { api, doing, megabytes, textOf, when } from '../lib/client'
import { useAction, useData, useOthers, useRuns, useShell, type Others } from '../lib/hooks'
import { Button, Check, Dialog, EnvironmentTag, Field, Problem, StatusTag } from './ui'

const marks = { SUCCESS: <Tick size={13} />, WARNING: <TriangleAlert size={12} />, FAILED: <X size={13} />, SKIPPED: <Minus size={13} />, RUNNING: null, PENDING: null }

/** The route a release takes, one stop per step. */
export function Track({ steps }: { steps: RunStep[] }): ReactNode {
  return (
    <ol className="track">
      {steps.map((step) => (
        <li key={step.key} className={step.status.toLowerCase()} aria-current={step.status === 'RUNNING' ? 'step' : undefined} title={step.detail ?? undefined}>
          <span className="stop" aria-hidden="true">{marks[step.status]}</span>
          <span className="stop-name">{step.label}</span>
          <span className="stop-detail">{step.status === 'PENDING' ? '' : step.detail}</span>
        </li>
      ))}
    </ol>
  )
}

const count = (steps: RunStep[], ...statuses: RunStep['status'][]): number => steps.filter((step) => statuses.includes(step.status)).length
function groupState(steps: RunStep[]): [className: string, text: string] {
  const running = steps.find((step) => step.status === 'RUNNING')
  if (running) return ['running', running.label]
  if (count(steps, 'FAILED') > 0) return ['failed', 'Failed']
  if (count(steps, 'SUCCESS', 'WARNING') === 0) return ['cancelled', count(steps, 'SKIPPED') > 0 ? 'Not started' : 'Waiting']
  // Only the health check at the end proves a deployment.
  if (steps.at(-1)!.status === 'SKIPPED') return ['cancelled', 'Not deployed']
  return count(steps, 'PENDING') > 0 ? ['running', 'Next step'] : count(steps, 'WARNING') > 0 ? ['warned', 'Deployed, with a warning'] : ['success', 'Deployed']
}

/** Several services in one run: one line each, opened up while it is busy or when it needs attention. */
function Groups({ steps }: { steps: RunStep[] }): ReactNode {
  const names = [...new Set(steps.map((step) => step.group!))]
  return (
    <ol className="groups">
      {names.map((name) => {
        const own = steps.filter((step) => step.group === name)
        const [look, text] = groupState(own)
        const open = look === 'running' || look === 'failed' || look === 'warned'
        return <li key={name}><div className="group-head"><strong>{name}</strong><span className={`status ${look}`}>{text}</span></div>{open && <Track steps={own} />}</li>
      })}
    </ol>
  )
}

const SHOWN = 2000
export function Console({ lines, label }: { lines: Pick<LogLine, 'level' | 'text'>[]; label: string }): ReactNode {
  const box = useRef<HTMLDivElement>(null)
  const [follow, setFollow] = useState(true)
  const [filter, setFilter] = useState('')
  const [problems, setProblems] = useState(false)
  const visible = useMemo(() => {
    const wanted = filter.toLowerCase()
    return lines.filter((line) => (!problems || line.level === 'error' || line.level === 'warn') && (!wanted || line.text.toLowerCase().includes(wanted)))
  }, [lines, filter, problems])
  useEffect(() => { if (follow && box.current) box.current.scrollTop = box.current.scrollHeight }, [visible, follow])
  return (
    <section className="console" aria-label={label}>
      <div className="console-bar">
        <input type="search" placeholder="Filter this log" aria-label="Filter this log" value={filter} onChange={(event) => setFilter(event.target.value)} />
        <label className="check"><input type="checkbox" checked={problems} onChange={(event) => setProblems(event.target.checked)} /><span>Warnings and errors only</span></label>
        <span className="spacer" />
        {!follow && <Button look="quiet" onClick={() => setFollow(true)}>Jump to latest</Button>}
        <Button look="quiet" onClick={() => void navigator.clipboard.writeText(visible.map((line) => line.text).join('\n'))}><Copy size={14} /> Copy</Button>
      </div>
      <div className="console-lines" ref={box} tabIndex={0} onScroll={(event) => { const el = event.currentTarget; setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 40) }}>
        {visible.length > SHOWN && <div className="line info">({visible.length - SHOWN} earlier lines are in the saved log)</div>}
        {visible.slice(-SHOWN).map((line, index) => <div key={index} className={`line ${line.level}`}>{line.text || ' '}</div>)}
        {visible.length === 0 && <div className="line info">{lines.length === 0 ? 'Output appears here.' : 'No lines match.'}</div>}
      </div>
    </section>
  )
}

const LEVEL = /^\S+Z (INFO|WARN|ERROR|CMD|OK)\s+(.*)$/
export const parseSavedLog = (text: string): Pick<LogLine, 'level' | 'text'>[] => text.split('\n').filter(Boolean).map((line) => {
  const match = LEVEL.exec(line)
  return match ? { level: match[1]!.toLowerCase() as LogLine['level'], text: match[2]! } : { level: 'info', text: line }
})

export function RunView({ run }: { run: RunState }): ReactNode {
  const { lines } = useRuns()
  const [busy, act] = useAction()
  const { go } = useShell()
  const box = useRef<HTMLElement>(null)
  // The log starts below the form on a small window, so a new run is brought into view.
  useEffect(() => { box.current?.scrollIntoView({ block: 'nearest' }) }, [run.id])
  return (
    <section className="run" ref={box} aria-label={run.title}>
      <div className="run-head">
        <h2>{run.title}</h2><StatusTag value={run.status} />
        <span className="spacer" />
        {run.profileIds.length > 0 && <Button look="quiet" onClick={() => go('logs', { profileIds: run.profileIds })}>{run.profileIds.length === 1 ? 'Open the service log' : 'Open the service logs'}</Button>}
        {run.status === 'RUNNING' && (run.cancellable
          ? <Button busy={busy} onClick={() => void act(() => api.runsCancel(run.id))}>{run.steps.some((step) => step.group && step.status !== 'PENDING') ? 'Stop now' : 'Cancel'}</Button>
          : <span className="muted">The server is being changed, so this can't be cancelled now.</span>)}
      </div>
      <Track steps={run.steps.filter((step) => !step.group)} />
      {run.steps.some((step) => step.group) && <Groups steps={run.steps.filter((step) => step.group)} />}
      {run.error && <div className="problem" role="alert"><strong>{run.error}</strong>{run.hint && <p>{run.hint}</p>}</div>}
      {run.status === 'SUCCESS' && run.kind !== 'BUILD' && run.kind !== 'RECEIVE' && <div className="done"><span>Open the site and check it yourself too. If something is wrong, you can go back to the version before.</span><Button onClick={() => go('history')}>Open Deployment History</Button></div>}
      {run.artifactChoices.length > 0 && (
        <div className="choices">
          <h3>This build made several runnable files. Which one should be used?</h3>
          {run.artifactChoices.map((choice) => (
            <button key={choice.path} type="button" onClick={() => void act(() => api.runsChooseArtifact(run.id, choice.path))}>
              <strong>{choice.path}</strong><span>{megabytes(choice.size)}, starts {choice.startClass}{choice.bakedProfile ? `, profile ${choice.bakedProfile}` : ''}</span>
            </button>
          ))}
        </div>
      )}
      <Console lines={lines(run.id)} label="Live log" />
    </section>
  )
}

/** Says in plain words what is about to be replaced. Production also needs a name typed in. */
const few = (names: string[]): string => (names.length > 6 ? `${names.slice(0, 6).join(', ')} and ${names.length - 6} more` : names.join(', '))

/** What a stored file changes on the live site. */
function Changes({ found }: { found: LiveComparison }): ReactNode {
  const lists = ([['Changed', found.changed], ['New', found.added], ['Removed', found.removed]] as const).filter(([, names]) => names.length > 0)
  return <section className="compare" aria-label="Compared with the live file">
    <h3>What changes on the live site</h3>
    {found.liveMadeAt && <p>The live file was built {when(found.liveMadeAt)}.</p>}
    {lists.length > 0 ? <dl className="facts">{lists.map(([label, names]) => <Fragment key={label}><dt>{label} ({names.length})</dt><dd>{few(names)}</dd></Fragment>)}</dl>
      : <p>{found.liveSha256 === null ? 'There is no live file yet.' : found.liveMadeAt ? 'No class, setting or library is different.' : 'The changes are not known.'}</p>}
    {found.notes.length > 0 && <ul className="warnings">{found.notes.map((note) => <li key={note}>{note}</li>)}</ul>}
  </section>
}

export const isHeld = (others: Others, profiles: DeploymentProfile[]): boolean => profiles.some((profile) => others.holders[profile.id])

/** Who else is working on the chosen services, and what to do about it. */
export function OtherPeople({ others, profiles, onLeaveOut }: { others: Others; profiles: DeploymentProfile[]; onLeaveOut?(held: DeploymentProfile[]): void }): ReactNode {
  const held = profiles.filter((profile) => others.holders[profile.id])
  const done = profiles.filter((profile) => others.finished[profile.id])
  const nameOf = (profile: DeploymentProfile): string => profile.modulePath || profile.name
  if (others.problem) return <p className="muted">Cannot check whether somebody else is deploying: {others.problem} <button type="button" className="link" onClick={others.lookAgain}>Check again</button></p>
  return <>
    {held.length > 0 && <section className="doubts" role="status">
      <h3>Somebody else is working on {held.length === 1 ? 'this service' : 'these services'}</h3>
      <ul>{held.map((profile) => <li key={profile.id}><strong>{nameOf(profile)}</strong>: {doing(others.holders[profile.id]!)}.</li>)}</ul>
      <p>You can deploy {held.length === 1 ? 'it' : 'them'} when they are finished. This page notices it by itself. Other services, logs and status work as usual.</p>
      {onLeaveOut && held.length < profiles.length && <div><Button onClick={() => onLeaveOut(held)}>Leave {held.length === 1 ? nameOf(held[0]!) : 'these'} out</Button></div>}
    </section>}
    {done.length > 0 && <section className="doubts" role="status">
      <ul>{done.map((profile) => <li key={profile.id}><strong>{nameOf(profile)}</strong>: {others.finished[profile.id]} is finished with it.</li>)}</ul>
      <p>Make sure that your code has their change before you deploy. Otherwise you remove it from the live site.</p>
    </section>}
  </>
}

export function ConfirmDeploy({ profileIds, buildId = null, source, doubt = null, action, onCancel, onConfirm }: {
  /** `buildId` is a stored file, which is compared with the live one here. Without it the clone is built first. `doubt` is something already known about the file. */
  profileIds: number[]; buildId?: number | null; source: ReactNode; doubt?: string | null; action: 'Build & Deploy' | 'Deploy' | 'Roll back'; onCancel(): void
  onConfirm(phrase: string | null, liveSha256: string | null): Promise<unknown>
}): ReactNode {
  const { data, error } = useData<DeployPreview>(() => api.profilesPreview(profileIds, buildId), [profileIds.join(), buildId])
  const { data: found, error: notCompared, loading, reload } = useData(async () => (buildId === null ? null : api.buildsCompare(buildId, profileIds[0]!)), [profileIds.join(), buildId])
  const others = useOthers(profileIds)
  // What was compared is old as soon as the other person is finished.
  const freed = Object.keys(others.finished).length
  useEffect(() => { if (freed > 0) void reload() }, [freed, reload])
  const [phrase, setPhrase] = useState('')
  const [checked, setChecked] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const doubts = [...(doubt ? [doubt] : []), ...(found?.doubts ?? [])]
  const compared = buildId === null || (found !== null && !loading && !notCompared && !found.problem && (doubts.length === 0 || checked))
  const ready = compared && data !== null && !isHeld(others, data.profiles) && (data.confirmationPhrase === null || phrase.trim() === data.confirmationPhrase)
  const confirm = async (): Promise<void> => {
    setBusy(true)
    try { await onConfirm(data?.confirmationPhrase ? phrase : null, found?.liveSha256 ?? null) }
    catch (problem) { setFailure(textOf(problem)); setBusy(false) }
  }
  const first = data?.profiles[0]
  const production = data?.server.environment === 'PRODUCTION' || data?.profiles.some((profile) => profile.environment === 'PRODUCTION')
  return (
    <Dialog title={`${action}: check before you continue`} onClose={onCancel} actions={<>
      <Button onClick={onCancel}>Go back</Button>
      <Button look={data?.confirmationPhrase ? 'danger' : 'primary'} disabled={!ready} busy={busy} onClick={() => void confirm()}>{action}</Button>
    </>}>
      <Problem text={error ?? failure} />
      {data && first && <>
        <OtherPeople others={others} profiles={data.profiles} />
        <dl className={`manifest ${production ? 'production' : first.environment.toLowerCase()}`}>
          <dt>Replaces</dt><dd><strong>{data.profiles.map((profile) => profile.composeService ?? profile.systemdService ?? profile.remoteFileName).join(', ')}</strong>{first.composeProject && ` in stack ${first.composeProject}`}</dd>
          <dt>On</dt><dd><strong>{data.server.name}</strong> ({data.server.host}) <EnvironmentTag value={production ? 'PRODUCTION' : first.environment} /></dd>
          <dt>At</dt><dd className="path">{data.profiles.length > 3 ? `${first.composeDirectory ?? first.remoteDirectory}, ${data.profiles.length} files` : data.profiles.map((profile) => <div key={profile.id}>{profile.remoteDirectory}/{profile.remoteFileName}</div>)}</dd>
          {action !== 'Roll back' && first.deploymentType === 'TOMCAT' && first.buildName && <><dt>Saved as</dt><dd className="path">{first.uploadDirectory}/{stampedName(first.buildName, new Date())}</dd></>}
          {first.expectedSpringProfile && <><dt>Client</dt><dd><strong>{first.expectedSpringProfile}</strong>, a file for any other client is refused</dd></>}
          <dt>{action === 'Roll back' ? 'With' : 'From'}</dt>
          <dd>{source ?? <><span className="path">{first.projectPath}</span><br />branch <strong>{data.git?.branch ?? '(none)'}</strong>, commit {data.git?.commitShort ?? '(none)'}</>}</dd>
        </dl>
        {buildId !== null && loading && <p className="muted" role="status">Comparing it with the live file. Nothing is changed on the server.</p>}
        {buildId !== null && !loading && notCompared && <><Problem text={notCompared} /><div><Button onClick={() => void reload()}>Try again</Button></div></>}
        {found?.problem && <Problem text={found.problem} />}
        {found && !found.problem && <Changes found={found} />}
        {found && !found.problem && doubts.length > 0 && <div className="doubts" role="group" aria-label="Ask before you continue">
          <h3>Ask before you continue</h3>
          <ul>{doubts.map((item) => <li key={item}>{item}</li>)}</ul>
          <Check label={`I checked ${doubts.length === 1 ? 'this' : 'all of this'}. The file is right for ${first.name}.`} checked={checked} onChange={setChecked} />
        </div>}
        {!found?.problem && <p>{data.profiles.length > 1 ? 'The services are replaced one at a time, in this order. Each one is offline while it restarts. If one fails, it is put back and the rest are not started.' : 'The service is offline while it restarts. Make sure that nobody is deploying it by hand now.'} {action === 'Roll back' ? 'Only the file goes back. Changes in the database stay.' : 'A rollback brings back the old file, but not the old database.'}</p>}
        {action !== 'Roll back' && data.warnings.length > 0 && <ul className="warnings">{data.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
        {data.confirmationPhrase && !found?.problem && <Field label={`This is production. Type "${data.confirmationPhrase}" to confirm`} wide><input autoFocus={buildId === null} value={phrase} onChange={(event) => setPhrase(event.target.value)} /></Field>}
      </>}
    </Dialog>
  )
}
