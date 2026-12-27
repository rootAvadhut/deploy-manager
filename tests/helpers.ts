import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DeploymentProfile } from '@shared/types'

export const tempDir = (): string => mkdtempSync(join(tmpdir(), 'deploy-manager-test-'))
export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), content) }
}

export const composeProfile = (changes: Partial<DeploymentProfile> = {}): DeploymentProfile => ({
  id: 1, name: 'lead DEV', projectId: 1, modulePath: 'lead-service', serverId: 1, environment: 'DEVELOPMENT', deploymentType: 'DOCKER_COMPOSE',
  remoteDirectory: '/root/acme/lead-service', remoteFileName: 'acme-lead-service.jar', uploadDirectory: null, buildName: null, composeDirectory: '/root/acme', composeFiles: [], composeEnvFiles: [],
  composeProject: 'acme', composeService: 'lead-service', rebuildImage: true, systemdService: null, restartCommand: null, statusCommand: null,
  healthType: 'DOCKER', healthUrl: null, healthPort: null, healthTimeoutSeconds: 600, autoRollback: true, expectedSpringProfile: null, mavenProfiles: [],
  projectName: 'acme', projectPath: 'D:\\acme', serverName: 'DEV', ...changes
})
