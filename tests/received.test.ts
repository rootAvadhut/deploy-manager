import { describe, expect, it } from 'vitest'
import type { Received } from '@shared/types'
import { fitsOf } from '../src/shared/fits'
import { driveProblem, nameFromHeader, parseDriveLink, safeName } from '../src/main/core/received'
import type { ArtifactFacts, ZipEntry } from '../src/main/core/artifact'
import { differences, judge, settingsIn } from '../src/main/core/compare'
import { composeProfile } from './helpers'

const id = '1A2b3C4d5E6f7G8h9I0jKLmnopQRstuv_-X'

describe('Google Drive links', () => {
  it.each([
    `https://drive.google.com/file/d/${id}/view?usp=sharing`, `https://drive.google.com/file/d/${id}/view?usp=drive_link`, `https://drive.google.com/file/u/1/d/${id}/edit`,
    `https://drive.google.com/open?id=${id}`, `https://drive.google.com/uc?export=download&id=${id}`, `https://drive.usercontent.google.com/download?id=${id}&export=download`,
    `Latest build https://drive.google.com/file/d/${id}/view please deploy`
  ])('reads %s', (link) => expect(new URL(parseDriveLink(link).url).searchParams.get('id')).toBe(id))
  it('only ever downloads from Google, whatever was pasted', () => expect(new URL(parseDriveLink(`https://drive.google.com/file/d/${id}/view?next=https://evil.example`).url).host).toBe('drive.usercontent.google.com'))
  it('keeps the key that older links need', () => expect(parseDriveLink(`https://drive.google.com/file/d/${id}/view?resourcekey=0-abc`).url).toContain('resourcekey=0-abc'))
  it.each([
    ['https://drive.google.com/drive/folders/1A2b3C4d5E6f7G8h9I0j', /folder/], [`https://docs.google.com/document/d/${id}/edit`, /does not point to a file/], ['https://wetransfer.com/downloads/abc', /wetransfer\.com/],
    [`https://drive.google.com.evil.example/file/d/${id}/view`, /evil\.example/], ['crm-api.zip', /not a link/]
  ])('refuses %s', (link, reason) => expect(() => parseDriveLink(link)).toThrow(reason))
})

describe('Answers from Google Drive', () => {
  it('accepts a file', () => expect(driveProblem(200, 'application/zip', '')).toBeNull())
  it('explains a private file', () => expect(driveProblem(200, 'text/html; charset=utf-8', '<title>Sign in</title>')?.hint).toMatch(/Anyone with the link/))
  it('explains a missing file', () => expect(driveProblem(404, 'text/html', '')?.message).toMatch(/no file/))
  it('takes the name but never a folder', () => {
    expect(nameFromHeader('attachment; filename="crm-api.zip"; filename*=UTF-8\'\'crm%20api.zip')).toBe('crm api.zip')
    expect(nameFromHeader('attachment; filename="..\\\\..\\\\Startup\\\\x.jar"')).toBe('x.jar')
    expect(safeName('../../etc/app.jar')).toBe('app.jar')
  })
})

describe('Where a received file may go', () => {
  const module = (path: string, name: string, file: string) => ({ path, name, packaging: 'jar', deployable: true, javaVersion: '17', expectedArtifact: `D:\\x\\target\\${file}`, port: null, healthPath: null })
  const projects = [
    { path: 'D:\\acme', buildTool: 'MAVEN' as const, modules: [module('onboarding-service', 'onboarding-service', 'acme-onboarding-service.jar'), module('lead-service', 'lead-service', 'acme-lead-service.jar')] },
    { path: 'D:\\globex', buildTool: 'MAVEN' as const, modules: [module('onboarding-service', 'onboarding-service', 'globex-onboarding-service.jar')] },
    { path: 'D:\\clientone', buildTool: 'MAVEN' as const, modules: [module('', 'crm-api', 'crm-api.war')] }
  ]
  const profiles = [
    composeProfile({ id: 1, name: 'acme onboarding', projectPath: 'D:\\acme', modulePath: 'onboarding-service', remoteFileName: 'acme-onboarding-service.jar' }),
    composeProfile({ id: 2, name: 'acme lead', projectPath: 'D:\\acme', modulePath: 'lead-service', remoteFileName: 'acme-lead-service.jar' }),
    composeProfile({ id: 3, name: 'globex onboarding', projectPath: 'D:\\globex', modulePath: 'onboarding-service', remoteFileName: 'globex-onboarding-service.jar' }),
    composeProfile({ id: 4, name: 'Client One', projectPath: 'D:\\clientone', modulePath: '', remoteFileName: 'globex-clientone-crm-api.war', expectedSpringProfile: 'clientone' })
  ]
  const received = (artifactId: string | null, settings: string[]): Received => ({ file: 'x.zip', link: null, artifactId, madeAt: null, settings })
  const fits = (artifactName: string, artifactId: string | null, artifactBakedProfile: string | null = null, settings: string[] = []) => Object.fromEntries(fitsOf({ artifactName, artifactBakedProfile, received: received(artifactId, settings) }, profiles, projects).map((fit) => [fit.profileId, fit]))

  it('keeps Acme and Globex apart by the file name', () => {
    for (const name of ['acme-onboarding-service.jar', 'acme-onboarding-service-14-12-26-1620.jar', 'acme-onboarding-service (1).jar']) {
      const found = fits(name, 'onboarding-service')
      expect(found[1]).toMatchObject({ problem: null, warning: null })
      expect(found[3]!.problem).toMatch(/is called acme/)
    }
    expect(fits('globex-onboarding-service.jar', 'onboarding-service')[1]!.problem).toMatch(/is called globex/)
  })
  it('refuses another service, client or file type', () => {
    expect(fits('acme-onboarding-service.jar', 'onboarding-service')[2]!.problem).toMatch(/lead-service/)
    expect(fits('crm-api.war', 'crm-api', 'clienttwo')[4]!.problem).toMatch(/clienttwo/)
    expect(fits('crm-api.war', 'crm-api')[4]!.problem).toMatch(/clientone/)
    expect(fits('acme-onboarding-service.jar', 'onboarding-service')[4]!.problem).toMatch(/\.war/)
  })
  it('accepts any name when the client inside proves it', () => expect(fits('crm-api-backend-build-clientone-24-12-26-1750.war', 'crm-api', 'clientone')[4]).toMatchObject({ problem: null, warning: null }))
  it('knows a renamed Globex file by its settings', () => {
    expect(fits('build.jar', 'onboarding-service', null, ['globex'])[1]!.problem).toMatch(/built for "globex"/)
    expect(fits('build.jar', 'onboarding-service', null, ['globex'])[3]).toMatchObject({ problem: null, warning: null })
  })
  it('refuses the same service of another product, even when no clone of that product is known', () => {
    const [globex] = fitsOf({ artifactName: 'acme-onboarding-service-14-12-26-1620.jar', artifactBakedProfile: null, received: received('onboarding-service', []) }, [composeProfile({ modulePath: 'onboarding-service', remoteFileName: 'globex-onboarding-service.jar' })], [])
    expect(globex!.problem).toMatch(/It runs globex-onboarding-service.jar/)
  })
  it('knows where a file belongs without a clone', () => {
    const bare = [composeProfile({ projectId: null, projectPath: '', modulePath: 'crm-api', remoteFileName: 'shop.war', expectedSpringProfile: 'clientone' })]
    const one = (artifactName: string, service: string, client: string | null) => fitsOf({ artifactName, artifactBakedProfile: client, received: received(service, []) }, bare, [])[0]!
    expect(one('crm-api-clientone-30-12.war', 'crm-api', 'clientone')).toMatchObject({ problem: null, warning: null })
    expect(one('crm-api.war', 'crm-api', 'clienttwo').problem).toMatch(/clienttwo/)
    expect(one('hrms.war', 'hrms', 'clientone').problem).toMatch(/It deploys "crm-api"/)
  })
  it('refuses the neighbour of the right service, when only the server tells the names', () => {
    const bare = ['acme-orders-service.jar', 'acme-billing-service.jar'].map((remoteFileName) => composeProfile({ projectId: null, projectPath: '', modulePath: 'orders-service', remoteFileName }))
    const found = fitsOf({ artifactName: 'acme-orders-service.jar', artifactBakedProfile: null, received: received('orders-service', []) }, bare, [])
    expect(found.map((fit) => fit.problem)).toEqual([null, expect.stringMatching(/It runs acme-billing-service.jar/)])
  })
  it('warns when nothing proves the product', () => {
    expect(fits('build.jar', 'onboarding-service')[1]!.warning).toMatch(/does not prove/)
    expect(fits('build.jar', null)[1]!.warning).toMatch(/does not say/)
  })
})

describe('Compared with the live file', () => {
  const facts = (changes: Partial<ArtifactFacts>): ArtifactFacts => ({ runnable: true, startClass: 'x', bootVersion: null, bakedProfile: null, version: null, artifactId: 'onboarding-service', madeAt: '2026-12-24T12:00:00.000Z', settings: [], ...changes })
  it('refuses a file without the settings the live service runs with', () => expect(judge(facts({ settings: ['globex'] }), facts({}), ['globex']).problem).toMatch(/another product/))
  it('refuses another service', () => expect(judge(facts({}), facts({ artifactId: 'lead-service' }), []).problem).toMatch(/lead-service/))
  it('has a doubt about an older file, and about foreign settings', () => {
    expect(judge(facts({}), facts({ madeAt: '2026-12-22T12:00:00.000Z' }), []).doubts).toEqual([expect.stringMatching(/older than the live one/)])
    expect(judge(facts({}), facts({ settings: ['globex'] }), []).doubts).toEqual([expect.stringMatching(/settings for "globex"/)])
    expect(judge(facts({}), facts({ madeAt: '2026-12-25T12:00:00.000Z' }), [])).toEqual({ problem: null, doubts: [] })
  })
  it('names what changed, with inner classes counted as their class', () => {
    const entry = (name: string, crc: number) => ({ name, crc }) as ZipEntry
    const base = 'BOOT-INF/classes/com/x/'
    expect(differences(
      [entry(`${base}Order.class`, 1), entry(`${base}Order$1.class`, 2), entry(`${base}Old.class`, 3), entry('BOOT-INF/lib/a-1.jar', 4), entry('BOOT-INF/lib/b-1.jar', 5), entry('META-INF/MANIFEST.MF', 6)],
      [entry(`${base}Order$1.class`, 9), entry(`${base}Order.class`, 1), entry(`${base}New.class`, 3), entry('BOOT-INF/lib/a-2.jar', 4), entry('BOOT-INF/lib/b-1.jar', 7), entry('META-INF/MANIFEST.MF', 8)]
    )).toEqual({ added: ['a-2.jar', 'New'], changed: ['Order'], removed: ['a-1.jar', 'Old'], lost: ['Old'] })
  })
  it('sees a change inside a shared library that keeps its name, and lists settings first', () => {
    const entry = (name: string, crc: number) => ({ name, crc }) as ZipEntry
    expect(differences(
      [entry('BOOT-INF/lib/common-1.0.0-SNAPSHOT.jar', 1), entry('BOOT-INF/lib/common-1.0.0-SNAPSHOT.jar!/com/x/Security.class', 2), entry('BOOT-INF/classes/application.yml', 3)],
      [entry('BOOT-INF/lib/common-1.0.0-SNAPSHOT.jar', 9), entry('BOOT-INF/lib/common-1.0.0-SNAPSHOT.jar!/com/x/Security.class', 8), entry('BOOT-INF/classes/application.yml', 7)]
    ).changed).toEqual(['application.yml', 'Security'])
  })
  it('reads settings by their full name', () => {
    expect([...settingsIn('application.properties', '# note\nactive.deployed.env = PROD\r\nurl=http://x?a=b\nlong=a\\\n  b\nempty=')]).toEqual([['active.deployed.env', 'PROD'], ['url', 'http://x?a=b'], ['long', 'ab'], ['empty', '']])
    expect([...settingsIn('application.yml', 'spring:\n  jpa: { ddl-auto: none }\nlist: [a, b]\n---\nx: 1\n')]).toEqual([['spring.jpa.ddl-auto', 'none'], ['list.0', 'a'], ['list.1', 'b'], ['part 2.x', '1']])
  })
})
