import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { AppUpdater } from 'electron-updater'
import type { UpdateState } from '@shared/types'
import { messageOf, UserError } from './core/errors'

const EVERY_MS = 4 * 60 * 60 * 1000

/** Gets new versions from the GitHub releases of this app. It downloads them by itself, and installs one when the person presses Update or closes the app. */
export class Updates {
  state: UpdateState = { version: app.getVersion(), state: 'OFF', next: null, percent: 0, problem: null, checkedAt: null }

  private updater: AppUpdater | null = null

  constructor(private readonly emit: (state: UpdateState) => void) {}

  start(): void {
    // Only the installer writes this file. It says where new versions come from.
    if (!app.isPackaged || !existsSync(join(process.resourcesPath, 'app-update.yml'))) return
    this.set({ state: 'CURRENT' })
    void this.check()
    setInterval(() => void this.check(), EVERY_MS).unref()
  }

  /** Loaded late, because it takes about a second and the window should not wait for it. */
  private async load(): Promise<AppUpdater> {
    // It is a CommonJS module that makes autoUpdater late, so only its default export has it.
    const { autoUpdater } = (await import('electron-updater')).default
    autoUpdater.logger = null
    autoUpdater.on('download-progress', ({ percent }) => { if (Math.floor(percent) !== this.state.percent) this.set({ percent: Math.floor(percent) }) })
    return autoUpdater
  }

  async check(): Promise<void> {
    if (this.state.state !== 'CURRENT' && this.state.state !== 'FAILED') return
    this.set({ state: 'CHECKING', problem: null })
    try {
      this.updater ??= await this.load()
      const found = await this.updater.checkForUpdates()
      if (!found?.isUpdateAvailable) this.set({ state: 'CURRENT', checkedAt: new Date().toISOString() })
      else {
        this.set({ state: 'DOWNLOADING', next: found.updateInfo.version, percent: 0 })
        // The updater compares the SHA-512 of the download before it calls it finished.
        found.downloadPromise?.then(() => this.set({ state: 'READY' }), (error: unknown) => this.failed(error))
      }
    } catch (error) { this.failed(error) }
  }

  install(): void {
    if (this.state.state !== 'READY' || !this.updater) throw new UserError('There is no new version ready to install.')
    this.updater.quitAndInstall(true, true)
  }

  private failed(error: unknown): void {
    const reason = messageOf(error).split('\n')[0]!.slice(0, 200)
    this.set({ state: 'FAILED', problem: `The new version could not be downloaded: ${reason}` })
  }
  private set(changes: Partial<UpdateState>): void { this.state = { ...this.state, ...changes }; this.emit(this.state) }
}
