import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { DeploymentProfile } from '@shared/types'
import { answer, apps, asRoot, bench, serverInput, type Bench } from './bench'

const URL = 'http://localhost:8090/'
const LIVE = '/opt/acme/acme-billing-service.jar'
const jar = (release: string): string => join(apps, release, 'acme-billing-service.jar')
const facts = (): string => asRoot(`stat -c '%U %G %a' ${LIVE}`)

let test: Bench
let profile: DeploymentProfile
beforeAll(async () => {
  // This user may not write to /opt/acme, so every step goes through sudo.
  test = await bench(serverInput({ username: 'deployer', authMethod: 'KEY', privateKeyPath: join(apps, 'key'), useSudo: true }), null)
  profile = test.profile({
    name: 'billing', modulePath: 'billing-service', deploymentType: 'SYSTEMD', remoteDirectory: '/opt/acme', remoteFileName: 'acme-billing-service.jar', systemdService: 'acme-billing',
    composeDirectory: null, composeProject: null, composeService: null, rebuildImage: false, healthType: 'HTTP', healthUrl: URL
  })
})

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
