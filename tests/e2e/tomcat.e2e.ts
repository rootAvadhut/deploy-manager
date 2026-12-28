import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { DeploymentProfile } from '@shared/types'
import { listWebApps } from '../../src/main/core/tomcat'
import { tempDir } from '../helpers'
import { answer, apps, asRoot, bench, password, serverInput, sleep, type Bench } from './bench'

const CLIENT_ONE = 'http://localhost:8080/clientone-crm-api/'
const CLIENT_TWO = 'http://localhost:8080/clienttwo-crm-api/'
const war = (folder: string): string => join(apps, folder, 'crm-api.war')
const sha = (path: string): string => asRoot(`sha256sum < '${path}'`)

let test: Bench
let profile: DeploymentProfile
beforeAll(async () => { test = await bench(serverInput(), password) })

describe('Tomcat 9.0.55 with two clients on a real server, login with a password', () => {
  it('finds both apps, the client of each and the upload folder', async () => {
    const ssh = await test.connect()
    const found = await listWebApps(ssh).finally(() => ssh.close())
    expect(found.map((app) => [app.fileName, app.springProfile, app.url]).sort()).toEqual([['clientone-crm-api.war', 'clientone', CLIENT_ONE], ['clienttwo-crm-api.war', 'clienttwo', CLIENT_TWO]])
    const app = found.find((item) => item.springProfile === 'clientone')!
    expect(app).toMatchObject({ uploadDirectory: '/root/crm_build', buildName: 'backend-build-clientone' })
    profile = test.profile({
      name: 'clientone', modulePath: 'crm-api', deploymentType: 'TOMCAT', remoteDirectory: app.directory, remoteFileName: app.fileName, uploadDirectory: app.uploadDirectory, buildName: app.buildName,
      composeDirectory: null, composeProject: null, composeService: null, rebuildImage: false, healthType: 'TOMCAT', healthUrl: app.url, expectedSpringProfile: 'clientone'
    })
  })

  it('deploys a WAR from a ZIP, keeps a dated copy and leaves the other client alone', async () => {
    const folder = tempDir()
    mkdirSync(join(folder, 'backend build'))
    copyFileSync(war('two'), join(folder, 'backend build', 'crm-api.war'))
    execFileSync('zip', ['-qr', 'backend build.zip', 'backend build'], { cwd: folder })
    const lines = test.watch(profile)
    await sleep(6_000)

    await test.finished(await test.deploy(await test.receive(join(folder, 'backend build.zip')), profile), 'SUCCESS')
    expect(await answer(CLIENT_ONE)).toBe('two')
    expect(await answer(CLIENT_TWO)).toBe('one')
    const saved = asRoot('ls /root/crm_build').split('\n').filter((name) => /^backend-build-clientone-\d\d-\d\d-\d{4}-\d\d-\d\d\.war$/.test(name))
    expect(saved).toHaveLength(1)
    expect(sha(`/root/crm_build/${saved[0]}`)).toBe(sha(war('two')))
    expect(asRoot(`ls -A ${profile.remoteDirectory} | grep tmp || true`), 'nothing is left in webapps').toBe('')
    await sleep(8_000)
    expect(lines.join('\n'), 'the open log shows the new start').toContain('has finished in')
  })

  it('refuses the WAR of another client, and the same WAR again', async () => {
    const [other, same] = [await test.receive(war('clienttwo')), await test.receive(war('two'))]
    await expect(test.deploy(other, profile)).rejects.toThrow('It needs a file for client "clientone", but this file is for "clienttwo".')
    expect((await test.finished(await test.deploy(same, profile), 'FAILED')).error).toContain('already runs exactly this file')
    expect(await answer(CLIENT_ONE)).toBe('two')
  })

  it('puts the old version back when the new one cannot start', async () => {
    const run = await test.finished(await test.deploy(await test.receive(war('broken')), profile), 'FAILED')
    expect(run.error).toContain('The old version is back and works.')
    expect(test.runs.log(run.id).map((line) => line.text).join('\n')).toContain('This release cannot start')
    expect([await answer(CLIENT_ONE), await answer(CLIENT_TWO)]).toEqual(['two', 'one'])
  })

  it('goes back to the first version with Roll back', async () => {
    await test.rollback()
    expect([await answer(CLIENT_ONE), await answer(CLIENT_TWO)]).toEqual(['one', 'one'])
    expect(sha(join(profile.remoteDirectory, profile.remoteFileName))).toBe(sha(war('one')))
  })
})
