import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { DeploymentProfile } from '@shared/types'
import { lockOf, Reservation } from '../../src/main/core/lock'
import { person } from '../../src/main/core/person'
import { answer, apps, asRoot, bench, serverInput, sleep, type Bench } from './bench'

const URL = 'http://localhost:8090/'
const LIVE = '/opt/acme/acme-billing-service.jar'
const jar = (release: string): string => join(apps, release, 'acme-billing-service.jar')
const facts = (): string => asRoot(`stat -c '%U %G %a' ${LIVE}`)

// This user may not write to /opt/acme, so every step goes through sudo.
const newBench = (): Promise<Bench> => bench(serverInput({ username: 'deployer', authMethod: 'KEY', privateKeyPath: join(apps, 'key'), useSudo: true }), null)
const billing = (app: Bench, changes: Partial<DeploymentProfile> = {}): DeploymentProfile => app.profile({
  name: 'billing', modulePath: 'billing-service', deploymentType: 'SYSTEMD', remoteDirectory: '/opt/acme', remoteFileName: 'acme-billing-service.jar', systemdService: 'acme-billing',
  composeDirectory: null, composeProject: null, composeService: null, rebuildImage: false, healthType: 'HTTP', healthUrl: URL, ...changes
})

let test: Bench
let profile: DeploymentProfile
beforeAll(async () => { test = await newBench(); profile = billing(test) })

describe('A systemd service on a real server, login with a key and sudo', () => {
  it('deploys a new JAR and keeps its owner and rights', async () => {
    await test.finished(await test.deploy(await test.receive(jar('two')), profile), 'SUCCESS')
    expect(await answer(URL)).toBe('two')
    expect(facts()).toBe('acme acme 640')
    expect(asRoot('ls /tmp | grep ^deploy-manager-[0-9] || true'), 'nothing is left in /tmp').toBe('')
  })

  it('puts the old version back when the new one cannot start', async () => {
    const run = await test.finished(await test.deploy(await test.receive(jar('broken')), profile), 'FAILED')
    expect(run.error).toContain('The old version is back and works.')
    expect(await answer(URL)).toBe('two')
    expect(facts()).toBe('acme acme 640')
  })

  it('goes back to the first version with Roll back', async () => {
    await test.rollback()
    expect(await answer(URL)).toBe('one')
    expect(facts()).toBe('acme acme 640')
  })
})

describe('Two people on the same server, each with their own app', () => {
  const LOCK = '/opt/acme/.deploy-manager-acme-billing-service.jar.lock'
  const locks = (): string => asRoot("ls -A /opt/acme | grep 'lock$' || true")
  const locked = async (): Promise<string> => { while (!locks()) await sleep(20); return asRoot(`cat ${LOCK}`) }
  const BUSY = `The live site was not touched. ${person()} is changing ${LIVE} on the server now.`
  let other: Bench
  let theirs: DeploymentProfile
  beforeAll(async () => { other = await newBench(); theirs = billing(other) })

  it('lets only one of them deploy when both press the button at the same moment', async () => {
    for (const release of ['two', 'one', 'two']) {
      const people = [{ app: test, profile }, { app: other, profile: theirs }]
      const ready = await Promise.all(people.map(async (one) => {
        const build = await one.app.receive(jar(release))
        return { ...one, build, live: (await one.app.runs.compare(build, one.profile.id)).liveSha256 }
      }))
      const runs = await Promise.all(ready.map(async (one) => ({ app: one.app, run: await one.app.runs.startDeploy(one.build, one.profile.id, null, one.live) })))
      while (test.runs.active || other.runs.active) await sleep(100)
      const [won, lost] = runs.sort((a, b) => Number(b.run.status === 'SUCCESS') - Number(a.run.status === 'SUCCESS'))
      await won!.app.finished(won!.run, 'SUCCESS')
      expect((await lost!.app.finished(lost!.run, 'FAILED')).error).toBe(BUSY)
      expect(await answer(URL)).toBe(release)
      expect(locks(), 'no lock is left behind').toBe('')
    }
  })

  it('refuses a deployment and Roll back while the other one is deploying, and works afterwards', async () => {
    await other.finished(await other.deploy(await other.receive(jar('one')), theirs), 'SUCCESS')
    const again = await other.receive(jar('one'))
    const run = await test.deploy(await test.receive(jar('two')), profile)
    await locked()
    const refused = await other.finished(await other.runs.startDeploy(again, theirs.id, null, null), 'FAILED')
    expect(refused.error).toBe(BUSY)
    expect(refused.hint).toContain('at most 10 minutes')
    const back = await other.finished(await other.runs.startRollback(other.store.deployments().find((item) => item.canRollback)!.id, null), 'FAILED')
    expect(back.error).toBe(BUSY)
    await test.finished(run, 'SUCCESS')
    expect(await answer(URL)).toBe('two')
    await other.finished(await other.deploy(again, theirs), 'SUCCESS')
    expect(await answer(URL)).toBe('one')
    expect(locks()).toBe('')
  })

  it('lets the same person go on at once after a crash, and everybody else after 10 minutes', async () => {
    const run = await test.deploy(await test.receive(jar('two')), profile)
    const left = await locked()
    expect(left, 'the lock says who it is').toContain(person())
    await test.finished(run, 'SUCCESS')
    // An app that was closed in the middle leaves exactly this behind.
    const crash = (when: string): string => asRoot(`printf '%s\\n' '${left}' > ${LOCK}; touch -d '${when}' ${LOCK}`)

    crash('9 minutes ago')
    expect((await other.finished(await other.deploy(await other.receive(jar('one')), theirs), 'FAILED')).error).toBe(BUSY)
    await test.rollback()
    expect(await answer(URL)).toBe('one')
    expect(locks()).toBe('')

    crash('11 minutes ago')
    await other.finished(await other.deploy(await other.receive(jar('two')), theirs), 'SUCCESS')
    expect(await answer(URL)).toBe('two')
    expect(locks()).toBe('')
  })

  it('keeps the lock fresh during a long run', async () => {
    const reservation = await Reservation.take(test.connect, [lockOf(LIVE, test.server, 'a long run')], 'DEPLOY', () => undefined)
    // Also when its connection is lost in the meantime.
    asRoot(`pkill -KILL -f '^sshd.*: deployer' || true`)
    asRoot(`touch -d '9 minutes ago' ${LOCK}`)
    await sleep(63_000)
    expect(Number(asRoot(`echo $(($(date +%s) - $(stat -c %Y ${LOCK})))`))).toBeLessThan(30)
    await reservation.confirm(LIVE, 'DEPLOY')
    await reservation.close()
    expect(locks()).toBe('')
  })

  it('stops before it replaces anything when the reservation was lost during the upload', async () => {
    const before = await answer(URL)
    test.atStep('upload', () => asRoot(`printf '%s\\n' 'another-token priya@PC-12' > ${LOCK}`))
    const run = await test.finished(await test.deploy(await test.receive(jar(before === 'one' ? 'two' : 'one')), profile), 'FAILED')
    expect(run.error).toBe(`The live site was not touched. ${LIVE} is not reserved for this run any more, because priya@PC-12 is changing it now.`)
    expect(await answer(URL)).toBe(before)
    expect(asRoot(`cat ${LOCK}`), 'the lock of the other person stays').toBe('another-token priya@PC-12')
    // Version 0.2.3 writes only this one line.
    expect(Object.values(await other.others(theirs))).toEqual([{ who: 'priya@PC-12', stage: null, since: null, freeAt: null }])
    asRoot(`rm ${LOCK}`)
  })

  it('leaves a file alone that somebody copied there by hand at the last moment', async () => {
    const byHand = (file: string): string => asRoot(`cp '${jar('broken')}' /opt/acme/by-hand && mv /opt/acme/by-hand ${file}`)
    const sha = (file: string): string => asRoot(`sha256sum < '${file}'`)
    // The first deployment of a new file.
    const NEW = '/opt/acme/acme-new-service.jar'
    const fresh = billing(test, { name: 'new', deploymentType: 'CUSTOM', remoteFileName: 'acme-new-service.jar', systemdService: null, restartCommand: 'true' })
    const build = await test.receive(jar('one'))
    test.atStep('replace', () => byHand(NEW))
    expect((await test.finished(await test.deploy(build, fresh), 'FAILED')).error).toBe('Nothing was deployed. The live file changed just before it was replaced.')
    expect(sha(NEW)).toBe(sha(jar('broken')))
    asRoot(`rm ${NEW}`)
    await test.finished(await test.deploy(build, fresh), 'SUCCESS')
    expect(sha(NEW)).toBe(sha(jar('one')))

    test.atStep('replace', () => byHand(LIVE))
    const run = await test.finished(await test.deploy(build, profile), 'FAILED')
    expect(run.error).toContain(`Someone else replaced ${LIVE} during this deployment, so their file was left alone.`)
    expect(sha(LIVE)).toBe(sha(jar('broken')))
    expect(asRoot("ls -A /opt/acme | grep -E 'lock$|tmp$' || true"), 'nothing is left behind').toBe('')
  })
})
