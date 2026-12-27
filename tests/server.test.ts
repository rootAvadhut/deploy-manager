import { buildNameOf, stampedName } from '../src/shared/names'
import { buildNameFor } from '../src/main/core/tomcat'
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { copiedArtifacts } from '../src/main/core/docker'
import { fingerprintOf, attemptsFor, refusedLogin } from '../src/main/core/ssh'
import { knownFingerprints } from '../src/main/core/sshHome'
import { matchModule, type ModuleView } from '../src/main/core/stack'
import { appAnswers, readServerXml, readTomcatLine, tomcatOf, type TomcatWatch, stoppedSiblings } from '../src/main/core/tomcat'
import { schemas } from '../src/main/validation'
import { parseSshCommand } from '../src/shared/sshCommand'
import { composeProfile } from './helpers'

describe('Reading an ssh command', () => {
  it('takes the address, port, user and key', () => {
    expect(parseSshCommand('ssh -p 2222 root@10.0.0.1 ')).toEqual({ host: '10.0.0.1', port: 2222, username: 'root', keyPath: null })
    expect(parseSshCommand('ssh.exe -i "C:\\my keys\\id" -l deploy example.com')).toEqual({ host: 'example.com', port: 22, username: 'deploy', keyPath: 'C:\\my keys\\id' })
  })
  it('leaves anything else alone', () => { for (const text of ['', '10.0.0.1', 'ssh', 'ssh -p x host', 'ssh -o A=b host', 'ssh host uptime']) expect(parseSshCommand(text)).toBeNull() })
})

describe('Servers this PC already trusts', () => {
  const key = Buffer.from('server key'), other = Buffer.from('other key'), salt = Buffer.from('12345678901234567890')
  const hashed = `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update('[10.0.0.1]:2222').digest('base64')}`
  it('finds plain and hashed entries for exactly this address and port', () => {
    for (const name of ['[10.0.0.1]:2222', hashed]) {
      const file = `# comment\n${name} ssh-ed25519 ${key.toString('base64')}\n10.0.0.1 ssh-ed25519 ${other.toString('base64')}\n`
      expect(knownFingerprints(file, '10.0.0.1', 2222)).toEqual([fingerprintOf(key)])
      expect(knownFingerprints(file, '10.0.0.1', 22)).toEqual([fingerprintOf(other)])
      expect(knownFingerprints(file, '10.0.0.2', 2222)).toEqual([])
    }
  })
  it('never trusts a revoked key', () =>
    expect(knownFingerprints(`h ssh-ed25519 ${key.toString('base64')}\n@revoked h ssh-ed25519 ${key.toString('base64')}\n`, 'h', 22)).toEqual([]))
})

describe('Matching a server with a clone', () => {
  const module = (path: string, file: string) => ({ path, deployable: true, expectedArtifact: `D:\\clone\\${path}\\${file}`, port: 9098 })
  const views: ModuleView[] = [
    { mavenProfiles: [], modules: [module('lead-service', 'acme-lead-service.jar'), module('acme-api-gateway', 'acme-api-gateway.jar')] },
    { mavenProfiles: ['client'], modules: [module('lead-service', 'client-lead-service.jar')] }
  ]
  it('finds the file named in the Dockerfile', () => {
    expect(copiedArtifacts('WORKDIR /app\nCOPY ./acme-lead-service.jar app.jar\nCOPY --from=x a.jar b.jar\nCOPY config.yml .\nCOPY $JAR x.jar\nCOPY target/*.jar y.jar')).toEqual(['acme-lead-service.jar'])
  })
  it('matches by file name, so a different folder name is fine', () =>
    expect(matchModule('acme-api-gateway.jar', 'gateway', views)).toMatchObject({ modulePath: 'acme-api-gateway', mavenProfiles: [], problem: null }))
  it('finds the Maven profile that makes the name', () =>
    expect(matchModule('client-lead-service.jar', 'lead-service', views)).toMatchObject({ modulePath: 'lead-service', mavenProfiles: ['client'], problem: null }))
  it('leaves a renamed single service to a person', () => {
    const result = matchModule('globex-api.jar', 'globex-api', [{ mavenProfiles: [], modules: [module('', 'crm-api.jar')] }])
    expect(result).toMatchObject({ modulePath: '', localFileName: 'crm-api.jar' })
    expect(result.problem).toMatch(/only if this is the right client/)
  })
  it('refuses a clone that builds another client', () => {
    const result = matchModule('globex-lead-service.jar', 'lead-service', views)
    expect(result.modulePath).toBeNull()
    expect(result.problem).toBe('This clone builds acme-lead-service.jar, but the server runs globex-lead-service.jar.')
  })
})

describe('Deploying a WAR to Tomcat', () => {
  const app = tomcatOf({ remoteDirectory: '/opt/tomcat/webapps', remoteFileName: 'client-api.war' })
  const line = (text: string): string => `22-Dec-2026 18:31:52.313 INFO [Catalina-utility-1] org.apache.catalina.startup.HostConfig.${text}`
  const read = (...lines: string[]): TomcatWatch => {
    const watch: TomcatWatch = { position: 0, rest: '', started: false, finishedAt: null, failure: null, others: [] }
    lines.forEach((text, index) => readTomcatLine(watch, text, app, index))
    return watch
  }
  const starting = line('deployWAR Deploying web application archive [/opt/tomcat/webapps/client-api.war]')
  const finished = line('deployWAR Deployment of web application archive [/opt/tomcat/webapps/client-api.war] has finished in [32,926] ms')
  it('follows one deployment', () => {
    expect(app).toMatchObject({ log: '/opt/tomcat/logs/catalina.out', context: '/client-api' })
    expect(read(line('undeploy Undeploying context [/client-api]'), starting)).toMatchObject({ started: true, finishedAt: null, others: [] })
    expect(read(starting, finished)).toMatchObject({ finishedAt: 1, failure: null })
  })
  it('ignores the end of an earlier deployment', () => expect(read(finished, starting).finishedAt).toBeNull())
  it('sees a failure although Tomcat still says "has finished"', () =>
    expect(read(starting, '22-Dec-2026 18:31:52.700 SEVERE [x] org.apache.catalina.core.StandardContext.startInternal Context [/client-api] startup failed due to previous errors', finished).failure).toMatch(/failed to start/))
  it('does not blame a late failure of the old file on the new one', () => {
    const late = 'SEVERE Context [/client-api] startup failed due to previous errors'
    expect(read(late, starting)).toMatchObject({ started: true, failure: null })
    expect(read(starting, late).failure).not.toBeNull()
  })
  it('notices when a neighbour in the same Tomcat stops answering', () => {
    const before = new Map([['/a-api', 401], ['/b-api', 401], ['/docs', 404]])
    expect(stoppedSiblings(before, new Map(before))).toEqual([])
    expect(stoppedSiblings(before, new Map([['/a-api', 401], ['/b-api', 404], ['/docs', 404]]))).toEqual(['/b-api'])
    expect(stoppedSiblings(before, new Map([['/a-api', 200]]))).toEqual(['/b-api'])
  })
  it('is not confused by other apps in the same Tomcat', () => {
    const other = [starting, finished].map((text) => text.replace('client-api', 'client-api-2'))
    expect(read(...other, 'SEVERE Context [/client-api-2] startup failed', line('undeploy Undeploying context [/other]'))).toMatchObject({ started: false, finishedAt: null, failure: null, others: ['/other'] })
  })
  it('needs an answer from the app itself', () => expect([200, 302, 401, 403, 404, 500, 503, 0].filter(appAnswers)).toEqual([200, 302, 401, 403]))
  it('reads the plain port and skips comments, TLS and AJP', () => {
    const xml = '<!-- <Connector port="1" /> --><Connector port="8443" SSLEnabled="true"/><Connector protocol="AJP/1.3" port="8009"/><Connector port="8080" protocol="HTTP/1.1"/><Host name="x" appBase="apps">'
    expect(readServerXml(xml)).toEqual({ appBase: 'apps', port: 8080 })
  })
  it('keeps uploads out of webapps', () => {
    const { projectName: _a, projectPath: _b, serverName: _c, ...input } = composeProfile({ deploymentType: 'TOMCAT', healthType: 'TOMCAT', healthUrl: 'http://localhost:8080/client-api/', remoteDirectory: '/opt/tomcat/webapps', remoteFileName: 'client-api.war', uploadDirectory: '/root/builds' })
    expect(schemas.profile.safeParse(input).success).toBe(true)
    for (const healthUrl of ['http://localhost:8080/other-api/', 'http://localhost:8080/client-api-2/', 'http://localhost:8080/']) expect(schemas.profile.safeParse({ ...input, healthUrl }).success).toBe(false)
    for (const uploadDirectory of [null, '/opt/tomcat/webapps', '/opt/tomcat/webapps/x']) expect(schemas.profile.safeParse({ ...input, uploadDirectory }).success).toBe(false)
  })
})

describe('Names of new WARs', () => {
  it('uses day, month, year and 24-hour time', () => {
    expect(stampedName('crm-api-backend-build-clientone', new Date(2026, 11, 28, 3, 2))).toBe('crm-api-backend-build-clientone-28-12-2026-03-02.war')
    expect(stampedName('a', new Date(2027, 0, 5, 15, 7))).toBe('a-05-01-2027-15-07.war')
  })
  it('finds the name behind every way the date was written', () => {
    for (const date of ['24-12-26-1750', '22-12-1730', '21-12-26', '25-11-2026-16-50']) expect(buildNameOf(`crm-api-backend-build-clientone-${date}.war`)).toBe('crm-api-backend-build-clientone')
    for (const name of ['globex-clientone-crm-api.war', 'app-2.war', 'x.zip']) expect(buildNameOf(name)).toBeNull()
  })
  it('takes the name of the file that is live, and never that of another client', () => {
    const uploaded = [{ name: 'northwind-build-clienttwo-23-12-26-1436.war', size: 5 }, { name: 'crm-build-client-one-23-12-26-1630.war', size: 7 }, { name: 'crm-build-clientone-22-12-26.war', size: 9 }]
    expect(buildNameFor(uploaded, { size: 9, springProfile: 'clientone' })).toBe('crm-build-clientone')
    expect(buildNameFor(uploaded, { size: 1, springProfile: 'clientone' })).toBe('crm-build-client-one')
    expect(buildNameFor(uploaded, { size: 1, springProfile: 'other' })).toBeNull()
  })
})

describe('Login with and without a key', () => {
  it('tries only what the server accepts', () => {
    expect(attemptsFor('PASSWORD', ['publickey', 'password'])).toEqual(['password'])
    expect(attemptsFor('PASSWORD', ['publickey', 'keyboard-interactive'])).toEqual(['keyboard-interactive'])
    expect(attemptsFor('PASSWORD', ['publickey'])).toEqual([])
    expect(attemptsFor('KEY', ['password'])).toEqual([])
    expect(attemptsFor('AGENT', ['publickey'])).toEqual(['agent'])
  })
  it('says what to do when the login cannot work', () => {
    expect(refusedLogin('PASSWORD', ['publickey'])).toMatchObject({ message: expect.stringMatching(/only SSH keys/), hint: expect.stringMatching(/ssh-keygen/) })
    expect(refusedLogin('PASSWORD', ['password']).hint).toMatch(/username and the password/)
    expect(refusedLogin('KEY', ['password']).message).toMatch(/does not accept SSH keys/)
    expect(refusedLogin('KEY', ['publickey', 'password']).hint).toMatch(/authorized_keys/)
  })
})
