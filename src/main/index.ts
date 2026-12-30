import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, powerSaveBlocker, session, shell, type IpcMainInvokeEvent } from 'electron'
import { ZodError } from 'zod'
import { API_METHODS, type EventMap, type RunState } from '@shared/types'
import { createApi } from './api'
import { messageOf, UserError } from './core/errors'
import { HolderWatch } from './core/holders'
import { LogWatcher } from './core/logs'
import { redact } from './core/redact'
import { RunManager } from './core/runs'
import { SshSession } from './core/ssh'
import { openDatabase } from './db/database'
import { Store } from './db/store'
import { decryptSecret } from './secrets'
import { Updates } from './updates'
import { problems } from './validation'

const devUrl = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL']
const pageUrl = devUrl ?? pathToFileURL(join(__dirname, '../renderer/index.html')).href
let window: BrowserWindow | null = null

const isOurPage = (url: string): boolean => (devUrl ? new URL(url).origin === new URL(devUrl).origin : url.split(/[?#]/)[0] === pageUrl)

function createWindow(dark: boolean): BrowserWindow {
  const created = new BrowserWindow({
    width: 1360, height: 860, minWidth: 980, minHeight: 640, show: false, autoHideMenuBar: true,
    title: 'Deploy Manager', backgroundColor: dark ? '#17202b' : '#eef1f5',
    webPreferences: { preload: join(__dirname, '../preload/index.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true }
  })
  created.once('ready-to-show', () => created.show())
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  created.webContents.on('will-navigate', (event, url) => { if (!isOurPage(url)) event.preventDefault() })
  created.webContents.on('will-attach-webview', (event) => event.preventDefault())
  void created.loadURL(pageUrl)
  return created
}

function start(): void {
  const store = new Store(openDatabase(join(app.getPath('userData'), 'deploy-manager.db')))
  store.markInterrupted()
  const secretFor = (serverId: number): string | null => { const secret = store.secret(serverId); return secret ? decryptSecret(secret) : null }
  const send = <K extends keyof EventMap>(event: K, payload: EventMap[K]): void => { if (window && !window.isDestroyed()) window.webContents.send(event, payload) }
  let awake: number | null = null
  const runs: RunManager = new RunManager({ store, secretFor, dataDir: app.getPath('userData'), emit: (event, payload) => {
    // Windows must not fall asleep in the middle of a deployment.
    if (runs.active && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension')
    else if (!runs.active && awake !== null) { powerSaveBlocker.stop(awake); awake = null }
    send(event, payload)
  } })
  const connect = async (serverId: number): Promise<SshSession> => SshSession.connect(store.server(serverId), secretFor(serverId))
  const logs = new LogWatcher({
    profile: (id) => store.profile(id), connect,
    secrets: (serverId) => { const secret = secretFor(serverId); return secret ? [secret] : [] }, emit: (update) => send('logs:update', update)
  })
  const updates = new Updates((state) => send('app:update', state))
  const api = createApi({
    store, runs, logs, updates, holders: new HolderWatch({ store, connect }), secretFor, keysDir: join(app.getPath('userData'), 'keys'),
    pickDirectory: async () => (await dialog.showOpenDialog(window!, { properties: ['openDirectory'] })).filePaths[0] ?? null,
    pickFile: async () => (await dialog.showOpenDialog(window!, { properties: ['openFile', 'showHiddenFiles'] })).filePaths[0] ?? null,
    pickReceived: async () => (await dialog.showOpenDialog(window!, { properties: ['openFile'], defaultPath: app.getPath('downloads'), filters: [{ name: 'ZIP, JAR or WAR', extensions: ['zip', 'jar', 'war'] }, { name: 'All files', extensions: ['*'] }] })).filePaths[0] ?? null,
    openFolder: async (path) => { const error = await shell.openPath(path); if (error) throw new UserError(error) }
  })

  for (const method of API_METHODS) {
    ipcMain.handle(`api:${method}`, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (event.senderFrame !== window?.webContents.mainFrame || !isOurPage(event.senderFrame?.url ?? '')) throw new Error('Blocked')
      try { return { ok: true, value: await (api[method] as (...input: unknown[]) => Promise<unknown>)(...args) } }
      catch (error) {
        if (error instanceof ZodError) return { ok: false, message: problems(error), hint: null }
        if (!(error instanceof UserError)) console.error(`${method} failed:`, redact(error instanceof Error ? error.stack ?? error.message : String(error)))
        return { ok: false, message: redact(messageOf(error)), hint: error instanceof UserError ? error.hint : null }
      }
    })
  }

  const open = (): void => {
    window = createWindow(store.settings().theme === 'dark')
    const canStop = (): RunState[] => runs.list().filter((run) => run.status === 'RUNNING' && run.cancellable)
    let leaving = false
    window.on('close', (event) => {
      if (!runs.active) return
      event.preventDefault()
      if (leaving) return
      const choice = dialog.showMessageBoxSync(window!, {
        type: 'warning', buttons: ['Keep running', 'Close anyway'], defaultId: 0, cancelId: 0, title: 'Deploy Manager',
        message: runs.deploying ? 'A server is being changed right now.' : 'Something is still running.',
        detail: runs.deploying ? 'The server finishes its restart by itself, but nobody checks the result or puts the old version back.' : 'Closing now stops it.'
      })
      if (choice === 0) return
      leaving = true
      canStop().forEach((run) => runs.cancel(run.id))
      // A stopped run gives its services free for other people. That takes a moment, and closing never waits long for it.
      const latest = Date.now() + 5_000
      const timer = setInterval(() => { if (canStop().length === 0 || Date.now() > latest) { clearInterval(timer); window?.destroy() } }, 100)
    })
    window.on('closed', () => { window = null; logs.set([]) })
  }
  open()
  window!.webContents.once('did-finish-load', () => updates.start())
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus() } })
  app.on('will-quit', () => store.db.close())
}

// Two copies of the app could deploy to one server at the same time.
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('window-all-closed', () => app.quit())
  void app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, decide) => decide(false))
    start()
  }).catch((error) => { dialog.showErrorBox('Deploy Manager could not start', messageOf(error)); app.exit(1) })
}
