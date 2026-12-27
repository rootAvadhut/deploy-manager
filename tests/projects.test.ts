import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ArtifactCandidate } from '@shared/types'
import { profileFromProperties, profileFromYaml, selectArtifact } from '../src/main/core/artifact'
import { findProjectRoots, inspectProject, placeholderDefault } from '../src/main/core/discovery'
import { tempDir, writeFiles } from './helpers'

const boot = (config: string): string => `<plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId><configuration>${config}</configuration></plugin>`
const child = (name: string, build: string, dependencies = ''): string => `<project><parent><artifactId>root</artifactId><version>1.0.0</version></parent><artifactId>${name}</artifactId>${dependencies}<build>${build}</build></project>`

function multiModule(): string {
  const root = tempDir()
  writeFiles(root, {
    'pom.xml': `<project><artifactId>root</artifactId><version>1.0.0</version><packaging>pom</packaging><!-- <module>commented-out</module> -->
      <modules><module>common</module><module>lead-service</module></modules><properties><java.version>17</java.version><jar.prefix>one</jar.prefix></properties>
      <build><plugins>${boot('<skip>true</skip>')}</plugins></build>
      <profiles><profile><id>client</id><properties><jar.prefix>two</jar.prefix></properties></profile></profiles></project>`,
    'common/pom.xml': child('common', ''),
    'lead-service/pom.xml': child('lead-service', `<finalName>\${jar.prefix}-lead</finalName><plugins>${boot('<skip>false</skip><outputDirectory>${project.basedir}</outputDirectory>')}</plugins>`,
      '<dependencies><dependency><artifactId>spring-boot-starter-actuator</artifactId></dependency></dependencies>'),
    'lead-service/src/main/resources/application.yml': 'server:\n  port: ${SERVER_PORT:9098}\n  servlet:\n    context-path: /api/lead\n---\nserver:\n  port: 1\n',
    'docker-compose.yml': 'services:\n  lead:\n    build:\n      context: ./lead-service\n'
  })
  return root
}

describe('Reading a multi-module project', () => {
  it('finds the runnable service, its file and its health address', async () => {
    const root = multiModule()
    const project = await inspectProject(root)
    expect(project.modules.map((module) => [module.path, module.deployable])).toEqual([['common', false], ['lead-service', true]])
    expect(project.modules[1]).toMatchObject({ expectedArtifact: join(root, 'lead-service', 'one-lead.jar'), port: 9098, healthPath: '/api/lead/actuator/health', javaVersion: '17' })
    expect(project.composeServices).toEqual([{ file: 'docker-compose.yml', service: 'lead', modulePath: 'lead-service' }])
  })
  it('uses the chosen Maven profile for the file name', async () => {
    const root = multiModule()
    expect((await inspectProject(root, ['client'])).modules[1]!.expectedArtifact).toBe(join(root, 'lead-service', 'two-lead.jar'))
  })
  it('keeps clones apart and skips copies inside tool folders', async () => {
    const root = tempDir()
    const pom = '<project><artifactId>same</artifactId><version>1</version></project>'
    writeFiles(root, { 'a/pom.xml': pom, 'a/module/pom.xml': pom, 'b/pom.xml': pom, '.claude/worktrees/x/pom.xml': pom, 'c/target/y/pom.xml': pom, 'g/build.gradle.kts': 'id("org.springframework.boot")' })
    expect(await findProjectRoots(root, 4)).toEqual([join(root, 'a'), join(root, 'b'), join(root, 'g')])
  })
  it('reads defaults from placeholders', () => {
    expect(placeholderDefault('${PORT:8080}')).toBe('8080')
    expect(placeholderDefault('${PORT}')).toBeNull()
  })
})

describe('Choosing the file to deploy', () => {
  const file = (path: string, runnable: boolean, expected = false): ArtifactCandidate => ({ path, fileName: 'lead.jar', size: 1, modifiedAt: '', runnable, startClass: null, bootVersion: null, bakedProfile: null, expected })
  it('takes the runnable JAR when a thin one has the same name', () => expect(selectArtifact([file('target/lead.jar', false, true), file('lead.jar', true)])?.path).toBe('lead.jar'))
  it('takes the one the build file names when two are runnable', () => expect(selectArtifact([file('target/lead.jar', true), file('lead.jar', true, true)])?.path).toBe('lead.jar'))
  it('asks instead of guessing', () => expect(selectArtifact([file('a.jar', true), file('b.jar', true)])).toBeNull())
  it('fails when nothing can run', () => { expect(() => selectArtifact([])).toThrow(/no JAR/); expect(() => selectArtifact([file('a.jar', false)])).toThrow(/non-runnable/) })
  it('reads the Spring profile baked into the file', () => {
    expect(profileFromProperties('a=1\n#spring.profiles.active=prod\r\nspring.profiles.active=clientone\r\n')).toBe('clientone')
    expect(profileFromYaml('spring:\n  application:\n    name: x\n---\nspring:\n  profiles:\n    active: uat\n')).toBe('uat')
  })
})
