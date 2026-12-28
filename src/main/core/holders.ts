import type { DeploymentProfile, HoldersReport } from '@shared/types'
import type { Store } from '../db/store'
import { livePath } from './deploy'
import { messageOf } from './errors'
import { holdersOf, lockOf } from './lock'
import { refusedForGood, type SshSession } from './ssh'

/** Longer than the time between two questions of a screen. */
const IDLE_MS = 20_000

/** Says who else is changing a service. A screen asks every few seconds, so the connection stays open between two questions. */
export class HolderWatch {
  private readonly open = new Map<number, { ssh: Promise<SshSession>; timer: NodeJS.Timeout }>()
  constructor(private readonly deps: { store: Pick<Store, 'server' | 'installationId'>; connect(serverId: number): Promise<SshSession> }) {}

  /** All profiles belong to one server. */
  async look(profiles: DeploymentProfile[]): Promise<HoldersReport> {
    const serverId = profiles[0]!.serverId
    // A connection that was kept can have died meanwhile, so one failure says nothing yet.
    try { return { holders: await this.ask(serverId, profiles).catch((error: unknown) => { if (refusedForGood(error)) throw error; return this.ask(serverId, profiles) }), problem: null, retry: true } }
    catch (error) { return { holders: {}, problem: messageOf(error), retry: !refusedForGood(error) } }
  }

  /** Closes the connection, for example because the server was edited. */
  drop(serverId: number): void {
    const kept = this.open.get(serverId)
    if (!kept) return
    clearTimeout(kept.timer)
    this.open.delete(serverId)
    void kept.ssh.then((ssh) => ssh.close(), () => undefined)
  }

  private async ask(serverId: number, profiles: DeploymentProfile[]): Promise<HoldersReport['holders']> {
    const { store, connect } = this.deps
    const server = store.server(serverId)
    const kept = this.open.get(serverId)
    clearTimeout(kept?.timer)
    const ssh = kept?.ssh ?? connect(serverId)
    this.open.set(serverId, { ssh, timer: setTimeout(() => this.drop(serverId), IDLE_MS) })
    try {
      const found = await holdersOf(await ssh, profiles.map((profile) => lockOf(livePath(profile), server, store.installationId())))
      return Object.fromEntries(profiles.flatMap((profile, index) => (found[index] ? [[profile.id, found[index]]] : [])))
    } catch (error) {
      if (this.open.get(serverId)?.ssh === ssh) this.drop(serverId)
      throw error
    }
  }
}
