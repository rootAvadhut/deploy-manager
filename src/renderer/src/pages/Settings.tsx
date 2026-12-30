import { useState, type ReactNode } from 'react'
import type { Settings, UpdateState } from '@shared/types'
import { api, when } from '../lib/client'
import { useAction, useData, useShell, useUpdate } from '../lib/hooks'
import { Button, Check, Field, PageHeader, Problem } from '../components/ui'

const updateText = ({ state, next, percent, problem, checkedAt }: UpdateState): string => ({
  OFF: 'This copy was not installed with the installer, so it cannot update itself.', CHECKING: 'Looking for a new version…', DOWNLOADING: `Downloading version ${next}, ${percent}%`,
  READY: `Version ${next} is ready. It is installed when you press Update, or when you close the app.`, FAILED: problem ?? '', CURRENT: checkedAt ? `This is the newest version. Checked ${when(checkedAt)}.` : ''
})[state]

export function SettingsPage({ settings, onSave }: { settings: Settings; onSave(settings: Settings): Promise<void> }): ReactNode {
  const [form, setForm] = useState(settings)
  const { data: tools, error, reload } = useData(() => api.toolsDetect())
  const [busy, act] = useAction()
  const { notify } = useShell()
  const update = useUpdate()
  const set = <K extends keyof Settings>(key: K, value: Settings[K]): void => setForm((current) => ({ ...current, [key]: value }))
  return <>
    <PageHeader title="Settings"><Button look="primary" busy={busy} onClick={() => void act(async () => { await onSave({ ...form, theme: settings.theme }); notify('Settings saved'); await reload() })}>Save settings</Button></PageHeader>
    <Problem text={error} />
    <fieldset><legend>Build tools</legend><div className="form">
      <Field label="JDK" help={tools?.javaHome ? `Using ${tools.javaVersion} from ${tools.javaHome}` : 'No JDK was found. Choose one.'}>
        <select value={form.javaHome ?? ''} onChange={(event) => set('javaHome', event.target.value || null)}><option value="">Automatic</option>{tools?.jdks.map((jdk) => <option key={jdk.path} value={jdk.path}>{jdk.version} ({jdk.path})</option>)}</select></Field>
      <Field label="Maven folder" help={tools?.mavenHome ? `Using ${tools.mavenVersion} from ${tools.mavenHome}` : 'Maven was not found. Choose its folder.'}>
        <input readOnly placeholder="Automatic. Click to choose" value={form.mavenHome ?? ''} onClick={() => void act(async () => { const path = await api.pickDirectory(); if (path) set('mavenHome', path) })} /></Field>
      <Check label="Prefer the project's own Maven wrapper" help="Uses mvnw when a project has one. The first run downloads that Maven version." checked={form.preferWrapper} onChange={(value) => set('preferWrapper', value)} />
      {form.mavenHome && <Button look="quiet" onClick={() => set('mavenHome', null)}>Use automatic Maven</Button>}
    </div></fieldset>
    <fieldset><legend>Scanning and storage</legend><div className="form">
      <Field label="Scan depth" help="How many folder levels to search for projects."><input type="number" min={1} max={10} value={form.scanDepth} onChange={(event) => set('scanDepth', Number(event.target.value))} /></Field>
      <Field label="Stored files per service" help="Older built JARs are deleted from this PC. History and logs stay."><input type="number" min={1} max={100} value={form.keepArtifacts} onChange={(event) => set('keepArtifacts', Number(event.target.value))} /></Field>
    </div></fieldset>
    {update && <fieldset><legend>App version</legend><div className="field">
      <strong>Deploy Manager {update.version}</strong><small role="status">{updateText(update)}</small>
      {update.state === 'READY' ? <Button look="primary" busy={busy} onClick={() => void act(() => api.updateInstall())}>Update to {update.next}</Button>
        : update.state !== 'OFF' && <Button disabled={update.state === 'CHECKING' || update.state === 'DOWNLOADING'} busy={busy} onClick={() => void act(() => api.updateCheck())}>Check for updates</Button>}
    </div></fieldset>}
  </>
}
