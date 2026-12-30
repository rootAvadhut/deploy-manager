import { type ReactNode } from 'react'
import { api, duration, when } from '../lib/client'
import { useData, useRuns, useShell } from '../lib/hooks'
import { Button, Empty, EnvironmentTag, PageHeader, Problem, StatusTag, Waiting } from '../components/ui'

export function Dashboard(): ReactNode {
  const { finished, runs } = useRuns()
  const { go } = useShell()
  const { data, error } = useData(async () => {
    const [summary, profiles, projects, deployments] = await Promise.all([api.dashboard(), api.profilesList(), api.projectsList(), api.deploymentsList()])
    return { summary, projects, targets: profiles.map((profile) => ({ profile, project: projects.find((item) => item.id === profile.projectId), last: deployments.find((item) => item.profileId === profile.id) })) }
  }, [finished])
  if (!data) return <Waiting error={error} />
  const { summary, targets } = data
  const running = runs.filter((run) => run.status === 'RUNNING').length
  const counts: [string, number, string][] = [
    ['Projects', summary.projects, ''], ['Servers', summary.servers, ''], ['Running now', running, running ? 'live' : ''],
    ['Deployments succeeded', summary.deploymentsSucceeded, ''], ['Deployments failed', summary.deploymentsFailed, summary.deploymentsFailed ? 'bad' : '']
  ]
  const next = summary.projects === 0 ? { text: 'Start by scanning the folder that holds your projects.', label: 'Add projects', page: 'projects' as const }
    : summary.servers === 0 ? { text: 'Your projects are ready to build. Add a server to deploy them.', label: 'Add a server', page: 'servers' as const }
      : { text: 'Connect a project to a server once. After that, a deployment is one button.', label: 'Create a deployment profile', page: 'profiles' as const }
  return <>
    <PageHeader title="Dashboard"><Button look="primary" onClick={() => go('build')}>Open Build Manager</Button></PageHeader>
    <Problem text={error} />
    <dl className="counts">{counts.map(([label, value, tone]) => <div key={label} className={tone}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {targets.length === 0 ? <Empty title="Nothing to deploy yet" action={<Button look="primary" onClick={() => go(next.page)}>{next.label}</Button>}>{next.text}</Empty> : (
      <section>
        <h2>Where you deploy</h2>
        <table>
          <thead><tr><th>Profile</th><th>Clone and branch</th><th>Server</th><th>Last deployment</th><th><span className="hidden">Action</span></th></tr></thead>
          <tbody>{targets.map(({ profile, project, last }) => (
            <tr key={profile.id}>
              <td><strong>{profile.name}</strong></td>
              <td>{profile.projectName}<small>{profile.projectId === null ? 'only received files' : project?.git?.branch ?? 'no branch'}{project?.git?.dirtyFiles ? `, ${project.git.dirtyFiles} uncommitted` : ''}</small></td>
              <td>{profile.serverName} <EnvironmentTag value={profile.environment} /></td>
              <td>{last ? <><StatusTag value={last.status} /><small>{last.kind === 'ROLLBACK' ? 'Rollback, ' : ''}{when(last.startedAt)}</small></> : <span className="muted">Never</span>}</td>
              <td className="end">{profile.projectId === null ? <Button onClick={() => go('received')}>Received Files</Button> : <Button look="primary" onClick={() => go('build', { profileId: profile.id })}>Build & Deploy</Button>}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>
    )}
    <section>
      <h2>Recent builds</h2>
      {summary.recentBuilds.length === 0 ? <p className="muted">No builds yet.</p> : (
        <table>
          <thead><tr><th>Module</th><th>Branch</th><th>Result</th><th>Time</th><th>Started</th></tr></thead>
          <tbody>{summary.recentBuilds.map((build) => (
            <tr key={build.id}><td><strong>{build.projectName}</strong><small className="path">{build.projectPath}</small></td><td>{build.branch ?? '(none)'}</td><td><StatusTag value={build.status} /></td><td>{duration(build.durationMs)}</td><td>{when(build.startedAt)}</td></tr>
          ))}</tbody>
        </table>
      )}
    </section>
  </>
}
