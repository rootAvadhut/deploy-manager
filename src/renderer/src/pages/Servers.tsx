import { useState, type ReactNode } from 'react'
import { parseSshCommand } from '@shared/sshCommand'
import type { ConnectionTest, RemoteContainer, Server, ServerInput } from '@shared/types'
import { api } from '../lib/client'
import { useAction, useData, useShell } from '../lib/hooks'
import { Button, Check, Dialog, Empty, environmentOptions, EnvironmentTag, Field, PageHeader, Problem } from '../components/ui'

const blank: ServerInput = { name: '', host: '', port: 22, username: '', authMethod: 'PASSWORD', privateKeyPath: null, defaultDirectory: null, environment: 'PRODUCTION', useSudo: false }

const KEY_HELP = 'The app adds one line to authorized_keys on the server, then deletes the saved password from this PC.'

export function Servers(): ReactNode {
  const { data, error, reload } = useData(() => api.serversList())
  const { data: keyPath } = useData(() => api.serversDefaultKey())
  const add = (): void => setEditing(keyPath ? { ...blank, authMethod: 'KEY', privateKeyPath: keyPath } : blank)
  const [editing, setEditing] = useState<ServerInput | null>(null)
  const [removing, setRemoving] = useState<Server | null>(null)
  const [test, setTest] = useState<Tested | null>(null)
  const [containers, setContainers] = useState<{ server: Server; list: RemoteContainer[] } | null>(null)
  const [working, setWorking] = useState<number | null>(null)
  const [, act] = useAction()
  const { notify } = useShell()
  const makeKey = async (server: Server, result: ConnectionTest): Promise<void> => {
    setTest({ server: await api.serversCreateKey(server.id), result, keyCreated: true })
    await reload()
  }
  const check = async (server: Server, createKey = false): Promise<void> => {
    setWorking(server.id)
    await act(async () => {
      const result = await api.serversTest(server.id)
      if (!createKey || result.status !== 'OK') return setTest({ server, result, createKey })
      try { await makeKey(server, result) }
      catch (error) { setTest({ server, result }); throw error }
    })
    setWorking(null)
  }
  const show = async (server: Server): Promise<void> => {
    setWorking(server.id)
    await act(async () => setContainers({ server, list: await api.serversContainers(server.id) }))
    setWorking(null)
  }
  return <>
    <PageHeader title="Servers"><Button look="primary" onClick={add}>Add server</Button></PageHeader>
    <Problem text={error} />
    {data?.length === 0 && <Empty title="No servers yet" action={<Button look="primary" onClick={add}>Add server</Button>}>Add the Linux server you deploy to. You can log in with an SSH key or with a password. The key stays where it is, and the password is encrypted by Windows.</Empty>}
    {data && data.length > 0 && (
      <table>
        <thead><tr><th>Server</th><th>Address</th><th>Login</th><th>Identity</th><th><span className="hidden">Actions</span></th></tr></thead>
        <tbody>{data.map((server) => (
          <tr key={server.id}>
            <td><strong>{server.name}</strong> <EnvironmentTag value={server.environment} /></td>
            <td>{server.host}{server.port !== 22 && `:${server.port}`}</td>
            <td>{server.username}<small>{server.authMethod === 'PASSWORD' ? (server.hasSecret ? 'password saved' : 'no password saved') : server.authMethod === 'KEY' ? 'private key' : 'Windows SSH agent'}{server.useSudo && ', sudo'}</small></td>
            <td>{server.hostFingerprint ? <span className="status success" title={server.hostFingerprint}>Trusted</span> : <span className="status cancelled">Not trusted yet</span>}</td>
            <td className="end"><div className="row-actions">
              <Button busy={working === server.id} onClick={() => void check(server)}>Test connection</Button>
              <Button look="quiet" disabled={!server.hostFingerprint || working === server.id} onClick={() => void show(server)}>Containers</Button>
              <Button look="quiet" onClick={() => setEditing({ ...server })}>Edit</Button>
              <Button look="quiet" onClick={() => setRemoving(server)}>Remove</Button>
            </div></td>
          </tr>
        ))}</tbody>
      </table>
    )}
    {editing && <ServerForm initial={editing} keyPath={keyPath} saved={data?.find((server) => server.id === editing.id)} onClose={() => setEditing(null)} onSaved={(server, createKey) => { setEditing(null); void reload(); void check(server, createKey) }} />}
    {test && <TestResult {...test} onClose={() => setTest(null)} onCreateKey={makeKey} onTrusted={async (server) => { setTest(null); await reload(); await check(server, test.createKey) }} />}
    {containers && <Dialog wide title={`Containers on ${containers.server.name}`} onClose={() => setContainers(null)}><ContainerTable list={containers.list} /></Dialog>}
    {removing && (
      <Dialog title={`Remove ${removing.name}?`} onClose={() => setRemoving(null)} actions={<><Button onClick={() => setRemoving(null)}>Keep it</Button>
        <Button look="danger" onClick={() => void act(async () => { await api.serversRemove(removing.id); setRemoving(null); notify('Server removed'); await reload() })}>Remove server</Button></>}>
        <p>This deletes the saved address and login from this app. Nothing on the server changes.</p>
      </Dialog>
    )}
  </>
}

export function ContainerTable({ list, onPick }: { list: RemoteContainer[]; onPick?(container: RemoteContainer): void }): ReactNode {
  if (list.length === 0) return <p>This server has no containers.</p>
  return (
    <table>
      <thead><tr><th>Container</th><th>Stack and service</th><th>Folder</th><th>State</th>{onPick && <th><span className="hidden">Use</span></th>}</tr></thead>
      <tbody>{list.map((item) => (
        <tr key={item.id}>
          <td><strong>{item.name}</strong><small>{item.image}</small></td>
          <td>{item.composeProject ? <>{item.composeProject}<small>{item.composeService}</small></> : <span className="muted">not from Compose</span>}</td>
          <td className="path">{item.workingDir}</td><td>{item.status}</td>
          {onPick && <td className="end"><Button disabled={!item.composeProject} onClick={() => onPick(item)}>Use this</Button></td>}
        </tr>
      ))}</tbody>
    </table>
  )
}

interface Tested { server: Server; result: ConnectionTest; /** The person wants a key as soon as the password works. */ createKey?: boolean; keyCreated?: boolean }

function TestResult({ server, result, keyCreated, onClose, onCreateKey, onTrusted }: Tested & { onClose(): void; onCreateKey(server: Server, result: ConnectionTest): Promise<void>; onTrusted(server: Server): Promise<void> }): ReactNode {
  const [busy, act] = useAction()
  if (result.status === 'OK') return (
    <Dialog title={`Connected to ${server.name}`} onClose={onClose} actions={<>
      {server.authMethod === 'PASSWORD' && <Button busy={busy} onClick={() => void act(() => onCreateKey(server, result))}>Create a key</Button>}
      <Button look="primary" onClick={onClose}>Done</Button></>}>
      <dl className="facts"><dt>System</dt><dd>{result.os}</dd><dt>Docker</dt><dd>{result.docker ?? 'not available for this user'}</dd><dt>Compose</dt><dd>{result.compose ?? 'not available'}</dd></dl>
      {result.knownHost && <p className="muted">Your normal ssh command already trusted this server, so its identity was accepted here too.</p>}
      {keyCreated && <p>From now on the app logs in with its own key. The saved password was deleted from this PC. It still works on the server, so keep it somewhere safe.</p>}
      {server.authMethod === 'PASSWORD' && <p className="muted">The app logs in with the saved password. It can create a key and use that from now on. {KEY_HELP}</p>}
    </Dialog>
  )
  if (result.status === 'FAILED') return <Dialog title={`Could not connect to ${server.name}`} onClose={onClose} actions={<Button onClick={onClose}>Close</Button>}><Problem text={result.message} /></Dialog>
  return (
    <Dialog title={result.previous ? `The identity of ${server.name} changed` : `Is this really ${server.name}?`} onClose={onClose} actions={<><Button onClick={onClose}>Don't connect</Button>
      <Button look={result.previous ? 'danger' : 'primary'} busy={busy} onClick={() => void act(async () => onTrusted(await api.serversTrust(server.id, result.fingerprint)))}>{result.previous ? 'Trust the new identity' : 'Trust this server'}</Button></>}>
      {result.previous
        ? <p>It used to have a different fingerprint. That is normal only if the server was reinstalled. Otherwise someone may be intercepting the connection, so ask your server admin first.</p>
        : <p>This is the first connection, so no password or key has been used yet. Compare this fingerprint with the one from your server admin, or the one WinSCP or PuTTY shows.</p>}
      <p className="fingerprint">{result.fingerprint}</p>
      {result.previous && <p className="muted">Before: {result.previous}</p>}
    </Dialog>
  )
}

function ServerForm({ initial, keyPath, saved, onClose, onSaved }: { initial: ServerInput; keyPath: string | null; saved: Server | undefined; onClose(): void; onSaved(server: Server, createKey: boolean): void }): ReactNode {
  const [form, setForm] = useState<ServerInput>(initial)
  const [secret, setSecret] = useState('')
  const [command, setCommand] = useState('')
  // A server that already uses a password keeps it until the person decides.
  const [createKey, setCreateKey] = useState(!initial.id || initial.authMethod !== 'PASSWORD')
  const readCommand = (text: string): void => {
    setCommand(text)
    const found = parseSshCommand(text)
    if (!found) return
    const key = found.keyPath ?? keyPath
    setForm((current) => ({ ...current, host: found.host, port: found.port, username: found.username ?? current.username, ...(key ? { authMethod: 'KEY' as const, privateKeyPath: key } : {}) }))
  }
  const [busy, act] = useAction()
  const set = <K extends keyof ServerInput>(key: K, value: ServerInput[K]): void => setForm((current) => ({ ...current, [key]: value }))
  const kept = saved?.hasSecret && saved.authMethod === form.authMethod && (form.authMethod === 'KEY' || (saved.host === form.host && saved.port === form.port))
  const save = (): Promise<boolean> => act(async () => {
    const { id, name, host, port, username, authMethod, privateKeyPath, defaultDirectory, environment, useSudo } = form
    onSaved(await api.serversSave({ id, name, host, port, username, authMethod, privateKeyPath, defaultDirectory, environment, useSudo, ...(secret ? { secret } : {}) }), createKey && authMethod === 'PASSWORD')
  })
  return (
    <Dialog title={form.id ? `Edit ${initial.name}` : 'Add server'} onClose={onClose} actions={<><Button onClick={onClose}>Cancel</Button><Button look="primary" busy={busy} onClick={() => void save()}>Save and test</Button></>}>
      <div className="form">
        {!form.id && <Field label="SSH command" wide help={command && !parseSshCommand(command) ? 'This is not an address yet. It should look like ssh -p 22 root@10.0.0.1' : 'Optional. Paste the command you use in a terminal and the address is filled in.'}>
          <input placeholder="ssh -p 22 root@10.0.0.1" value={command} onChange={(event) => readCommand(event.target.value)} /></Field>}
        <Field label="Name"><input placeholder="Live server" value={form.name} onChange={(event) => set('name', event.target.value)} /></Field>
        <Field label="Environment" help="Keep Production if real clients use this server. Every deployment then asks you to type a name."><select value={form.environment} onChange={(event) => set('environment', event.target.value as ServerInput['environment'])}>{environmentOptions}</select></Field>
        <Field label="Host or IP"><input value={form.host} onChange={(event) => set('host', event.target.value.trim())} /></Field>
        <Field label="SSH port"><input type="number" min={1} max={65535} value={form.port} onChange={(event) => set('port', Number(event.target.value))} /></Field>
        <Field label="Username"><input autoComplete="off" value={form.username} onChange={(event) => set('username', event.target.value)} /></Field>
        <Field label="Login with" help={keyPath || form.authMethod === 'AGENT' ? undefined : form.authMethod === 'KEY' ? 'No SSH key was found on this PC. Choose a key file, or log in with a password.' : 'No SSH key was found on this PC, so you log in with the password of this user.'}><select value={form.authMethod} onChange={(event) => { const authMethod = event.target.value as ServerInput['authMethod']; setForm((current) => ({ ...current, authMethod, privateKeyPath: current.privateKeyPath ?? (authMethod === 'KEY' ? keyPath : null) })); setSecret('') }}>
          <option value="PASSWORD">Password</option><option value="KEY">Private key file</option><option value="AGENT">Windows SSH agent</option></select></Field>
        {form.authMethod === 'KEY' && <Field label="Private key file" wide help={form.privateKeyPath === keyPath && keyPath ? 'The key your normal ssh command uses. It is read from this file and never copied.' : 'An OpenSSH key. PuTTY .ppk files may need converting in PuTTYgen.'}>
          <input readOnly placeholder="Click to choose" value={form.privateKeyPath ?? ''} onClick={() => void act(async () => { const path = await api.pickFile(); if (path) set('privateKeyPath', path) })} /></Field>}
        {/* Above the password, because everybody who types one has to see that the server gets a new line. */}
        {form.authMethod === 'PASSWORD' && <Check label="Create a key, so the password is needed only once" help={KEY_HELP} checked={createKey} onChange={setCreateKey} />}
        {form.authMethod !== 'AGENT' && <Field wide label={form.authMethod === 'KEY' ? 'Key passphrase' : 'Password'} help={kept ? 'One is saved. Leave empty to keep it.' : form.authMethod === 'KEY' ? 'Leave empty if the key has none.' : 'Encrypted by Windows for your account only.'}>
          <input type="password" autoComplete="new-password" value={secret} onChange={(event) => setSecret(event.target.value)} /></Field>}
        <Field label="Default folder" wide help="Optional. Suggested when you create a deployment profile."><input placeholder="/root/acme" value={form.defaultDirectory ?? ''} onChange={(event) => set('defaultDirectory', event.target.value || null)} /></Field>
        <Check label="Use sudo" help="Only for users that can run sudo without a password. Not needed for root." checked={form.useSudo} onChange={(value) => set('useSudo', value)} />
      </div>
    </Dialog>
  )
}
