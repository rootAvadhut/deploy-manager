import { useEffect, useState, type ReactNode } from 'react'
import type { BuildAction, DeploymentProfile, Project } from '@shared/types'
import { api, cloneName, doing } from '../lib/client'
import { useAction, useData, useOthers, useRuns, useShell, type Target } from '../lib/hooks'
import { Button, Check, Empty, EnvironmentTag, Field, PageHeader, Problem, Waiting } from '../components/ui'
import { ConfirmDeploy, isHeld, OtherPeople, RunView } from '../components/run'

const ACTIONS: [BuildAction, string][] = [['CLEAN_PACKAGE', 'Clean and Package'], ['PACKAGE', 'Package'], ['BUILD', 'Build (compile only)'], ['CLEAN', 'Clean'], ['CUSTOM', 'Custom command']]

/** One place to deploy to: a whole Docker stack, or a single profile. */
interface Destination { key: string; label: string; profiles: DeploymentProfile[] }
function destinationsOf(profiles: DeploymentProfile[]): Destination[] {
  const found = new Map<string, Destination>()
  for (const profile of profiles) {
    const stack = profile.composeProject && [profile.serverId, profile.environment, profile.composeProject].join('/')
    const known = stack ? found.get(stack) : undefined
    if (known && !known.profiles.some((item) => item.modulePath === profile.modulePath)) known.profiles.push(profile)
    else if (stack && !known) found.set(stack, { key: stack, label: `${profile.composeProject} on ${profile.serverName}`, profiles: [profile] })
    else found.set(`profile/${profile.id}`, { key: `profile/${profile.id}`, label: profile.name, profiles: [profile] })
  }
  return [...found.values()]
}

export function BuildManager({ target }: { target: Target }): ReactNode {
  const { runs } = useRuns()
  const { go } = useShell()
  const { data, error, reload } = useData(async () => {
    const [projects, profiles, tools] = await Promise.all([api.projectsList(), api.profilesList(), api.toolsDetect()])
    return { projects, profiles, tools }
  })
  const [projectId, setProjectId] = useState<number | null>(null)
  const [modulePaths, setModulePaths] = useState<string[]>([])
  const [destinationKey, setDestinationKey] = useState('')
  const [action, setAction] = useState<BuildAction>('CLEAN_PACKAGE')
  const [customArgs, setCustomArgs] = useState('')
  const [skipTests, setSkipTests] = useState(true)
  const [mavenProfiles, setMavenProfiles] = useState<string[]>([])
  const [runId, setRunId] = useState<string | null>(target.runId ?? null)
  const [confirming, setConfirming] = useState(false)
  const [busy, act] = useAction()

  const project = data?.projects.find((item) => item.id === projectId) ?? null
  const modules = project?.modules.filter((module) => module.deployable) ?? []
  const destinations = destinationsOf(data?.profiles.filter((item) => projectId !== null && item.projectId === projectId) ?? [])
  const destination = destinations.find((item) => item.key === destinationKey) ?? null
  // In the order of the project, so the list on screen is the order of the deployment.
  const chosen = modules.filter((module) => modulePaths.includes(module.path))
  const profiles = destination ? chosen.flatMap((module) => destination.profiles.find((item) => item.modulePath === module.path) ?? []) : []
  const uncovered = destination ? chosen.filter((module) => !destination.profiles.some((item) => item.modulePath === module.path)) : []
  const others = useOthers(destination?.profiles.map((profile) => profile.id) ?? [])
  const heldNote = (path: string): { help?: string } => {
    const held = destination?.profiles.find((item) => item.modulePath === path && others.holders[item.id])
    return held ? { help: doing(others.holders[held.id]!) } : {}
  }
  const fixed = [...new Set(profiles.flatMap((item) => item.mavenProfiles))]

  const choose = (next: Project | undefined, module?: string, profileId?: number): void => {
    const options = destinationsOf(data?.profiles.filter((item) => item.projectId === next?.id) ?? [])
    const wanted = options.find((item) => item.profiles.some((profile) => profile.id === profileId)) ?? (module === undefined ? options[0] : options.find((item) => item.profiles.some((profile) => profile.modulePath === module)))
    const path = module ?? wanted?.profiles[0]?.modulePath ?? next?.modules.find((item) => item.deployable)?.path
    setProjectId(next?.id ?? null)
    setModulePaths(path === undefined ? [] : [path])
    setDestinationKey(wanted?.key ?? '')
    setMavenProfiles([])
  }
  useEffect(() => {
    if (!data || projectId !== null) return
    const wanted = data.profiles.find((item) => item.id === target.profileId)
    if (wanted) choose(data.projects.find((item) => item.id === wanted.projectId), wanted.modulePath, wanted.id)
    else choose(data.projects.find((item) => item.id === target.projectId) ?? data.projects.find((item) => item.status === 'READY'), target.modulePath)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data])

  const start = async (profileIds: number[], confirmation: string | null): Promise<void> => {
    const run = await api.runsStart({ build: { projectId: projectId!, modulePaths: chosen.map((module) => module.path), action, customArgs, skipTests, mavenProfiles: [...new Set([...fixed, ...mavenProfiles])] }, profileIds, confirmation })
    setRunId(run.id)
    setConfirming(false)
  }
  const shown = runs.find((run) => run.id === runId) ?? runs.find((run) => run.status === 'RUNNING' && run.kind !== 'RECEIVE') ?? null
  const makesFile = action === 'PACKAGE' || action === 'CLEAN_PACKAGE' || action === 'CUSTOM'

  if (!data) return <Waiting error={error} />
  if (data.projects.length === 0) return <><PageHeader title="Build Manager"><Button onClick={() => go('received')}>Deploy a file you received</Button></PageHeader>
    {shown ? <RunView run={shown} /> : <Empty title="No projects to build" action={<Button look="primary" onClick={() => go('projects')}>Add projects</Button>}>Add a project first, then build it here.</Empty>}</>
  const git = project?.git
  const first = destination?.profiles[0]
  const all = destination ? modules.filter((module) => destination.profiles.some((item) => item.modulePath === module.path)) : modules
  return <>
    <PageHeader title="Build Manager"><Button onClick={() => go('received')}>Deploy a file you received</Button><Button onClick={() => void reload()}>Refresh</Button></PageHeader>
    <Problem text={error} />
    <div className={`route ${first ? first.environment.toLowerCase() : 'nowhere'}`}>
      <div className="leg">
        <Field label="Clone"><select value={projectId ?? ''} onChange={(event) => choose(data.projects.find((item) => item.id === Number(event.target.value)))}>
          {data.projects.map((item) => <option key={item.id} value={item.id} disabled={item.status !== 'READY'}>{cloneName(item, data.projects)}{item.git?.branch ? ` (${item.git.branch})` : ''}</option>)}
        </select></Field>
        {project && <dl className="facts">
          <dt>Folder</dt><dd className="path">{project.path}</dd>
          <dt>Branch</dt><dd>{git?.branch ?? 'none'}{git && git.dirtyFiles > 0 && <span className="warn"> with {git.dirtyFiles} uncommitted {git.dirtyFiles === 1 ? 'file' : 'files'}</span>}</dd>
          <dt>Commit</dt><dd title={git?.commitMessage ?? ''}>{git?.commitShort ?? 'none'} {git?.commitMessage}</dd>
          <dt>Java</dt><dd>project {modules[0]?.javaVersion ?? '?'}, JDK {data.tools.javaVersion ?? 'not found'}</dd>
          <dt>{project.buildTool === 'MAVEN' ? 'Maven' : 'Gradle'}</dt><dd>{(project.buildTool === 'MAVEN' ? data.tools.mavenVersion : data.tools.gradleVersion) ?? (project.hasWrapper ? 'project wrapper' : 'not found')}</dd>
        </dl>}
      </div>
      <div className="leg" role="group" aria-label="Services">
        <div className="leg-head"><span className="label">Services</span>{modules.length > 1 && <span className="actions">
          <button type="button" className="link" onClick={() => setModulePaths(all.map((module) => module.path))}>All</button><button type="button" className="link" onClick={() => setModulePaths([])}>None</button></span>}</div>
        {modules.length === 0 && <p className="muted">No runnable service found.</p>}
        <div className="services">{modules.map((module) => <Check key={module.path} label={module.path || project!.name} {...heldNote(module.path)} checked={modulePaths.includes(module.path)}
          onChange={(checked) => setModulePaths((current) => (checked ? [...current, module.path] : current.filter((item) => item !== module.path)))} />)}</div>
        {chosen.length === 1 && project && <dl className="facts"><dt>Makes</dt><dd className="path">{chosen[0]!.expectedArtifact?.slice(project.path.length + 1) ?? 'found after the build'}</dd></dl>}
      </div>
      <div className="leg">
        <Field label="Destination"><select value={destinationKey} onChange={(event) => setDestinationKey(event.target.value)}>
          <option value="">{destinations.length === 0 ? 'No profile for this clone' : 'None, build only'}</option>
          {destinations.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
        </select></Field>
        {first ? <dl className="facts">
          <dt>Server</dt><dd>{first.serverName} <EnvironmentTag value={first.environment} /></dd>
          <dt>Folder</dt><dd className="path">{profiles.length === 1 ? profiles[0]!.remoteDirectory : first.composeDirectory ?? first.remoteDirectory}</dd>
          <dt>Restarts</dt><dd>{profiles.length === 0 ? 'nothing chosen' : profiles.length > 3 ? `${profiles.length} services, one at a time` : profiles.map((item) => item.composeService ?? item.systemdService ?? (item.deploymentType === 'TOMCAT' ? `${item.remoteFileName} in Tomcat` : 'custom command')).join(', ')}</dd>
        </dl> : <p className="muted">You can still build. <button type="button" className="link" onClick={() => go('profiles')}>Set up deployment profiles</button> to deploy this clone.</p>}
        {uncovered.length > 0 && <p className="warn">Not set up for this destination: {uncovered.map((module) => module.path || project?.name).join(', ')}.</p>}
      </div>
    </div>
    <OtherPeople others={others} profiles={profiles} onLeaveOut={(held) => setModulePaths((current) => current.filter((path) => !held.some((profile) => profile.modulePath === path)))} />
    <div className="launch">
      <Field label="Action"><select value={action} onChange={(event) => setAction(event.target.value as BuildAction)}>{ACTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>
      <Field label={action === 'CUSTOM' ? 'Command' : 'Extra arguments'}><input placeholder={action === 'CUSTOM' ? 'clean package -DskipTests' : 'Optional, for example -U'} value={customArgs} onChange={(event) => setCustomArgs(event.target.value)} /></Field>
      <Check label="Skip tests" checked={skipTests} onChange={setSkipTests} />
      {project?.profiles.map((name) => <Check key={name} label={`Maven profile ${name}`} checked={fixed.includes(name) || mavenProfiles.includes(name)} onChange={(checked) => setMavenProfiles((current) => (checked ? [...current, name] : current.filter((item) => item !== name)))} />)}
      <span className="spacer" />
      <Button busy={busy} disabled={!project || chosen.length === 0} onClick={() => void act(() => start([], null))}>Build only</Button>
      <Button look="primary" className="big" disabled={profiles.length === 0 || uncovered.length > 0 || !makesFile || busy || isHeld(others, profiles)} onClick={() => setConfirming(true)}>Build & Deploy</Button>
    </div>
    {shown && <RunView run={shown} />}
    {confirming && profiles.length > 0 && <ConfirmDeploy profileIds={profiles.map((item) => item.id)} source={null} action="Build & Deploy" onCancel={() => setConfirming(false)} onConfirm={(phrase) => start(profiles.map((item) => item.id), phrase)} />}
  </>
}
