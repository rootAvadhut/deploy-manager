import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { CircleHelp, Download, FolderGit2, Hammer, History, Inbox, LayoutDashboard, Moon, ScrollText, Route, Server, Settings as Cog, Sun, X } from 'lucide-react'
import type { RunState, Settings } from '@shared/types'
import { api, textOf } from './lib/client'
import { RunsProvider, ShellContext, useRuns, useShell, useUpdate, type Page, type Target } from './lib/hooks'
import { LogsProvider } from './lib/logs'
import { OnTop } from './components/ui'
import { BuildManager } from './pages/BuildManager'
import { Dashboard } from './pages/Dashboard'
import { HistoryPage } from './pages/History'
import { Logs } from './pages/Logs'
import { Profiles } from './pages/Profiles'
import { Projects } from './pages/Projects'
import { ReceivedFiles } from './pages/Received'
import { Servers } from './pages/Servers'
import { SettingsPage } from './pages/Settings'

const NAV: [Page, string, typeof Server][] = [
  ['dashboard', 'Dashboard', LayoutDashboard], ['projects', 'Projects', FolderGit2], ['build', 'Build Manager', Hammer], ['received', 'Received Files', Inbox], ['servers', 'Servers', Server],
  ['profiles', 'Deployment Profiles', Route], ['logs', 'Logs', ScrollText], ['history', 'Deployment History', History], ['settings', 'Settings', Cog], ['help', 'Help', CircleHelp]
]

interface Toast { id: number; text: string; kind: 'good' | 'bad' }

/** On its own, so that only this button is drawn again while a new version downloads. */
function UpdateButton(): ReactNode {
  const update = useUpdate()
  const { notify } = useShell()
  return update?.state === 'READY' && <button type="button" className="update" title="The app closes, installs the new version and starts again" onClick={() => api.updateInstall().catch((error) => notify(textOf(error), 'bad'))}><Download size={17} aria-hidden="true" />Update to {update.next}</button>
}

export function App(): ReactNode {
  const [place, setPlace] = useState<{ page: Page; target: Target; visit: number }>({ page: 'dashboard', target: {}, visit: 0 })
  const [toasts, setToasts] = useState<Toast[]>([])
  const [settings, setSettings] = useState<Settings | null>(null)

  const clearErrors = useCallback(() => setToasts((current) => current.filter((toast) => toast.kind === 'good')), [])
  const go = useCallback((page: Page, target: Target = {}) => { setPlace((current) => ({ page, target, visit: current.visit + 1 })); clearErrors() }, [clearErrors])
  const notify = useCallback((text: string, kind: 'good' | 'bad' = 'good') => {
    const id = Date.now() + Math.random()
    setToasts((current) => [...current.slice(-3), { id, text, kind }])
    setTimeout(() => setToasts((current) => current.filter((toast) => toast.id !== id)), kind === 'bad' ? 12_000 : 4_000)
  }, [])
  useEffect(() => { api.settingsGet().then(setSettings).catch((error) => notify(textOf(error), 'bad')) }, [notify])
  useEffect(() => { document.documentElement.dataset['theme'] = settings?.theme ?? 'dark' }, [settings?.theme])
  const shell = useMemo(() => ({ go, notify, clearErrors }), [go, notify, clearErrors])
  const saveSettings = async (next: Settings): Promise<void> => setSettings(await api.settingsSave(next))

  const page = {
    dashboard: () => <Dashboard />, projects: () => <Projects />, build: () => <BuildManager target={place.target} />, received: () => <ReceivedFiles target={place.target} />, servers: () => <Servers />,
    profiles: () => <Profiles target={place.target} />, logs: () => <Logs target={place.target} />, history: () => <HistoryPage target={place.target} />,
    settings: () => (settings ? <SettingsPage settings={settings} onSave={saveSettings} /> : null),
    // A page of its own without any access to the app. It is the same file that people can open in a browser.
    help: () => <iframe className="help" src="guide.html" title="User guide" sandbox="allow-scripts" />
  }[place.page]

  return (
    <ShellContext.Provider value={shell}>
      <RunsProvider><LogsProvider>
        <div className="app">
          <nav aria-label="Main">
            <div className="brand">Deploy Manager</div>
            {NAV.map(([key, label, Icon]) => (
              <button key={key} type="button" className={place.page === key ? 'current' : ''} aria-current={place.page === key ? 'page' : undefined} onClick={() => go(key)}><Icon size={17} aria-hidden="true" />{label}</button>
            ))}
            <span className="spacer" />
            <UpdateButton />
            {settings && (
              <button type="button" onClick={() => saveSettings({ ...settings, theme: settings.theme === 'dark' ? 'light' : 'dark' }).catch((error) => notify(textOf(error), 'bad'))}>
                {settings.theme === 'dark' ? <Sun size={17} aria-hidden="true" /> : <Moon size={17} aria-hidden="true" />}{settings.theme === 'dark' ? 'Light theme' : 'Dark theme'}
              </button>
            )}
          </nav>
          <main key={`${place.page}-${place.visit}`}>{page()}</main>
          <RunBar page={place.page} />
        </div>
        <OnTop><div className="toasts" role="status">
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast ${toast.kind}`}>{toast.text}
              <button type="button" className="icon" aria-label="Dismiss" onClick={() => setToasts((current) => current.filter((item) => item.id !== toast.id))}><X size={15} /></button>
            </div>
          ))}
        </div></OnTop>
      </LogsProvider></RunsProvider>
    </ShellContext.Provider>
  )
}

/** Shows a running build or deployment on every other screen. */
function RunBar({ page }: { page: Page }): ReactNode {
  const { runs } = useRuns()
  const { go } = useShell()
  const home = (run: RunState): Page => (run.kind === 'RECEIVE' ? 'received' : 'build')
  const active = runs.filter((run) => run.status === 'RUNNING' && home(run) !== page)
  if (active.length === 0) return null
  return (
    <aside className="run-bar" aria-label="Running now">
      {active.map((run) => {
        const step = run.steps.find((item) => item.status === 'RUNNING')
        return <button key={run.id} type="button" onClick={() => go(home(run), { runId: run.id })}><strong>{run.title}</strong><span>{step ? `${step.label}${step.detail ? `: ${step.detail}` : ''}` : 'Starting'}</span></button>
      })}
    </aside>
  )
}
