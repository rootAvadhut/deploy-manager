import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { ReceivedFile, ReceivedSource } from '@shared/types'
import { api, megabytes, when } from '../lib/client'
import { useAction, useData, useRuns, useShell, type Target } from '../lib/hooks'
import { Button, Dialog, Empty, Field, PageHeader, Problem, Waiting } from '../components/ui'
import { ConfirmDeploy, RunView } from '../components/run'

const runsAt = (file: ReceivedFile, profileId: number): boolean => file.places.some((place) => place.live && place.profileIds.includes(profileId))

export function ReceivedFiles({ target }: { target: Target }): ReactNode {
  const { runs, finished } = useRuns()
  const { data, error } = useData(() => api.receivedList(), [finished])
  const [link, setLink] = useState('')
  const [runId, setRunId] = useState<string | null>(target.runId ?? null)
  const [open, setOpen] = useState<number | null>(target.fileId ?? null)
  const [busy, act] = useAction()
  const waiting = useRef<string | null>(null)

  const run = runs.find((item) => item.id === runId) ?? runs.find((item) => item.kind === 'RECEIVE' && item.status === 'RUNNING') ?? null
  const receive = async (source: ReceivedSource): Promise<void> => {
    const started = await api.receivedStart(source)
    waiting.current = started.id
    setRunId(started.id)
    setLink('')
  }
  const choose = async (): Promise<void> => { const path = await api.receivedPick(); if (path) await receive({ path }) }
  // Nobody has to look for the file they just received.
  useEffect(() => {
    if (!data || run?.status !== 'SUCCESS' || waiting.current !== run.id || !data.some((item) => run.buildIds.includes(item.id))) return
    waiting.current = null
    if (run.buildIds.length === 1) setOpen(run.buildIds[0]!)
  }, [data, run])

  if (!data) return <Waiting error={error} />
  const selected = data.find((item) => item.id === open)
  return <>
    <PageHeader title="Received Files" />
    <p>Another developer built the JAR or WAR and sent it to you. Get it here, and the app checks what it is before you deploy it.</p>
    <Problem text={error} />
    <form className="receive" onSubmit={(event: FormEvent) => { event.preventDefault(); void act(() => receive({ link })) }}>
      <Field label="Google Drive link"><input type="text" placeholder="https://drive.google.com/file/d/..." value={link} onChange={(event) => setLink(event.target.value)} /></Field>
      <Button type="submit" look="primary" busy={busy} disabled={!link.trim()}>Download</Button>
      <span className="muted">or</span>
      <Button busy={busy} onClick={() => void act(choose)}>Choose a ZIP, JAR or WAR</Button>
    </form>
    {run && run.status !== 'SUCCESS' && <RunView run={run} />}
    {data.length === 0 ? (!run && <Empty title="No files yet">Paste the link you got, or choose a file you already downloaded. Nothing goes to a server until you confirm it.</Empty>) : (
      <table>
        <thead><tr><th>File</th><th>What it is</th><th>Built</th><th>Received</th><th>Deployed</th><th><span className="hidden">Action</span></th></tr></thead>
        <tbody>{data.map((item) => {
          // Another place that surely fits can still get this file.
          const done = item.fits.some((fit) => runsAt(item, fit.profileId)) && item.fits.every((fit) => fit.problem || fit.warning || runsAt(item, fit.profileId))
          return <tr key={item.id}>
            <td><strong className="path">{item.artifactName}</strong><small>{megabytes(item.artifactSize)}{item.received.file !== item.artifactName && `, from ${item.received.file}`}</small></td>
            <td>{item.received.artifactId ?? 'Service unknown'}<small>{item.artifactBakedProfile ? `Client ${item.artifactBakedProfile}` : ''}</small></td>
            <td>{item.received.madeAt ? when(item.received.madeAt) : 'Unknown'}</td>
            <td>{when(item.startedAt)}<small>{item.received.link ? 'Google Drive' : 'From this PC'}</small></td>
            <td>{item.places.length === 0 ? <span className="muted">Not yet</span> : item.places.map((place) => <div key={place.place}><span className={`status ${place.live ? 'success' : 'cancelled'}`}>{place.live ? 'Deployed' : 'Replaced later'}</span><small>{place.serverName}, {when(place.at)}</small></div>)}</td>
            <td className="end">{!item.artifactAvailable ? <span className="muted">No longer stored</span>
              : done ? <Button disabled title="This file is deployed already. If somebody replaced it by hand, choose the same file again to deploy it once more.">Deployed</Button>
                : <Button onClick={() => setOpen(item.id)}>Deploy</Button>}</td>
          </tr>
        })}</tbody>
      </table>
    )}
    {selected && <Destination file={selected} onClose={() => setOpen(null)} />}
  </>
}

/** What the file is, and where it may go. Places it does not belong to are listed with the reason, and cannot be chosen. */
function Destination({ file, onClose }: { file: ReceivedFile; onClose(): void }): ReactNode {
  const { go } = useShell()
  const allowed = file.fits.filter((fit) => !fit.problem)
  const refused = file.fits.filter((fit) => fit.problem)
  const sure = allowed.filter((fit) => !fit.warning)
  const [profileId, setProfileId] = useState<number | null>(sure.length === 1 ? sure[0]!.profileId : null)
  const [confirming, setConfirming] = useState(false)
  const chosen = allowed.find((fit) => fit.profileId === profileId)
  const setUp = (): void => go('profiles', { fileId: file.id })
  return (
    <Dialog title="Where does this file go?" onClose={onClose} actions={<><Button onClick={onClose}>Cancel</Button>
      {allowed.length > 0 && <Button onClick={setUp}>Set up another place</Button>}
      {allowed.length > 0 ? <Button look="primary" disabled={!chosen} onClick={() => setConfirming(true)}>Continue</Button> : <Button look="primary" onClick={setUp}>Set up from server</Button>}</>}>
      <p>The file is ready on this PC. Nothing on the server has changed.</p>
      <dl className="facts">
        <dt>File</dt><dd className="path">{file.artifactName}</dd>
        <dt>Service</dt><dd>{file.received.artifactId ?? 'The file does not say'}</dd>
        {file.artifactBakedProfile && <><dt>Client</dt><dd>{file.artifactBakedProfile}</dd></>}
        <dt>Built</dt><dd>{file.received.madeAt ? when(file.received.madeAt) : 'Not known'}</dd>
        <dt>Received as</dt><dd className="path">{file.received.link ?? file.received.file}</dd>
      </dl>
      {allowed.length > 0
        ? <Field label="Deploy it to" wide><select value={profileId ?? ''} onChange={(event) => setProfileId(Number(event.target.value) || null)}>
          <option value="">Choose where to deploy</option>
          {allowed.map((fit) => <option key={fit.profileId} value={fit.profileId}>{fit.name} on {fit.serverName}{runsAt(file, fit.profileId) ? ', deployed already' : ''}</option>)}
        </select></Field>
        : <p>{file.fits.length === 0 ? 'You have no deployment profile yet.' : 'None of your deployment profiles is for this file.'} Create the right one with "Set up from server". You come back to this file afterwards. You do not need the project of the other developer on this PC.</p>}
      {refused.length > 0 && <details open={allowed.length === 0}><summary>{refused.length === 1 ? '1 other place does not fit' : `${refused.length} other places do not fit`}</summary>
        <ul className="refused">{refused.map((fit) => <li key={fit.profileId}><strong>{fit.name}</strong> {fit.problem}</li>)}</ul></details>}
      {confirming && chosen && <ConfirmDeploy profileIds={[chosen.profileId]} buildId={file.id} doubt={chosen.warning} action="Deploy" onCancel={() => setConfirming(false)}
        source={<><span className="path">{file.artifactName}</span><br />{megabytes(file.artifactSize)}, {file.received.madeAt ? `built ${when(file.received.madeAt)}` : 'build time not known'}<br /><span className="muted">Another developer built it. Ask them for the branch, and whether SQL or another service belongs to it.</span></>}
        onConfirm={async (phrase, liveSha256) => { const run = await api.runsDeployBuild(file.id, chosen.profileId, phrase, liveSha256); go('build', { runId: run.id }) }} />}
    </Dialog>
  )
}
