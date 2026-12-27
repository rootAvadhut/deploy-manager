import { describe, expect, it } from 'vitest'
import { assertSameClient, expiredBackups, isListening, placeOf, recoveryFor, remoteFileName, unitState } from '../src/main/core/deploy'
import { collateralChanges, composeCommand, findCopy, parseComposeService, targetMismatches, type ContainerFacts } from '../src/main/core/docker'
import { schemas } from '../src/main/validation'
import { composeProfile } from './helpers'

const container = (labels: Record<string, string>): ContainerFacts => ({ id: 'c1', name: 'acme-lead-service-1', imageId: 'sha256:1', imageName: 'acme/lead-service:latest', running: true, state: 'running', health: 'healthy', restarts: 0, startedAt: '', springProfiles: [],
  labels: Object.fromEntries(Object.entries(labels).map(([key, value]) => [`com.docker.compose.${key}`, value])) })

describe('Staying on the right target', () => {
  it('accepts the matching container', () => expect(targetMismatches(composeProfile(), container({ service: 'lead-service', project: 'acme', 'project.working_dir': '/root/acme' }))).toEqual([]))
  it('refuses another client stack with the same service name', () =>
    expect(targetMismatches(composeProfile(), container({ service: 'lead-service', project: 'globex', 'project.working_dir': '/root/globex_demo' }))).toHaveLength(2))
  it('spells out folder, project and files in every compose command', () => {
    expect(composeCommand(composeProfile({ composeFiles: ['docker-compose.yml', '/opt/x.yml'], composeEnvFiles: ['.env.uat'] }), 'up', '-d', 'lead-service')).toBe(
      'cd /root/acme && docker compose --project-directory /root/acme --env-file /root/acme/.env.uat -f /root/acme/docker-compose.yml -f /opt/x.yml -p acme up -d lead-service')
  })
  it('notices when other containers were replaced', () =>
    expect(collateralChanges(new Map([['a', '1'], ['b', '2'], ['own', '3']]), new Map([['a', '1'], ['b', '9'], ['own', '4']]), ['own'])).toEqual(['b']))
  it('fails for a service the compose file does not have', () => expect(() => parseComposeService('{"services":{"a":{}}}', 'b')).toThrow())
})

describe('Checking the Dockerfile', () => {
  const dockerfile = 'FROM eclipse-temurin:17-jre-alpine\nWORKDIR /app\nCOPY acme-lead-service.jar app.jar\nENTRYPOINT ["java","-jar","app.jar"]'
  it('finds where the JAR ends up', () => expect(findCopy(dockerfile, 'acme-lead-service.jar')).toEqual({ found: true, target: '/app/app.jar' }))
  it('notices a file the image would ignore', () => expect(findCopy(dockerfile, 'globex-lead-service.jar').found).toBe(false))
  it('understands wildcards, flags and folders', () => expect(findCopy('WORKDIR /app\nCOPY --chown=a:b target/*.jar ./libs/', 'target/x.jar')).toEqual({ found: true, target: '/app/libs/x.jar' }))
  it('ignores files copied from another build stage', () => expect(findCopy('COPY --from=build /x/app.jar app.jar', 'app.jar').found).toBe(false))
})

describe('Health and backups', () => {
  const table = '  sl  local_address rem_address   st\n   0: 00000000:238A 00000000:0000 0A 00000000:00000000 00:00000000\n   1: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000'
  it('only counts a port that is listening', () => { expect(isListening(table, 9098)).toBe(true); expect(isListening(table, 8080)).toBe(false); expect(isListening(table, 9099)).toBe(false) })
  it('never lists a file it did not create', () => {
    const names = ['20260101T000000-0000000f-app.jar', '20260102T000000-0000000e-app.jar', '20260103T000000-0000000a-app.jar', 'app.jar', 'important.jar', '20260101T000000-00000001-other.jar', '20260101T000000-00000001-appxjar']
    expect(expiredBackups(names, 'app.jar', 2, '20260103T000000-0000000a')).toEqual([{ name: '20260101T000000-0000000f-app.jar', label: '20260101T000000-0000000f' }])
  })
  it('never removes the backup it just made, even when this PC has a slow clock', () => {
    const names = ['20260105T000000-00000001-app.jar', '20260106T000000-00000002-app.jar', '20200101T000000-00000003-app.jar']
    expect(expiredBackups(names, 'app.jar', 1, '20200101T000000-00000003').map((item) => item.label)).not.toContain('20200101T000000-00000003')
  })
  it('reads a crash loop from systemd', () => {
    expect(unitState('ActiveState=activating\nNRestarts=4\n')).toEqual({ state: 'activating', restarts: 4 })
    expect(unitState('ActiveState=active\n')).toEqual({ state: 'active', restarts: 0 })
  })
  it('only accepts plain JAR and WAR names', () => { expect(remoteFileName('crm-api.war')).toBe('crm-api.war'); for (const bad of ['../x.jar', 'x.sh', '-x.jar', 'a b.jar', '']) expect(() => remoteFileName(bad)).toThrow() })
})

describe('After a failed deployment', () => {
  const facts = { restart: 'ENDED' as const, live: 'NEW' as const, oldContainerRunning: false, workedBefore: true, autoRollback: true }
  it('puts everything back when the new version does not start', () => expect(recoveryFor(facts)).toBe('FULL'))
  it('leaves it to the user when automatic rollback is off', () => expect(recoveryFor({ ...facts, autoRollback: false })).toBe('LEAVE'))
  it('does not restart a service that never stopped', () => expect(recoveryFor({ ...facts, oldContainerRunning: true })).toBe('FILE_ONLY'))
  it('does nothing when the file was never replaced', () => expect(recoveryFor({ ...facts, restart: 'NOT_STARTED', live: 'OLD' })).toBe('NOTHING'))
  it('puts the file back when only the file was replaced', () => expect(recoveryFor({ ...facts, restart: 'NOT_STARTED' })).toBe('FILE_ONLY'))
  it('touches nothing while the restart may still be running', () => expect(recoveryFor({ ...facts, restart: 'UNKNOWN', oldContainerRunning: true })).toBe('WAIT'))
  it('never overwrites what someone else deployed in the meantime', () => {
    for (const restart of ['NOT_STARTED', 'ENDED'] as const) expect(recoveryFor({ ...facts, restart, live: 'OTHER' })).toBe('FOREIGN')
    expect(recoveryFor({ ...facts, live: 'OTHER', oldContainerRunning: true })).toBe('FOREIGN')
  })
  it('does not go back to a version that did not work either', () => expect(recoveryFor({ ...facts, workedBefore: false })).toBe('LEAVE'))
  it('refuses a file for another client than the live one', () => {
    expect(() => assertSameClient('clientone', 'clienttwo', 'this file')).toThrow(/clientone.*clienttwo/)
    expect(() => assertSameClient('clientone', null, 'this file')).toThrow(/no client/)
    expect(() => assertSameClient('clientone', 'clientone', 'this file')).not.toThrow()
    expect(() => assertSameClient(null, 'clientone', 'this file')).not.toThrow()
  })
  it('ties a backup to one server, file and service', () => {
    const server = { host: '10.0.0.1', port: 22 } as Parameters<typeof placeOf>[1]
    const place = placeOf(composeProfile(), server)
    for (const other of [placeOf(composeProfile({ remoteDirectory: '/root/globex' }), server), placeOf(composeProfile({ composeProject: 'globex' }), server), placeOf(composeProfile(), { ...server, host: '10.0.0.2' })]) expect(other).not.toBe(place)
  })
})

describe('Checking a deployment profile', () => {
  const { projectName: _a, projectPath: _b, serverName: _c, ...input } = composeProfile()
  it('accepts a complete one', () => expect(schemas.profile.parse(input)).toMatchObject({ composeService: 'lead-service' }))
  it('insists on the compose project, which separates client stacks', () => expect(schemas.profile.safeParse({ ...input, composeProject: '' }).success).toBe(false))
  it('needs a real way to see that the process stays up', () => {
    const running = { ...input, healthType: 'RUNNING' as const }
    expect(schemas.profile.safeParse(running).success).toBe(true)
    expect(schemas.profile.safeParse({ ...running, healthTimeoutSeconds: 30 }).success).toBe(false)
    expect(schemas.profile.safeParse({ ...running, deploymentType: 'CUSTOM', restartCommand: './restart.sh' }).success).toBe(false)
  })
  it('refuses unsafe values', () => {
    for (const change of [{ remoteDirectory: '/root/../etc' }, { remoteFileName: 'x.sh' }, { composeService: '--privileged' }, { composeProject: 'a;b' }, { healthType: 'HTTP', healthUrl: 'file:///etc/passwd' }]) {
      expect(schemas.profile.safeParse({ ...input, ...change }).success).toBe(false)
    }
  })
})
