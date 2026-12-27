import { copyFileSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, truncateSync, writeSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { sha256File } from '../../src/main/core/artifact'
import { findApps } from '../../src/main/core/received'
import { RunManager } from '../../src/main/core/runs'
import { openDatabase } from '../../src/main/db/database'
import { Store } from '../../src/main/db/store'

/**
 * Real ZIPs that developers sent, read through the same code the app uses. Nothing is deployed, and the ZIPs are not changed.
 *   LIVE_ZIPS="C:\Users\me\Downloads\a.zip;C:\Users\me\Downloads\b.zip"
 *   LIVE_COMPARE=1 (optional: also compares each file with the live one on the server of that database, read-only)
 *   LIVE_DB="C:\copy\deploy-manager.db" (optional: a copy of an app database, for its projects and profiles)
 */
const zips = (process.env['LIVE_ZIPS'] ?? '').split(';').filter(Boolean)

describe.skipIf(zips.length === 0)('Files from other developers', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'deploy-manager-live-'))
  const database = join(dataDir, 'live.db')
  if (process.env['LIVE_DB']) copyFileSync(process.env['LIVE_DB'], database)
  const opened = openDatabase(database)
  const store = new Store(opened)
  afterAll(() => { opened.close(); rmSync(dataDir, { recursive: true, force: true }) })
  const runs = new RunManager({ store, dataDir, secretFor: () => null, emit: () => undefined })
  const receive = async (path: string) => {
    const { id } = runs.receive({ path })
    await expect.poll(() => runs.list().find((run) => run.id === id)!.status, { timeout: 60_000, interval: 50 }).not.toBe('RUNNING')
    return runs.list().find((run) => run.id === id)!
  }

  it.each(zips)('%s', async (zip) => {
    const before = [await sha256File(zip), statSync(zip).mtimeMs]
    const started = Date.now()
    const run = await receive(zip)
    expect(run.error).toBeNull()
    for (const id of run.buildIds) {
      const build = store.build(id)
      console.log([`\n${basename(zip)} in ${Date.now() - started} ms`, `  ${build.artifactName} ${build.artifactSize} bytes, sha256 ${build.artifactSha256}`, `  service ${build.received!.artifactId}, client ${build.artifactBakedProfile}, built ${new Date(build.received!.madeAt!).toLocaleString()}`,
        ...runs.fits(build).map((fit) => `  ${fit.problem ? 'refused' : fit.warning ? 'warned ' : 'fits   '} ${fit.name}: ${fit.problem ?? fit.warning ?? 'yes'}`)].join('\n'))
      expect(await sha256File(build.artifactPath!)).toBe(build.artifactSha256)
    }
    if (process.env['LIVE_COMPARE']) {
      const build = store.build(run.buildIds[0]!)
      const fit = runs.fits(build).find((item) => !item.problem)!
      const asked = Date.now()
      const found = await runs.compare(build.id, fit.profileId)
      const list = (names: string[]): string => `${names.length} (${names.slice(0, 6).join(', ')})`
      console.log([`\n${basename(zip)} against ${fit.name}, ${Date.now() - asked} ms`, `  live built ${found.liveMadeAt && new Date(found.liveMadeAt).toLocaleString()}`, `  problem: ${found.problem}`, ...found.doubts.map((doubt) => `  doubt: ${doubt}`), ...found.notes.map((note) => `  note: ${note}`),
        `  changed ${list(found.changed)}`, `  new ${list(found.added)}`, `  removed ${list(found.removed)}`].join('\n'))
    }
    expect([await sha256File(zip), statSync(zip).mtimeMs]).toEqual(before)
    expect(readdirSync(join(dataDir, 'incoming'))).toEqual([])
  })

  it('knows a file it has seen before', async () => expect((await receive(zips[0]!)).buildIds).toEqual((await receive(zips[0]!)).buildIds))

  const spoil = (path: string): void => {
    const file = openSync(path, 'r+')
    writeSync(file, Buffer.alloc(4096, 0x5a), 0, 4096, Math.floor(statSync(path).size / 2))
    closeSync(file)
  }
  it('refuses a cut off ZIP and a damaged ZIP', async () => {
    const cut = join(dataDir, 'cut.zip')
    copyFileSync(zips[0]!, cut)
    truncateSync(cut, Math.floor(statSync(cut).size * 0.7))
    expect((await receive(cut)).error).toMatch(/not complete/)
    const bad = join(dataDir, 'bad.zip')
    copyFileSync(zips[0]!, bad)
    spoil(bad)
    expect((await receive(bad)).error).toMatch(/damaged/)
  })
  it('refuses a damaged JAR or WAR that was unzipped by hand', async () => {
    const [app] = await findApps(zips[0]!, dataDir, new AbortController().signal)
    spoil(app!.path)
    const known = store.received().length
    expect((await receive(app!.path)).error).toMatch(/is damaged/)
    expect(store.received()).toHaveLength(known)
  })
})
