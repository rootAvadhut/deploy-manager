import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { DeploymentProfile, RunRequest } from '@shared/types'
import { answer, apps, asRoot, bench, password, serverInput, sleep, type Bench } from './bench'

const ORDERS = 'http://localhost:8081/'
const BILLING = 'http://localhost:8082/'
const containerOf = (service: string): string => asRoot(`docker compose --project-directory /root/acme ps -q ${service}`)
const jar = (release: string, service = 'orders-service'): string => join(apps, release, `acme-${service}.jar`)
const newProfile = (app: Bench, service: string): DeploymentProfile => app.profile({
  name: service, modulePath: service, remoteDirectory: `/root/acme/${service}`, remoteFileName: `acme-${service}.jar`, composeService: service
})

let test: Bench
let orders: DeploymentProfile
let billing: DeploymentProfile
beforeAll(async () => {
  test = await bench(serverInput(), password)
  orders = newProfile(test, 'orders-service')
  billing = newProfile(test, 'billing-service')
})

describe('Docker Compose on a real server, login with a password', () => {
  it('deploys a new JAR and leaves the other service alone', async () => {
    const [first, neighbour] = [containerOf('orders-service'), containerOf('billing-service')]
    const lines = test.watch(orders)
    while (!lines.some((line) => line.includes('Started App'))) await sleep(500)
    const run = await test.finished(await test.deploy(await test.receive(jar('two')), orders), 'SUCCESS')
    expect(await answer(ORDERS)).toBe('two')
    expect(containerOf('orders-service')).not.toBe(first)
    expect(containerOf('billing-service')).toBe(neighbour)
    expect(asRoot('cat /root/acme/orders-service/.deploy-manager/current.json')).toContain('"action":"deploy"')
    expect(readFileSync(test.runs.oldLogPath(test.store.deployments()[0]!.id), 'utf8'), 'the log of the old container is kept').toContain('Started App')
    expect(run.steps.every((step) => step.status !== 'PENDING')).toBe(true)
    await sleep(8_000)
    expect(lines.join('\n'), 'the open log goes on with the new container').toContain('A new container started')
    expect(lines.slice(lines.findIndex((line) => line.includes('A new container started'))).join('\n')).toContain('Started App')
  })

  it('refuses to deploy the same file again', async () => {
    const before = containerOf('orders-service')
    const run = await test.finished(await test.deploy(await test.receive(jar('two')), orders), 'FAILED')
    expect(run.error).toContain('already runs exactly this file')
    expect(containerOf('orders-service')).toBe(before)
  })

  it('puts the old version back when the new one cannot start', async () => {
    const run = await test.finished(await test.deploy(await test.receive(jar('broken')), orders), 'FAILED')
    expect(run.error).toContain('The old version is back and works.')
    expect(test.runs.log(run.id).map((line) => line.text).join('\n')).toContain('This release cannot start')
    expect(await answer(ORDERS)).toBe('two')
  })

  it('goes back to the first version with Roll back', async () => {
    await test.rollback()
    expect(await answer(ORDERS)).toBe('one')
    expect(asRoot('sha256sum < /root/acme/orders-service/acme-orders-service.jar')).toBe(asRoot(`sha256sum < '${jar('one')}'`))
    expect(test.store.deployments().some((item) => item.canRollback), 'nothing is left to roll back').toBe(false)
  })

  it('finishes the deployment when the connection is lost during the restart', async () => {
    const run = await test.deploy(await test.receive(jar('two')), orders)
    while (run.steps.find((step) => step.key === 'restart')!.status === 'PENDING') await sleep(20)
    await sleep(700)
    asRoot(`pkill -KILL -f '^sshd.*: root' || true`)
    await test.finished(run, 'SUCCESS')
    expect(await answer(ORDERS)).toBe('two')
  })

  it('builds with Maven and deploys two services in one run, and stops at the first failure', async () => {
    // Only the way a .cmd file is started differs on Linux. Maven itself, the build and the deployment are real.
    const tools = join(apps, 'tools')
    mkdirSync(join(tools, 'bin'), { recursive: true })
    writeFileSync(join(tools, 'bin', 'mvn.cmd'), '#!/bin/sh\nexec mvn "$@"\n')
    writeFileSync(join(tools, 'cmd'), '#!/bin/sh\nline=${5#\\"}\neval "exec ${line%\\"}"\n')
    for (const file of ['bin/mvn.cmd', 'cmd']) chmodSync(join(tools, file), 0o755)
    process.env['ComSpec'] = join(tools, 'cmd')
    test.store.saveSettings({ ...test.store.settings(), mavenHome: tools })

    const request = (release: string): RunRequest => ({
      build: { projectId: test.project.id, modulePaths: ['orders-service', 'billing-service'], action: 'CLEAN_PACKAGE', customArgs: `-Drelease=${release}`, skipTests: true, mavenProfiles: [] },
      profileIds: [orders.id, billing.id], confirmation: null
    })
    await test.finished(await test.runs.start(request('three')), 'SUCCESS')
    expect([await answer(ORDERS), await answer(BILLING)]).toEqual(['three', 'three'])

    const second = containerOf('billing-service')
    const run = await test.finished(await test.runs.start(request('broken')), 'FAILED')
    expect(run.error).toContain('The old version is back and works.')
    expect(run.error).toContain('Not started: billing-service.')
    expect([await answer(ORDERS), await answer(BILLING)]).toEqual(['three', 'three'])
    expect(containerOf('billing-service')).toBe(second)
  })

  it('lets two people deploy different services at the same moment', async () => {
    const other = await bench(serverInput(), password)
    const theirs = newProfile(other, 'billing-service')
    const [mine, their] = [await test.receive(jar('two')), await other.receive(jar('two', 'billing-service'))]
    const [first, second] = await Promise.all([test.deploy(mine, orders), other.deploy(their, theirs)])
    await Promise.all([test.finished(first, 'SUCCESS'), other.finished(second, 'SUCCESS')])
    expect([await answer(ORDERS), await answer(BILLING)]).toEqual(['two', 'two'])
    expect(asRoot("find /root/acme -name '*.lock'"), 'no lock is left behind').toBe('')
  })
})
