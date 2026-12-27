import { useState, type ReactNode } from 'react'
import type { BuildRecord, DeploymentRecord } from '@shared/types'
import { api, duration, megabytes, when } from '../lib/client'
import { useData, useRuns, useShell, type Target } from '../lib/hooks'
import { Button, Dialog, Empty, EnvironmentTag, Field, PageHeader, Problem, StatusTag, Waiting } from '../components/ui'
import { ConfirmDeploy, Console, parseSavedLog, Track } from '../components/run'

export function HistoryPage({ target }: { target: Target }): ReactNode {
  const { finished } = useRuns()
  const { go } = useShell()
  const [tab, setTab] = useState<'deployments' | 'builds'>('deployments')
  const [search, setSearch] = useState('')
  const { data, error } = useData(async () => ({ deployments: await api.deploymentsList(), builds: await api.buildsList(), profiles: await api.profilesList() }), [finished])
  const [open, setOpen] = useState<number | null>(target.deploymentId ?? null)
  const [openBuild, setOpenBuild] = useState<number | null>(null)
  const [undo, setUndo] = useState<DeploymentRecord | null>(null)
  if (!data) return <Waiting error={error} />
  const matches = (...values: (string | null)[]): boolean => values.some((value) => value?.toLowerCase().includes(search.toLowerCase()))
  const deployments = data.deployments.filter((item) => matches(item.projectName, item.profileName, item.serverName, item.branch, item.commit, item.projectPath, item.received?.file ?? null))
  const builds = data.builds.filter((item) => matches(item.projectName, item.branch, item.commit, item.projectPath))
  const selected = data.deployments.find((item) => item.id === open)
  const selectedBuild = data.builds.find((item) => item.id === openBuild)
  return <>
    <PageHeader title="Deployment History"><input type="search" aria-label="Search history" placeholder="Search project, branch, server" value={search} onChange={(event) => setSearch(event.target.value)} /></PageHeader>
    <Problem text={error} />
    <div className="tabs" role="tablist">{(['deployments', 'builds'] as const).map((name) => <button key={name} type="button" role="tab" aria-selected={tab === name} onClick={() => setTab(name)}>{name === 'deployments' ? `Deployments (${data.deployments.length})` : `Builds (${data.builds.length})`}</button>)}</div>
    {tab === 'deployments' && (deployments.length === 0 ? <Empty title={search ? 'No match' : 'No deployments yet'}>{search ? 'Try another word.' : 'Every deployment is recorded here with its branch, commit, checksum and log.'}</Empty> : (
      <table>
        <thead><tr><th>Deployment</th><th>Branch and commit</th><th>Server</th><th>Result</th><th>Time</th><th>Started</th></tr></thead>
        <tbody>{deployments.map((item) => (
          <tr key={item.id} className="clickable" onClick={() => setOpen(item.id)}>
            <td><button type="button" className="link">{item.kind === 'ROLLBACK' ? 'Rollback of ' : ''}{item.projectName}</button><small className="path">{item.projectPath}</small></td>
            <td>{item.received ? <>Received file<small>{item.received.file}</small></> : <>{item.branch ?? ''}<small>{item.commit?.slice(0, 8)}{item.dirtyFiles > 0 && ` with ${item.dirtyFiles} uncommitted`}</small></>}</td>
            <td>{item.serverName} <EnvironmentTag value={item.environment} /></td><td><StatusTag value={item.status} /></td><td>{duration(item.durationMs)}</td><td>{when(item.startedAt)}</td>
          </tr>
        ))}</tbody>
      </table>
    ))}
    {tab === 'builds' && (builds.length === 0 ? <Empty title={search ? 'No match' : 'No builds yet'}>{search ? 'Try another word.' : 'Builds you run are listed here with their logs.'}</Empty> : (
      <table>
        <thead><tr><th>Build</th><th>Branch and commit</th><th>File</th><th>Result</th><th>Time</th><th>Started</th></tr></thead>
        <tbody>{builds.map((item) => (
          <tr key={item.id} className="clickable" onClick={() => setOpenBuild(item.id)}>
            <td><button type="button" className="link">{item.projectName}</button><small className="path">{item.projectPath}</small></td>
            <td>{item.branch ?? '(none)'}<small>{item.commit?.slice(0, 8)}{item.dirtyFiles > 0 && ` with ${item.dirtyFiles} uncommitted`}</small></td>
            <td>{item.artifactName ?? ''}<small>{megabytes(item.artifactSize)}</small></td><td><StatusTag value={item.status} /></td><td>{duration(item.durationMs)}</td><td>{when(item.startedAt)}</td>
          </tr>
        ))}</tbody>
      </table>
    ))}
    {selected && <DeploymentDetail deployment={selected} onClose={() => setOpen(null)} onRollback={() => { setOpen(null); setUndo(selected) }} />}
    {selectedBuild && <BuildDetail build={selectedBuild} profiles={data.profiles.filter((item) => item.projectPath.toLowerCase() === selectedBuild.projectPath.toLowerCase() && item.modulePath === selectedBuild.modulePath)} onClose={() => setOpenBuild(null)} />}
    {undo?.profileId && <ConfirmDeploy profileIds={[undo.profileId]} action="Roll back" source={`the version that ran before ${when(undo.startedAt)}`} onCancel={() => setUndo(null)}
      onConfirm={async (phrase) => { const run = await api.runsRollback(undo.id, phrase); go('build', { runId: run.id }) }} />}
  </>
}

function DeploymentDetail({ deployment, onClose, onRollback }: { deployment: DeploymentRecord; onClose(): void; onRollback(): void }): ReactNode {
  const { data, error } = useData(async () => ({ own: await api.deploymentsLog(deployment.id), before: await api.deploymentsOldLog(deployment.id) }), [deployment.id])
  const [before, setBefore] = useState(false)
  return (
    <Dialog wide title={`${deployment.kind === 'ROLLBACK' ? 'Rollback' : 'Deployment'} ${deployment.id}: ${deployment.profileName}`} onClose={onClose}
      actions={<>{deployment.canRollback && <Button look="danger" onClick={onRollback}>Roll back</Button>}<Button onClick={onClose}>Close</Button></>}>
      {deployment.steps.length > 0 && <Track steps={deployment.steps} />}
      {deployment.error && <Problem text={deployment.error} />}
      <dl className="facts wide">
        <dt>File</dt><dd>{deployment.artifactName}{deployment.artifactVersion && `, version ${deployment.artifactVersion}`}</dd><dt>SHA-256</dt><dd className="path">{deployment.artifactSha256}</dd>
        {deployment.received && <><dt>Received as</dt><dd className="path">{deployment.received.file}</dd></>}
        {deployment.commit && <><dt>Commit</dt><dd className="path">{deployment.commit}</dd></>}
      </dl>
      <Problem text={error} />
      {data?.before && <div className="tabs" role="tablist"><button type="button" role="tab" aria-selected={!before} onClick={() => setBefore(false)}>Log of this {deployment.kind === 'ROLLBACK' ? 'rollback' : 'deployment'}</button><button type="button" role="tab" aria-selected={before} onClick={() => setBefore(true)}>What the old version had logged</button></div>}
      {data && <Console key={String(before)} lines={before ? data.before!.split('\n').map((text) => ({ level: 'info', text })) : parseSavedLog(data.own)} label="Saved log" />}
    </Dialog>
  )
}

function BuildDetail({ build, profiles, onClose }: { build: BuildRecord; profiles: { id: number; name: string }[]; onClose(): void }): ReactNode {
  const { data, error } = useData(() => api.buildsLog(build.id), [build.id])
  const [profileId, setProfileId] = useState<number | null>(profiles[0]?.id ?? null)
  const [confirming, setConfirming] = useState(false)
  const { go } = useShell()
  const deployable = build.status === 'SUCCESS' && build.artifactAvailable
  return (
    <Dialog wide title={`Build ${build.id}: ${build.projectName}`} onClose={onClose} actions={<>
      {deployable && profiles.length > 0 && <>
        <Field label="Deploy this file to"><select value={profileId ?? ''} onChange={(event) => setProfileId(Number(event.target.value))}>{profiles.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
        <Button look="primary" disabled={!profileId} onClick={() => setConfirming(true)}>Deploy</Button></>}
      <span className="spacer" /><Button onClick={onClose}>Close</Button></>}>
      {build.error && <Problem text={build.error} />}
      <dl className="facts wide">
        <dt>Command</dt><dd className="path">{build.command}</dd>
        {build.artifactSha256 && <><dt>SHA-256</dt><dd className="path">{build.artifactSha256}</dd></>}
        {build.artifactBakedProfile && <><dt>Spring profile</dt><dd>{build.artifactBakedProfile}</dd></>}
        {build.status === 'SUCCESS' && build.artifactName && !build.artifactAvailable && <><dt>File</dt><dd>No longer stored. Build again to deploy it.</dd></>}
      </dl>
      <Problem text={error} />
      {data !== null && <Console lines={parseSavedLog(data)} label="Saved log" />}
      {confirming && profileId && <ConfirmDeploy profileIds={[profileId]} buildId={build.id} action="Deploy" source={`build ${build.id}, branch ${build.branch ?? '(none)'}, commit ${build.commit?.slice(0, 8) ?? '(none)'}`} onCancel={() => setConfirming(false)}
        onConfirm={async (phrase, liveSha256) => { const run = await api.runsDeployBuild(build.id, profileId, phrase, liveSha256); go('build', { runId: run.id }) }} />}
    </Dialog>
  )
}
