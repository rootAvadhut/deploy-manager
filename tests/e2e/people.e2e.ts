import { spawn } from 'node:child_process'
import { copyFileSync, cpSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeploymentProfile, RunState } from '@shared/types'
import { person } from '../../src/main/core/person'
import { composeProfile, tempDir } from '../helpers'
import { answer, apps, asRoot, bench, mavenTools, password, projectFolder, serverInput, sleep, type Bench } from './bench'
import { openWindow } from './window'

const ORDERS = 'http://localhost:8081/'
const BILLING = 'http://localhost:8082/'
const LIVE = '/root/acme/billing-service/acme-billing-service.jar'
const LOCK = '/root/acme/billing-service/.deploy-manager-acme-billing-service.jar.lock'
const locks = (): string => asRoot("find /root/acme -name '*.lock*'")
const { mavenHome, ComSpec } = mavenTools()
process.env['ComSpec'] = ComSpec

/** Everybody has their own clone. */
const clone = (): string => { const folder = join(tempDir(), 'acme'); cpSync(projectFolder, folder, { recursive: true }); return folder }
const placeOf = (service: string): Partial<DeploymentProfile> =>
  ({ name: service, modulePath: service, remoteDirectory: `/root/acme/${service}`, remoteFileName: `acme-${service}.jar`, composeService: service, healthTimeoutSeconds: 180 })

interface Person { app: Bench; orders: DeploymentProfile; billing: DeploymentProfile; build(profiles: DeploymentProfile[], release: string): Promise<RunState>; buildAndWait(release: string): Promise<{ run: RunState; answer(): void }> }
async function newPerson(options: { answerMinutes?: number } = {}): Promise<Person> {
  const folder = clone()
  const app = await bench(serverInput(), password, { folder, ...options })
  app.store.saveSettings({ ...app.store.settings(), mavenHome })
  const [orders, billing] = [app.profile(placeOf('orders-service')), app.profile(placeOf('billing-service'))]
  const build: Person['build'] = (profiles, release) => app.runs.start({
    build: { projectId: app.project.id, modulePaths: profiles.map((profile) => profile.modulePath), action: 'CLEAN_PACKAGE', customArgs: `-Drelease=${release}`, skipTests: true, mavenProfiles: [] },
    profileIds: profiles.map((profile) => profile.id), confirmation: null
  })
  return {
    app, orders, billing, build,
    /** Builds the billing service. The build leaves two files that can run, so the app asks which one to use and waits. */
    buildAndWait: async (release) => {
      const target = join(folder, 'billing-service', 'target')
      app.atStep('artifact', () => { copyFileSync(join(target, 'acme-billing-service.jar'), join(target, 'first.jar')); renameSync(join(target, 'acme-billing-service.jar'), join(target, 'second.jar')) })
      const run = await build([billing], release)
      while (run.artifactChoices.length === 0 && run.status === 'RUNNING') await sleep(100)
      expect(run.artifactChoices.length, `${run.error}`).toBe(2)
      // The app tells the server that it waits. Until then it would still write to the lock.
      for (let turn = 0; !asRoot(`cat ${LOCK}`).includes(' ANSWER'); turn++) { expect(turn, 'the stage is on the server').toBeLessThan(50); await sleep(100) }
      return { run, answer: () => app.runs.chooseArtifact(run.id, run.artifactChoices[0]!.path) }
    }
  }
}

/** Runs one line in the main process of the app. */
async function inMain(expression: string): Promise<void> {
  const [target] = await fetch('http://127.0.0.1:9334/json').then((found) => found.json() as Promise<{ webSocketDebuggerUrl: string }[]>)
  const socket = new WebSocket(target!.webSocketDebuggerUrl)
  await new Promise((done) => socket.addEventListener('open', done))
  const said = new Promise<string>((done) => { socket.addEventListener('message', ({ data }) => done(String(data))); socket.addEventListener('close', () => done('')) })
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, includeCommandLineAPI: true } }))
  expect(await said).not.toContain('exceptionDetails')
  socket.close()
}

let a: Person
let b: Person
beforeAll(async () => { a = await newPerson(); b = await newPerson() })

describe('Person A and person B work on one server', () => {
  let window: Awaited<ReturnType<typeof openWindow>>
  let app: ReturnType<typeof spawn>
  let ids: { orders: number; billing: number }
  let server: { id: number }
  beforeAll(async () => {
    // Person B uses the real app window, with its own data and its own clone.
    const { ELECTRON_RUN_AS_NODE: _unused, ...env } = process.env
    app = spawn('xvfb-run', ['-a', 'node_modules/electron/dist/electron', '.', '--no-sandbox', '--remote-debugging-port=9333', '--inspect=9334'], { env: { ...env, ComSpec, XDG_CONFIG_HOME: tempDir() }, stdio: 'inherit', detached: true })
    window = await openWindow()
    await window.api('settingsSave', { ...(await window.api('settingsGet')), mavenHome })
    server = await window.api('serversSave', serverInput({ authMethod: 'KEY', privateKeyPath: join(apps, 'key') }))
    await window.api('serversTrust', server.id, (await window.api('serversTest', server.id)).fingerprint)
  })
  const addClone = async (): Promise<void> => {
    const [project] = await window.api('projectsRegister', [clone()])
    const save = async (service: string): Promise<number> => {
      const { id: _id, projectName: _a, projectPath: _b, serverName: _c, ...profile } = composeProfile({ ...placeOf(service), projectId: project.id, serverId: server.id })
      return (await window.api('profilesSave', profile)).id
    }
    ids = { orders: await save('orders-service'), billing: await save('billing-service') }
  }
  afterAll(() => { try { process.kill(-app.pid!) } catch { /* It is closed already. */ } })

  it('lets B deploy a file of another developer without having the project, and shows that it is deployed', async () => {
    await window.click('Received Files')
    await window.api('receivedStart', { path: join(apps, 'two', 'acme-orders-service.jar') })
    await window.click('Deploy')
    await window.click('Set up from server')
    await window.until('You do not need the project')
    for (let turn = 0; !(await window.run("[...document.querySelectorAll('dialog option')].some((item) => item.value === 'docker:acme')")); turn++) { expect(turn, 'the stack is found').toBeLessThan(100); await sleep(200) }
    await window.type('What runs there', 'docker:acme')
    await window.click('Create 1 profile')
    const [profile] = await window.api('profilesList')
    expect(profile).toMatchObject({ projectId: null, modulePath: 'orders-service', composeService: 'orders-service', remoteDirectory: '/root/acme/orders-service', remoteFileName: 'acme-orders-service.jar' })
    expect(await window.api('projectsList')).toEqual([])
    await window.click('Continue')
    await window.until('What changes on the live site')
    if (await window.run("document.body.innerText.includes('I checked')")) await window.tick('I checked', true)
    await window.click('Deploy')
    await window.until('Succeeded', 240)
    expect(await answer(ORDERS)).toBe('two')
    await window.click('Received Files')
    await window.until('Test server, ')
    expect(await window.canClick('Deploy'), 'it cannot be deployed twice').toBe(false)
    expect(await window.canClick('Deployed')).toBe(false)

    // Another service is refused, although no clone says what belongs there.
    const wrong = await window.api('receivedStart', { path: join(apps, 'two', 'acme-billing-service.jar') })
    for (let turn = 0; !(await window.api('receivedList')).some((item: { artifactName: string }) => item.artifactName === 'acme-billing-service.jar'); turn++) { expect(turn, wrong.title).toBeLessThan(100); await sleep(200) }
    const files = await window.api('receivedList')
    expect(files.find((item: { artifactName: string }) => item.artifactName === 'acme-billing-service.jar').fits[0].problem).toContain('It deploys "orders-service"')

    const [last] = await window.api('deploymentsList')
    await window.api('runsRollback', last.id, null)
    for (let turn = 0; (await window.api('deploymentsList'))[0].status !== 'SUCCESS' || (await window.api('deploymentsList'))[0].kind !== 'ROLLBACK'; turn++) { expect(turn, 'the rollback ends').toBeLessThan(400); await sleep(500) }
    expect(await answer(ORDERS)).toBe('one')
    await window.click('Received Files')
    await window.until('Replaced later')
    expect(window.problems).toEqual([])
    await window.api('profilesRemove', profile.id)
  })

  it('shows B who is deploying a service, while B reads logs and deploys another one', async () => {
    await addClone()
    const { run, answer: choose } = await a.buildAndWait('two')
    await window.click('Build Manager')
    await window.tick('orders-service', true)
    await window.tick('billing-service', true)
    await window.until('is building this, and their app waits for an answer from them')
    await window.until(person())
    expect(await window.canClick('Build & Deploy'), 'B cannot deploy it now').toBe(false)
    expect(await window.canClick('Build only')).toBe(true)

    // Logs and status of the very same service.
    expect(await window.api('profilesStatus', ids.billing)).toContain('healthy')
    expect(await window.run(`new Promise((done) => {
      window.deployManager.on('logs:update', (update) => { if (JSON.stringify(update.lines).includes('Started App')) done(true) })
      void window.deployManager.api.logsSet([${ids.billing}])
    })`)).toBe(true)
    await window.api('logsSet', [])

    await window.click('Leave billing-service out')
    await window.type('Extra arguments', '-Drelease=two')
    await window.click('Build & Deploy')
    await window.until('check before you continue')
    await window.click('Build & Deploy')
    await window.until('Succeeded', 240)
    expect([await answer(ORDERS), await answer(BILLING)]).toEqual(['two', 'one'])
    expect(run.status, 'A is still busy with the other service').toBe('RUNNING')

    await window.tick('orders-service', false)
    await window.tick('billing-service', true)
    choose()
    await window.until('is deploying this', 120)
    expect(await window.canClick('Build & Deploy')).toBe(false)
    await a.app.finished(run, 'SUCCESS')
    expect(await answer(BILLING)).toBe('two')
    await window.until('is finished with it')
    await window.until('Make sure that your code has their change')
    expect(await window.canClick('Build & Deploy'), 'now it is free').toBe(true)
    expect(window.problems).toEqual([])
    expect(locks()).toBe('')
  })

  it('gives its service free when the app is closed during a run', async () => {
    await window.click('Build & Deploy')
    await window.until('check before you continue')
    await window.click('Build & Deploy')
    for (let turn = 0; !locks(); turn++) { expect(turn, 'the service is reserved').toBeLessThan(100); await sleep(100) }
    // A script cannot press the button of a Windows question, so only its answer is given here. Everything after it is the real app.
    await inMain("require('electron').dialog.showMessageBoxSync = () => 1; require('electron').BrowserWindow.getAllWindows()[0].close()")
    for (let turn = 0; app.exitCode === null; turn++) { expect(turn, 'the app closes').toBeLessThan(100); await sleep(100) }
    expect(locks(), 'nobody has to wait ten minutes').toBe('')
    expect(await answer(BILLING)).toBe('two')
  })
})

describe('Reserving services before the build', () => {
  it('refuses the same service at once, takes nothing else, and frees it after Cancel', async () => {
    const started = a.build([a.billing], 'one')
    let seen = {}
    while (Object.keys(seen).length === 0) { await sleep(200); seen = await b.app.others(b.orders, b.billing) }
    expect(seen).toEqual({ [b.billing.id]: { who: person(), stage: 'BUILD', since: expect.any(String), freeAt: null } })

    const refused = await b.app.finished(await b.build([b.orders, b.billing], 'one'), 'FAILED')
    expect(refused.error).toBe(`The live site was not touched. ${person()} is changing ${LIVE} on the server now.`)
    expect(refused.steps.find((step) => step.key === 'build')!.status, 'no time was lost with a build').toBe('SKIPPED')
    expect(await a.app.others(a.orders, a.billing), 'nothing of B is left reserved').toEqual({})

    const run = await started
    a.app.runs.cancel(run.id)
    await a.app.finished(run, 'CANCELLED')
    expect(await b.app.others(b.orders, b.billing)).toEqual({})
    expect(locks()).toBe('')
  })

  it('gives each service free as soon as it is finished', async () => {
    const run = await a.build([a.orders, a.billing], 'one')
    const stages: string[] = []
    while (run.status === 'RUNNING') {
      const others = await b.app.others(b.orders, b.billing)
      const now = [b.orders, b.billing].map((profile) => others[profile.id]?.stage ?? 'free').join(' ')
      if (now !== stages.at(-1)) stages.push(now)
      await sleep(150)
    }
    await a.app.finished(run, 'SUCCESS')
    expect(stages.join(', ')).toMatch(/^(free free, )?BUILD BUILD, (WAIT WAIT, )?DEPLOY WAIT, (free WAIT, )?free DEPLOY(, free free)?$/)
    expect([await answer(ORDERS), await answer(BILLING)]).toEqual(['one', 'one'])
  })

  it('ends a run whose question was forgotten', async () => {
    const away = await newPerson({ answerMinutes: 0.1 })
    const { run } = await away.buildAndWait('two')
    expect((await away.app.finished(run, 'FAILED')).error).toContain('Nobody chose a file within 0.1 minutes')
    expect(locks()).toBe('')
  })

  it('deploys nothing after the PC was asleep and somebody else deployed', async () => {
    const { run, answer: choose } = await a.buildAndWait('broken')
    asRoot(`touch -d '5 minutes ago' ${LOCK}`)
    expect((await b.app.others(b.billing))[b.billing.id]!.freeAt, 'B sees that the PC of A is silent').not.toBeNull()
    const build = await b.app.receive(join(apps, 'two', 'acme-billing-service.jar'))
    let other: RunState
    // The app of A is not really asleep here, so it can renew its lock just before B takes it.
    do {
      asRoot(`touch -d '11 minutes ago' ${LOCK}`)
      other = await b.app.deploy(build, b.billing)
      while (b.app.runs.active) await sleep(100)
    } while (other.error?.includes('is changing'))
    await b.app.finished(other, 'SUCCESS')
    choose()
    expect((await a.app.finished(run, 'FAILED')).error).toBe(`The live site was not touched. ${LIVE} is not reserved for this run any more.`)
    expect(await answer(BILLING)).toBe('two')
    expect(locks()).toBe('')
  })

  it('deploys nothing when somebody replaced the file by hand during the build', async () => {
    const { run, answer: choose } = await a.buildAndWait('one')
    asRoot(`cp ${LIVE} /root/before.jar; cp '${join(apps, 'broken', 'acme-billing-service.jar')}' ${LIVE}`)
    choose()
    expect((await a.app.finished(run, 'FAILED')).error).toBe('The live site was not touched. The live file changed since this deployment was prepared.')
    asRoot(`mv /root/before.jar ${LIVE}`)
    expect(locks()).toBe('')
  })
})
