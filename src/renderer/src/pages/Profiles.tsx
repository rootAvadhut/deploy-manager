import { useEffect, useState, type ReactNode } from 'react'
import type { DeploymentProfile, ProfileInput, Project, ReceivedFile, ReceivedFit, RemoteContainer, RemoteStack, RemoteWebApp, Server, StackService } from '@shared/types'
import { fitsOf, type FitPlace } from '@shared/fits'
import { stampedName } from '@shared/names'
import { api, cloneName, megabytes, when } from '../lib/client'
import { useAction, useData, useShell, type Target } from '../lib/hooks'
import { Button, Check, Dialog, Empty, environmentOptions, EnvironmentTag, Field, PageHeader, Problem, Waiting } from '../components/ui'
import { ContainerTable } from './Servers'

const TYPES = { DOCKER_COMPOSE: 'Docker Compose', TOMCAT: 'Tomcat web app', SYSTEMD: 'systemd service', CUSTOM: 'Custom command' }
const fileOf = (path: string | null | undefined): string => path?.split(/[\\/]/).pop() ?? ''

function suggest(project: Project, modulePath: string, server: Server | undefined, base?: ProfileInput): ProfileInput {
  const module = project.modules.find((item) => item.path === modulePath)
  const service = project.composeServices.find((item) => item.modulePath === modulePath && modulePath !== '')?.service ?? null
  const folder = server?.defaultDirectory ?? ''
  const docker = project.composeServices.length > 0
  const tomcat = !docker && module?.packaging === 'war'
  return {
    name: `${modulePath || project.name} ${server?.name ?? ''}`.trim(), autoRollback: true, healthTimeoutSeconds: 600, rebuildImage: true, composeProject: null,
    composeFiles: [], composeEnvFiles: [], systemdService: null, restartCommand: null, statusCommand: null, expectedSpringProfile: null, mavenProfiles: [], ...base,
    projectId: project.id, modulePath, serverId: server?.id ?? 0, environment: server?.environment ?? 'DEVELOPMENT',
    deploymentType: docker ? 'DOCKER_COMPOSE' : tomcat ? 'TOMCAT' : 'SYSTEMD', uploadDirectory: base?.uploadDirectory ?? null, buildName: base?.buildName ?? null, remoteDirectory: folder && docker && modulePath ? `${folder}/${modulePath}` : folder, remoteFileName: fileOf(module?.expectedArtifact),
    composeDirectory: docker ? folder || null : null, composeService: service,
    healthType: tomcat ? 'TOMCAT' : module?.healthPath && module.port ? (docker ? 'DOCKER' : 'HTTP') : 'TCP',
    healthUrl: module?.healthPath && module.port ? `http://localhost:${module.port}${module.healthPath}` : null, healthPort: module?.port ?? null
  }
}

export function Profiles({ target }: { target: Target }): ReactNode {
  const { data, error, reload } = useData(async () => {
    const [profiles, projects, servers, received] = await Promise.all([api.profilesList(), api.projectsList(), api.serversList(), target.fileId === undefined ? [] : api.receivedList()])
    if (target.projectId && !opened) { setOpened(true); const project = projects.find((item) => item.id === target.projectId); if (project && servers.length > 0) setEditing(suggest(project, target.modulePath ?? '', servers[0])) }
    return { profiles, projects, servers, file: received.find((item) => item.id === target.fileId) }
  })
  const [opened, setOpened] = useState(false)
  const [editing, setEditing] = useState<ProfileInput | null>(null)
  const [reading, setReading] = useState(target.fileId !== undefined)
  const [removing, setRemoving] = useState<DeploymentProfile | null>(null)
  const [output, setOutput] = useState<{ title: string; text: string } | null>(null)
  const [busy, act] = useAction()
  const { go } = useShell()
  if (!data) return <Waiting error={error} />
  const create = (): void => { const project = data.projects.find((item) => item.status === 'READY')!; setEditing(suggest(project, project.modules.find((item) => item.deployable)?.path ?? '', data.servers[0])) }
  const missing = data.projects.length === 0 && !data.file ? 'projects' as const : data.servers.length === 0 ? 'servers' as const : null
  return <>
    <PageHeader title="Deployment Profiles">{!missing && <>{data.projects.some((item) => item.status === 'READY') && <Button onClick={create}>Create one by hand</Button>}<Button look="primary" onClick={() => setReading(true)}>Set up from server</Button></>}</PageHeader>
    <Problem text={error} />
    {data.profiles.length === 0 && (missing
      ? <Empty title={missing === 'projects' ? 'Add a project first' : 'Add a server first'} action={<Button look="primary" onClick={() => go(missing)}>{missing === 'projects' ? 'Add projects' : 'Add a server'}</Button>}>A deployment profile connects one service to one server, so it needs both. Did another developer send you the file? Then you need no project: open Received Files and press Deploy.</Empty>
      : <Empty title="No profiles yet" action={<Button look="primary" onClick={() => setReading(true)}>Set up from server</Button>}>A profile remembers where one service goes and how it restarts. The app reads the Docker stacks and Tomcat apps on your server, so you do not type folders and file names.</Empty>)}
    {data.profiles.length > 0 && (
      <table>
        <thead><tr><th>Profile</th><th>Service</th><th>Server</th><th>Restarts</th><th><span className="hidden">Actions</span></th></tr></thead>
        <tbody>{data.profiles.map((profile) => (
          <tr key={profile.id}>
            <td><strong>{profile.name}</strong></td><td>{profile.modulePath || profile.projectName}<small className="path">{profile.projectId === null ? 'Only received files' : profile.projectPath}</small></td>
            <td>{profile.serverName} <EnvironmentTag value={profile.environment} /><small className="path">{profile.remoteDirectory}</small></td>
            <td>{profile.composeService ?? profile.systemdService ?? (profile.deploymentType === 'TOMCAT' ? profile.remoteFileName : 'custom command')}<small>{TYPES[profile.deploymentType]}</small></td>
            <td className="end"><div className="row-actions">
              {profile.projectId === null ? <Button onClick={() => go('received')}>Received Files</Button> : <Button look="primary" onClick={() => go('build', { profileId: profile.id })}>Build & Deploy</Button>}
              <Button look="quiet" busy={busy} onClick={() => void act(async () => setOutput({ title: `Status of ${profile.name}`, text: await api.profilesStatus(profile.id) }))}>Status</Button>
              {profile.deploymentType !== 'CUSTOM' && <Button look="quiet" onClick={() => go('logs', { profileIds: [profile.id] })}>Log</Button>}
              <Button look="quiet" onClick={() => setEditing(profile)}>Edit</Button>
              <Button look="quiet" onClick={() => setRemoving(profile)}>Remove</Button>
            </div></td>
          </tr>
        ))}</tbody>
      </table>
    )}
    {editing && <ProfileForm initial={editing} projects={data.projects} servers={data.servers} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload() }} />}
    {reading && !missing && <StackSetup file={data.file} projects={data.projects.filter((item) => item.status === 'READY')} servers={data.servers} profiles={data.profiles} onClose={() => setReading(false)} onSaved={() => { if (target.fileId !== undefined) return go('received', { fileId: target.fileId }); setReading(false); void reload() }} />}
    {output && <Dialog wide title={output.title} onClose={() => setOutput(null)}><pre className="output">{output.text || 'The server returned nothing.'}</pre></Dialog>}
    {removing && (
      <Dialog title={`Remove ${removing.name}?`} onClose={() => setRemoving(null)} actions={<><Button onClick={() => setRemoving(null)}>Keep it</Button>
        <Button look="danger" busy={busy} onClick={() => void act(async () => { await api.profilesRemove(removing.id); setRemoving(null); await reload() })}>Remove profile</Button></>}>
        <p>The running service is not touched. Its history stays, but past deployments of this profile can no longer be rolled back from here.</p>
      </Dialog>
    )}
  </>
}

function ProfileForm({ initial, projects, servers, onClose, onSaved }: { initial: ProfileInput; projects: Project[]; servers: Server[]; onClose(): void; onSaved(): void }): ReactNode {
  const [form, setForm] = useState<ProfileInput>(initial)
  const [lists, setLists] = useState({ files: initial.composeFiles.join(', '), env: initial.composeEnvFiles.join(', '), maven: initial.mavenProfiles.join(', ') })
  const [containers, setContainers] = useState<RemoteContainer[] | null>(null)
  const [webApps, setWebApps] = useState<RemoteWebApp[] | null>(null)
  const [busy, act] = useAction()
  const { notify } = useShell()
  const set = <K extends keyof ProfileInput>(key: K, value: ProfileInput[K]): void => setForm((current) => ({ ...current, [key]: value }))
  const words = (key: 'composeProject' | 'composeService' | 'composeDirectory' | 'uploadDirectory' | 'buildName' | 'systemdService' | 'restartCommand' | 'statusCommand' | 'healthUrl' | 'expectedSpringProfile') =>
    ({ value: form[key] ?? '', onChange: (event: { target: { value: string } }) => set(key, event.target.value || null) })
  const project = projects.find((item) => item.id === form.projectId)
  const server = servers.find((item) => item.id === form.serverId)
  const resuggest = (nextProject: Project | undefined, modulePath: string, nextServer: Server | undefined): void => {
    if (form.id) setForm((current) => ({ ...current, projectId: nextProject?.id ?? null, modulePath, serverId: nextServer?.id ?? 0, environment: nextServer?.environment ?? current.environment }))
    else if (nextProject) setForm(suggest(nextProject, modulePath, nextServer))
  }
  const fill = (container: RemoteContainer): void => {
    const folder = container.workingDir?.replace(/(.)\/$/, '$1') ?? null
    const service = container.composeService
    const hint = project?.composeServices.find((item) => item.service === service && item.modulePath !== null)
    setForm((current) => ({
      ...current, deploymentType: 'DOCKER_COMPOSE', composeDirectory: folder, composeProject: container.composeProject, composeService: service,
      remoteDirectory: folder ? [folder, hint?.modulePath ?? current.modulePath].filter(Boolean).join('/') : current.remoteDirectory
    }))
    setLists({ ...lists, files: container.configFiles.join(', '), env: container.envFiles.join(', ') })
    setContainers(null)
  }
  const split = (text: string): string[] => text.split(',').map((item) => item.trim()).filter(Boolean)
  const save = (): Promise<boolean> => act(async () => {
    const { projectName: _a, projectPath: _b, serverName: _c, ...input } = form as DeploymentProfile
    await api.profilesSave({ ...input, composeFiles: split(lists.files), composeEnvFiles: split(lists.env), mavenProfiles: split(lists.maven) })
    notify('Profile saved')
    onSaved()
  })
  const docker = form.deploymentType === 'DOCKER_COMPOSE'
  const tomcat = form.deploymentType === 'TOMCAT'
  const setType = (type: ProfileInput['deploymentType']): void => setForm((current) => ({
    ...current, deploymentType: type, healthType: type === 'TOMCAT' ? 'TOMCAT' : type === 'DOCKER_COMPOSE' ? 'DOCKER' : current.healthType === 'TOMCAT' || current.healthType === 'DOCKER' ? 'HTTP' : current.healthType
  }))
  return (
    <Dialog wide title={form.id ? `Edit ${initial.name}` : 'Create deployment profile'} onClose={onClose} actions={<><Button onClick={onClose}>Cancel</Button><Button look="primary" busy={busy} onClick={() => void save()}>Save profile</Button></>}>
      <fieldset><legend>What goes where</legend><div className="form">
        <Field label="Clone"><select value={form.projectId ?? ''} onChange={(event) => { const next = projects.find((item) => item.id === Number(event.target.value)); resuggest(next, next ? next.modules.find((item) => item.deployable)?.path ?? '' : initial.modulePath, server) }}>{initial.projectId === null && <option value="">None, only received files</option>}{projects.map((item) => <option key={item.id} value={item.id}>{cloneName(item, projects)}</option>)}</select></Field>
        {form.projectId === null ? <Field label="Service" help="As the received file calls itself. A file of another service is refused."><input value={form.modulePath} onChange={(event) => set('modulePath', event.target.value)} /></Field>
        : <Field label="Service"><select value={form.modulePath} onChange={(event) => resuggest(project, event.target.value, server)}>{project?.modules.filter((item) => item.deployable).map((item) => <option key={item.path} value={item.path}>{item.path || project.name}</option>)}</select></Field>}
        <Field label="Server"><select value={form.serverId} onChange={(event) => resuggest(project, form.modulePath, servers.find((item) => item.id === Number(event.target.value)))}>{servers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
        <Field label="Environment" help="Production always asks you to type the profile name."><select value={form.environment} onChange={(event) => set('environment', event.target.value as ProfileInput['environment'])}>{environmentOptions}</select></Field>
        <Field label="Profile name" wide><input value={form.name} onChange={(event) => set('name', event.target.value)} /></Field>
      </div></fieldset>
      <fieldset><legend>On the server</legend><div className="form">
        <Field label="Runs with"><select value={form.deploymentType} onChange={(event) => setType(event.target.value as ProfileInput['deploymentType'])}>{Object.entries(TYPES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>
        {docker && <div className="field"><span className="label">Easiest way</span><Button busy={busy} disabled={!server?.hostFingerprint} onClick={() => void act(async () => setContainers(await api.serversContainers(form.serverId)))}>Fill from a running container</Button>
          {!server?.hostFingerprint && <small>Test the server connection first.</small>}</div>}
        {tomcat && <div className="field"><span className="label">Easiest way</span><Button busy={busy} disabled={!server?.hostFingerprint} onClick={() => void act(async () => setWebApps(await api.serversWebApps(form.serverId)))}>Fill from running Tomcat</Button>
          {!server?.hostFingerprint && <small>Test the server connection first.</small>}</div>}
        <Field label="Remote folder" help={docker ? 'The folder with the Dockerfile and the JAR.' : tomcat ? 'The webapps folder of Tomcat.' : 'The folder that holds the JAR or WAR.'}><input value={form.remoteDirectory} onChange={(event) => set('remoteDirectory', event.target.value)} /></Field>
        <Field label="Remote file name" help={tomcat ? 'The WAR in webapps. Tomcat takes the web address from this name.' : 'Must match what the server runs.'}><input value={form.remoteFileName} onChange={(event) => set('remoteFileName', event.target.value)} /></Field>
        {tomcat && <Field label="Upload folder" wide help="The new WAR and the last 5 backups go to a .deploy-manager folder in here. It must be outside webapps."><input placeholder="/root/builds" {...words('uploadDirectory')} /></Field>}
        {tomcat && <Field label="Name for new WARs" wide help={form.buildName ? `Every new WAR also stays in the upload folder, for example ${stampedName(form.buildName, new Date())}` : 'Date and 24-hour time are added. Empty keeps no named copy.'}><input placeholder="crm-api-backend-build-client" {...words('buildName')} /></Field>}
        {docker && <>
          <Field label="Compose folder"><input placeholder="/root/acme" {...words('composeDirectory')} /></Field>
          <Field label="Compose project" help="The stack name. It keeps other stacks on this server safe."><input placeholder="acme" {...words('composeProject')} /></Field>
          <Field label="Compose service"><input list="services" {...words('composeService')} /></Field>
          <datalist id="services">{[...new Set(project?.composeServices.map((item) => item.service))].map((name) => <option key={name} value={name} />)}</datalist>
          <Field label="Compose files" help="Separate with commas. Empty uses the default file."><input value={lists.files} onChange={(event) => setLists({ ...lists, files: event.target.value })} /></Field>
          <Field label="Env files" help="Separate with commas. Empty uses .env."><input value={lists.env} onChange={(event) => setLists({ ...lists, env: event.target.value })} /></Field>
          <Check label="Rebuild image" help="Keep on when the Dockerfile copies the JAR. A plain restart would keep running the old code." checked={form.rebuildImage} onChange={(value) => set('rebuildImage', value)} />
        </>}
        {form.deploymentType === 'SYSTEMD' && <Field label="systemd service"><input placeholder="crm-api.service" {...words('systemdService')} /></Field>}
        {form.deploymentType === 'CUSTOM' && <>
          <Field label="Restart command" wide help="Runs on the server exactly as written."><input {...words('restartCommand')} /></Field>
          <Field label="Status command" wide help="Optional. Must return 0 when the service is up."><input {...words('statusCommand')} /></Field>
        </>}
      </div></fieldset>
      <fieldset><legend>How to know it worked</legend><div className="form">
        {tomcat ? <div className="field"><span className="label">Health check</span><span>Tomcat log, then the web address</span><small>Any answer except 404 or a server error counts. A login page is fine.</small></div>
        : <Field label="Health check"><select value={form.healthType} onChange={(event) => set('healthType', event.target.value as ProfileInput['healthType'])}>
          {docker && <option value="DOCKER">Docker health check</option>}<option value="HTTP">Web address answers</option><option value="TCP">Port is open</option><option value="RUNNING">Process stays up (weakest)</option></select></Field>}
        <Field label="Wait at most (seconds)" help="Your services can need 5 to 8 minutes."><input type="number" min={10} max={3600} value={form.healthTimeoutSeconds} onChange={(event) => set('healthTimeoutSeconds', Number(event.target.value))} /></Field>
        {(form.healthType === 'HTTP' || tomcat) && <Field label="Health address" wide help="Opened from the server itself, so localhost is the server."><input {...words('healthUrl')} /></Field>}
        {form.healthType === 'TCP' && <Field label="Port" help={docker ? 'The port inside the container.' : undefined}><input type="number" min={1} max={65535} value={form.healthPort ?? ''} onChange={(event) => set('healthPort', event.target.value ? Number(event.target.value) : null)} /></Field>}
        {project && project.profiles.length > 0 && <Field label="Maven profiles" help={`Used for every build with this profile. Available: ${project.profiles.join(', ')}.`}><input value={lists.maven} onChange={(event) => setLists({ ...lists, maven: event.target.value })} /></Field>}
        <Field label="Client (Spring profile)" help="The client this app belongs to, for example clientone. A file for any other client is refused."><input {...words('expectedSpringProfile')} /></Field>
        <Check label="Roll back automatically" help="If the new version is not healthy in time, put the old one back." checked={form.autoRollback} onChange={(value) => set('autoRollback', value)} />
      </div></fieldset>
      {webApps && <Dialog wide title={`Choose the app on ${server?.name}`} onClose={() => setWebApps(null)}>{webApps.length === 0 ? <p>No running Tomcat with a WAR was found.</p> : (
        <table><thead><tr><th>WAR</th><th>Client</th><th>Folder</th><th>Size</th><th>Last changed</th><th><span className="hidden">Use</span></th></tr></thead>
          <tbody>{webApps.map((item) => <tr key={`${item.directory}/${item.fileName}`}><td><strong>{item.fileName}</strong><small>{item.url}</small></td><td>{item.springProfile ?? 'not stated'}</td><td className="path">{item.directory}</td><td className="nowrap">{megabytes(item.size)}</td><td>{when(item.modifiedAt)}</td>
            <td className="end"><Button onClick={() => { setForm((current) => ({ ...current, remoteDirectory: item.directory, remoteFileName: item.fileName, healthUrl: item.url ?? current.healthUrl, expectedSpringProfile: item.springProfile, uploadDirectory: current.uploadDirectory ?? item.uploadDirectory, buildName: item.buildName })); setWebApps(null) }}>Use this</Button></td></tr>)}</tbody></table>)}</Dialog>}
      {containers && <Dialog wide title={`Choose the container on ${server?.name}`} onClose={() => setContainers(null)}><ContainerTable list={containers} onPick={fill} /></Dialog>}
    </Dialog>
  )
}

function stacksOf(containers: RemoteContainer[]): RemoteStack[] {
  const found = new Map<string, RemoteStack>()
  for (const item of containers) {
    if (item.composeProject && item.workingDir && item.configFiles.length > 0) {
      found.set(item.composeProject, { composeProject: item.composeProject, composeDirectory: item.workingDir.replace(/(.)\/$/, '$1'), composeFiles: item.configFiles, composeEnvFiles: item.envFiles })
    }
  }
  return [...found.values()].sort((a, b) => a.composeProject.localeCompare(b.composeProject))
}

/** Reads what runs on the server and creates the profiles for it, so nobody types folders and file names. */
function StackSetup({ file, projects, servers, profiles, onClose, onSaved }: { /** The received file that needs a place to go. It needs no clone. */ file: ReceivedFile | undefined; projects: Project[]; servers: Server[]; profiles: DeploymentProfile[]; onClose(): void; onSaved(): void }): ReactNode {
  const [serverId, setServerId] = useState(servers.find((item) => item.hostFingerprint)?.id ?? servers[0]!.id)
  const [projectId, setProjectId] = useState<number | null>(null)
  /** "docker:<stack>" or "tomcat:<path of the WAR>" */
  const [source, setSource] = useState('')
  const [upload, setUpload] = useState('')
  const [buildName, setBuildName] = useState('')
  const [name, setName] = useState('')
  const [chosen, setChosen] = useState<string[]>([])
  const [busy, act] = useAction()
  const { notify } = useShell()
  const server = servers.find((item) => item.id === serverId)!
  const project = projects.find((item) => item.id === projectId)
  const fileOnly = projectId === null ? file : undefined
  const service = file?.received.artifactId ?? ''
  /** The same rules as for real profiles, so nobody sets up a place that then refuses the file. */
  const fitsAt = (places: { name: string | null; client: string | null }[]): ReceivedFit[] => fileOnly ? fitsOf(fileOnly, [...places.map(({ name, client }): FitPlace => ({
    id: 0, name: '', serverName: '', environment: server.environment, projectId: null, projectPath: '', modulePath: service, remoteFileName: name ?? '', expectedSpringProfile: client
  })), ...profiles], projects) : []
  const containers = useData(async () => (server.hostFingerprint ? { serverId, stacks: stacksOf(await api.serversContainers(serverId)) } : null), [serverId])
  const stacks = containers.data?.serverId === serverId ? containers.data.stacks : []
  const stack = stacks.find((item) => `docker:${item.composeProject}` === source)
  const tomcat = useData(async () => (server.hostFingerprint ? { serverId, apps: await api.serversWebApps(serverId) } : null), [serverId])
  const apps = tomcat.data?.serverId === serverId ? tomcat.data.apps : []
  const pathOf = (item: RemoteWebApp): string => `${item.directory}/${item.fileName}`
  const app = apps.find((item) => `tomcat:${pathOf(item)}` === source)
  const war = project?.modules.find((item) => item.deployable && item.packaging === 'war')
  const known = app && (project || fileOnly) && profiles.find((item) => item.serverId === serverId && item.projectId === projectId && item.deploymentType === 'TOMCAT' && `${item.remoteDirectory}/${item.remoteFileName}` === pathOf(app))
  const refused = !app ? null
    : fileOnly ? fitsAt(apps.map((item) => ({ name: item.fileName, client: item.springProfile })))[apps.indexOf(app)]!.problem
      : project && !war ? `${project.name} does not build a WAR, so it cannot replace ${app.fileName}.` : null
  const usable = !!app && !refused && !known && !!(fileOnly || war)
  const appReady = usable && !!app.url && upload.trim() !== '' && name.trim() !== ''
  const pick = (value: string): void => {
    setSource(value)
    const next = apps.find((item) => `tomcat:${pathOf(item)}` === value)
    if (next) { setUpload(next.uploadDirectory ?? ''); setBuildName(next.buildName ?? ''); setName(next.fileName.replace(/\.war$/i, '')) }
  }
  // With a client in the file there is often only one app it can be for.
  useEffect(() => {
    const own = apps.filter((item) => file?.artifactBakedProfile && item.springProfile === file.artifactBakedProfile)
    if (own.length === 1 && source === '') pick(`tomcat:${pathOf(own[0]!)}`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tomcat.data])
  const wanted = stack && (project || fileOnly) ? `${serverId}/${stack.composeProject}/${projectId}` : null
  const services = useData(async () => (stack && wanted ? { key: wanted, rows: await api.serversStack(serverId, projectId, stack) } : null), [wanted])
  const rows = services.data?.key === wanted ? services.data?.rows ?? null : null
  const exists = (row: StackService): boolean => profiles.some((item) => item.serverId === serverId && item.projectId === projectId && item.composeProject === stack?.composeProject && item.composeService === row.service)
  const rowFits = fitsAt((rows ?? []).map((row) => ({ name: row.remoteFileName, client: null })))
  const fitOf = (row: StackService): ReceivedFit => rowFits[rows!.indexOf(row)]!
  const possible = (row: StackService): boolean => (fileOnly ? row.remoteFileName !== null && !fitOf(row).problem : row.modulePath !== null)
  useEffect(() => {
    const ready = rows?.filter((row) => possible(row) && !row.problem && !exists(row)) ?? []
    // One file replaces one service.
    const sure = ready.filter((row) => fileOnly && !fitOf(row).warning)
    const own = ready.find((row) => row.service === service) ?? (sure.length === 1 ? sure[0] : undefined)
    setChosen((fileOnly ? (own ? [own] : []) : ready).map((row) => row.service))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows])

  const saveApp = (): Promise<boolean> => act(async () => {
    await api.profilesSave({
      name: name.trim(), projectId, modulePath: fileOnly ? service : war!.path, serverId, environment: server.environment, deploymentType: 'TOMCAT',
      remoteDirectory: app!.directory, remoteFileName: app!.fileName, uploadDirectory: upload.trim(), buildName: buildName.trim() || null, healthType: 'TOMCAT', healthUrl: app!.url, healthPort: null, healthTimeoutSeconds: 600,
      autoRollback: true, expectedSpringProfile: app!.springProfile, mavenProfiles: [], composeProject: null, composeDirectory: null, composeService: null, composeFiles: [], composeEnvFiles: [],
      rebuildImage: true, systemdService: null, restartCommand: null, statusCommand: null
    })
    notify('1 profile created')
    onSaved()
  })
  const save = (): Promise<boolean> => act(async () => {
    const names = new Set(profiles.map((item) => item.name))
    for (const row of rows!.filter((item) => chosen.includes(item.service))) {
      const name = `${stack!.composeProject} ${row.service}`
      await api.profilesSave({
        ...stack!, uploadDirectory: null, buildName: null, name: names.has(name) ? `${name} (${project?.name ?? 'received files'})` : name, projectId, modulePath: fileOnly ? service : row.modulePath!, serverId, environment: server.environment, deploymentType: 'DOCKER_COMPOSE',
        remoteDirectory: row.remoteDirectory!, remoteFileName: row.remoteFileName!, composeService: row.service, rebuildImage: true, systemdService: null, restartCommand: null, statusCommand: null,
        healthType: row.hasHealthCheck ? 'DOCKER' : row.port ? 'TCP' : 'RUNNING', healthUrl: null, healthPort: row.hasHealthCheck ? null : row.port, healthTimeoutSeconds: 600,
        autoRollback: true, expectedSpringProfile: null, mavenProfiles: row.mavenProfiles
      })
    }
    notify(chosen.length === 1 ? '1 profile created' : `${chosen.length} profiles created`)
    onSaved()
  })
  return (
    <Dialog wide title="Set up from server" onClose={onClose} actions={<><Button onClick={onClose}>Cancel</Button>
      {app ? <Button look="primary" busy={busy} disabled={!appReady} onClick={() => void saveApp()}>Create profile</Button>
      : <Button look="primary" busy={busy} disabled={chosen.length === 0} onClick={() => void save()}>{chosen.length === 0 ? 'Create profiles' : `Create ${chosen.length} ${chosen.length === 1 ? 'profile' : 'profiles'}`}</Button>}</>}>
      <p>{file ? <>Choose what <span className="path">{file.artifactName}</span> replaces. This only reads the server. You do not need the project of the other developer on this PC.</> : 'This only reads the server. Choose what runs there and the clone that builds it.'}</p>
      <div className="form thirds">
        <Field label="Server"><select value={serverId} onChange={(event) => { setServerId(Number(event.target.value)); setSource('') }}>{servers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
        <Field label="What runs there"><select value={source} disabled={stacks.length + apps.length === 0} onChange={(event) => pick(event.target.value)}>
          <option value="">{containers.loading || tomcat.loading ? 'Reading the server…' : stacks.length + apps.length === 0 ? 'Nothing found' : 'Choose an app'}</option>
          {apps.length > 0 && <optgroup label="Tomcat apps">{apps.map((item) => <option key={pathOf(item)} value={`tomcat:${pathOf(item)}`}>{item.fileName}{item.springProfile ? `, client ${item.springProfile}` : ''}</option>)}</optgroup>}
          {stacks.length > 0 && <optgroup label="Docker stacks">{stacks.map((item) => <option key={item.composeProject} value={`docker:${item.composeProject}`}>{item.composeProject}, {item.composeDirectory}</option>)}</optgroup>}</select></Field>
        <Field label="Built from clone"><select value={projectId ?? ''} onChange={(event) => setProjectId(event.target.value ? Number(event.target.value) : null)}>
          <option value="">{file ? 'No clone, only received files' : 'Choose a clone'}</option>{projects.map((item) => <option key={item.id} value={item.id}>{cloneName(item, projects)}{item.git?.branch ? ` (${item.git.branch})` : ''}</option>)}</select></Field>
      </div>
      {!server.hostFingerprint && <Problem text="Test the connection to this server first, on the Servers screen." />}
      <Problem text={containers.error ?? tomcat.error ?? services.error} />
      <Problem text={refused} />
      {app && !app.url && <Problem text="Tomcat has no plain HTTP port. Use Create one by hand and type the health address." />}
      {known && <p className="muted">This app is already set up as {known.name}.</p>}
      {usable && <>
        <dl className="facts">
          <dt>Replaces</dt><dd className="path">{pathOf(app)}</dd>
          <dt>With</dt><dd className="path">{fileOnly?.artifactName ?? (fileOf(war?.expectedArtifact) || 'the WAR of this clone')}, renamed to {app.fileName}</dd>
          <dt>Client</dt><dd>{app.springProfile ? `${app.springProfile}. A file for any other client is refused.` : 'The live WAR does not say which client it is for.'}</dd>
          <dt>Works when</dt><dd className="path">{app.url} answers</dd>
        </dl>
        <div className="form">
          <Field label="Profile name" help={server.environment === 'PRODUCTION' ? 'You type this name to confirm every deployment.' : undefined}><input value={name} onChange={(event) => setName(event.target.value)} /></Field>
          <Field label="Upload folder" help="The new WAR and the last 5 backups go here. It must be outside webapps."><input placeholder="/root/builds" value={upload} onChange={(event) => setUpload(event.target.value)} /></Field>
          <Field label="Name for new WARs" wide help={buildName.trim() ? `Every new WAR also stays in the upload folder, for example ${stampedName(buildName.trim(), new Date())}` : 'Date and 24-hour time are added. Empty keeps no named copy.'}><input value={buildName} onChange={(event) => setBuildName(event.target.value)} /></Field>
        </div>
      </>}
      {wanted && !rows && !services.error && <p className="muted" role="status">{fileOnly ? 'Reading the services…' : 'Comparing the server with your clone…'}</p>}
      {rows && fileOnly && !rows.some(possible) && <Problem text="This file does not fit any service in this stack." />}
      {rows && project && rows.every((row) => row.modulePath === null) && <Problem text={`${project.name} does not build this stack. ${rows[0]?.problem ?? ''}`} />}
      {rows && (
        <table>
          <thead><tr><th><span className="hidden">Create</span></th><th>Service</th><th>File on the server</th><th>Built by</th><th>Now</th></tr></thead>
          <tbody>{rows.map((row) => {
            const done = exists(row)
            return (
              <tr key={row.service}>
                <td><input type={fileOnly ? 'radio' : 'checkbox'} aria-label={`Create a profile for ${row.service}`} disabled={!possible(row) || done} checked={chosen.includes(row.service)}
                  onChange={(event) => setChosen((current) => (fileOnly ? [row.service] : event.target.checked ? [...current, row.service] : current.filter((item) => item !== row.service)))} /></td>
                <td><strong>{row.service}</strong>{done && <small>already set up</small>}</td>
                <td className="path">{row.remoteDirectory ? `${row.remoteDirectory}/${row.remoteFileName}` : ''}</td>
                <td>{fileOnly ? 'Another developer' : row.modulePath !== null && (row.modulePath || project?.name)}{row.mavenProfiles.length > 0 && <small>Maven profile {row.mavenProfiles.join(', ')}</small>}{(row.problem ?? (fileOnly && fitOf(row).problem)) && <small className="warn">{row.problem ?? fitOf(row).problem}</small>}</td>
                <td>{row.status ?? 'not running'}</td>
              </tr>
            )
          })}</tbody>
        </table>
      )}
    </Dialog>
  )
}
