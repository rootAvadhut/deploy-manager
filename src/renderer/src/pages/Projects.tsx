import { useState, type ReactNode } from 'react'
import { FolderOpen, GitBranch, Trash2 } from 'lucide-react'
import type { DiscoveredProject, Project } from '@shared/types'
import { api } from '../lib/client'
import { useAction, useData, useShell } from '../lib/hooks'
import { Button, Dialog, Empty, Field, PageHeader, Problem, Waiting } from '../components/ui'

const services = (project: DiscoveredProject | Project): string => { const n = project.modules.filter((module) => module.deployable).length; return `${n} ${n === 1 ? 'service' : 'services'}` }

export function Projects(): ReactNode {
  const { data, error, reload, loading } = useData(() => api.projectsList())
  const [found, setFound] = useState<{ root: string; projects: DiscoveredProject[] } | null>(null)
  const [branching, setBranching] = useState<Project | null>(null)
  const [removing, setRemoving] = useState<Project | null>(null)
  const [busy, act] = useAction()
  const { go, notify } = useShell()
  const scan = (): Promise<boolean> => act(async () => {
    const root = await api.pickDirectory()
    if (root) setFound({ root, projects: await api.projectsScan(root) })
  })
  return <>
    <PageHeader title="Projects">
      <Button busy={loading} onClick={() => void reload()}>Refresh</Button>
      <Button look="primary" busy={busy} onClick={() => void scan()}>{busy ? 'Scanning…' : 'Scan a folder'}</Button>
    </PageHeader>
    {data ? <Problem text={error} /> : <Waiting error={error} />}
    {data?.length === 0 && <Empty title="No projects yet" action={<Button look="primary" busy={busy} onClick={() => void scan()}>Scan a folder</Button>}>Choose the folder or drive that holds your clones. You pick which ones to add, and nothing in them is changed.</Empty>}
    {data && data.length > 0 && (
      <table>
        <thead><tr><th>Project</th><th>Git branch</th><th>Latest commit</th><th>Build tool</th><th>Status</th><th><span className="hidden">Actions</span></th></tr></thead>
        <tbody>{data.map((project) => (
          <tr key={project.id}>
            <td className="name"><strong>{project.name}</strong><small className="path">{project.path}</small></td>
            <td>{project.git?.branch ?? <span className="muted">none</span>}{project.git && project.git.dirtyFiles > 0 && <small className="warn">{project.git.dirtyFiles} uncommitted {project.git.dirtyFiles === 1 ? 'file' : 'files'}</small>}</td>
            <td className="commit" title={project.git?.commitMessage ?? ''}>{project.git?.commitShort}<small>{project.git?.commitMessage}</small></td>
            <td>{project.buildTool === 'MAVEN' ? 'Maven' : 'Gradle'}<small className="nowrap">{services(project)}</small></td>
            <td>{project.status === 'READY' ? <span className="status success">Ready</span> : <span className="status failed" title={project.statusMessage ?? ''}>{project.status === 'MISSING' ? 'Folder missing' : 'Error'}</span>}</td>
            <td className="end"><div className="row-actions">
              <Button disabled={project.status !== 'READY'} onClick={() => go('build', { projectId: project.id })}>Build</Button>
              <Button look="quiet" title="Switch branch" aria-label="Switch branch" disabled={!project.git} onClick={() => setBranching(project)}><GitBranch size={17} /></Button>
              <Button look="quiet" title="Open folder" aria-label="Open folder" disabled={project.status === 'MISSING'} onClick={() => void act(() => api.openFolder(project.path))}><FolderOpen size={17} /></Button>
              <Button look="quiet" title="Remove from list" aria-label="Remove from list" onClick={() => setRemoving(project)}><Trash2 size={17} /></Button>
            </div></td>
          </tr>
        ))}</tbody>
      </table>
    )}
    {found && <ScanResult {...found} onClose={() => setFound(null)} onAdded={(count) => { setFound(null); notify(`Added ${count} ${count === 1 ? 'project' : 'projects'}`); void reload() }} />}
    {branching && <SwitchBranch project={branching} onClose={() => setBranching(null)} onDone={() => { setBranching(null); void reload() }} />}
    {removing && (
      <Dialog title={`Remove ${removing.name}?`} onClose={() => setRemoving(null)} actions={<><Button onClick={() => setRemoving(null)}>Keep it</Button>
        <Button look="danger" busy={busy} onClick={() => void act(async () => { await api.projectsRemove(removing.id); setRemoving(null); await reload() })}>Remove from list</Button></>}>
        <p>This removes the project and its deployment profiles from Deploy Manager. Your folder and code are not touched, and the history stays.</p>
      </Dialog>
    )}
  </>
}

function ScanResult({ root, projects, onClose, onAdded }: { root: string; projects: DiscoveredProject[]; onClose(): void; onAdded(count: number): void }): ReactNode {
  const fresh = projects.filter((project) => !project.registered)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [busy, act] = useAction()
  const toggle = (path: string): void => setChosen((current) => { const next = new Set(current); if (!next.delete(path)) next.add(path); return next })
  return (
    <Dialog wide title={`Found ${projects.length} projects in ${root}`} onClose={onClose} actions={<>
      <Button look="quiet" onClick={() => setChosen(chosen.size === fresh.length ? new Set() : new Set(fresh.map((project) => project.path)))}>{chosen.size === fresh.length && fresh.length > 0 ? 'Select none' : 'Select all'}</Button>
      <span className="spacer" /><Button onClick={onClose}>Cancel</Button>
      <Button look="primary" busy={busy} disabled={chosen.size === 0} onClick={() => void act(async () => { await api.projectsRegister([...chosen]); onAdded(chosen.size) })}>Add {chosen.size || ''} selected</Button></>}>
      {projects.length === 0 ? <p>No Maven or Gradle projects here. Try a folder higher up, or raise the scan depth in Settings.</p> : (
        <ul className="pick">{projects.map((project) => (
          <li key={project.path}><label>
            <input type="checkbox" disabled={project.registered} checked={project.registered || chosen.has(project.path)} onChange={() => toggle(project.path)} />
            <span><strong>{project.name}</strong> <span className="muted">{services(project)}{project.registered ? ', already added' : ''}</span><small className="path">{project.path}</small></span>
            <span className="branch">{project.git?.branch ?? 'no Git'}</span>
          </label></li>
        ))}</ul>
      )}
    </Dialog>
  )
}

function SwitchBranch({ project, onClose, onDone }: { project: Project; onClose(): void; onDone(): void }): ReactNode {
  const { data, error } = useData(() => api.projectsBranches(project.id), [project.id])
  const [branch, setBranch] = useState('')
  const [busy, act] = useAction()
  return (
    <Dialog title={`Switch branch in ${project.name}`} onClose={onClose} actions={<><Button onClick={onClose}>Cancel</Button>
      <Button look="primary" busy={busy} disabled={!branch} onClick={() => void act(async () => { await api.projectsSwitchBranch(project.id, branch, true); onDone() })}>Switch branch</Button></>}>
      <Problem text={error} />
      <p>This changes the files in <span className="path">{project.path}</span>. It is refused when you have uncommitted changes, so nothing can be lost.</p>
      <Field label="Branch" help={`Now on ${project.git?.branch ?? 'no branch'}`} wide>
        <select value={branch} onChange={(event) => setBranch(event.target.value)}><option value="">Choose a local branch</option>{data?.filter((name) => name !== project.git?.branch).map((name) => <option key={name}>{name}</option>)}</select>
      </Field>
    </Dialog>
  )
}
