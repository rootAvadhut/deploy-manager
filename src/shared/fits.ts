import type { BuildRecord, DeploymentProfile, DiscoveredProject, ReceivedFit } from './types'

type SourceProject = Pick<DiscoveredProject, 'path' | 'buildTool' | 'modules'>
/** What decides whether a file fits. The setup window asks this for places that have no profile yet. */
export type FitPlace = Pick<DeploymentProfile, 'id' | 'name' | 'serverName' | 'environment' | 'projectId' | 'projectPath' | 'modulePath' | 'remoteFileName' | 'expectedSpringProfile'>
const stem = (path: string): string => path.split(/[\\/]/).at(-1)!.replace(/\.(jar|war)$/i, '').toLowerCase()
const endingOf = (name: string): string => name.slice(-4).toLowerCase()

/**
 * Tells for every deployment profile whether a received file belongs there.
 * Acme and Globex services have the same service names, so the file name and the settings files inside tell those two apart.
 */
export function fitsOf(file: Pick<BuildRecord, 'artifactName' | 'artifactBakedProfile' | 'received'>, profiles: FitPlace[], projects: SourceProject[]): ReceivedFit[] {
  const name = file.artifactName ?? ''
  const moduleOf = (profile: FitPlace): { service: string | null; names: string[] } => {
    // Without a clone the profile remembers the service of the file it was made for.
    if (profile.projectId === null) return { service: profile.modulePath || null, names: [stem(profile.remoteFileName)] }
    const project = projects.find((item) => item.path.toLowerCase() === profile.projectPath.toLowerCase())
    const module = project?.modules.find((item) => item.path === profile.modulePath)
    return { service: project?.buildTool === 'MAVEN' && module ? module.name : null, names: [profile.remoteFileName, ...(module?.expectedArtifact ? [module.expectedArtifact] : [])].map(stem) }
  }
  const allNames = [...profiles.flatMap((profile) => moduleOf(profile).names), ...projects.flatMap((project) => project.modules.flatMap((module) => (module.deployable && module.expectedArtifact ? [stem(module.expectedArtifact)] : [])))]
  // "acme-onboarding-service-14-12-26" carries the name "acme-onboarding-service". The longest name wins.
  const carried = allNames.filter((item) => stem(name) === item || stem(name).startsWith(`${item}-`) || stem(name).startsWith(`${item} `) || stem(name).startsWith(`${item}_`)).sort((a, b) => b.length - a.length)[0] ?? null
  const received = file.received?.artifactId ?? null
  // "acme-lead-service" and "globex-lead-service" differ only in the first word, which names the product.
  const words = stem(name).split(/[-_ ]/)
  const twin = (names: string[]): boolean => names.some((item) => { const [first, ...rest] = item.split(/[-_ ]/); return rest.length > 0 && words[0] !== first && rest.every((word, index) => words[index + 1] === word) })
  // Globex files bring application-globex.yml, and Globex files are called globex-something.
  const brands = (names: string[]): string[] => (file.received?.settings ?? []).filter((setting) => names.some((item) => item.startsWith(`${setting.toLowerCase()}-`)))
  return profiles.map((profile) => {
    const { service, names } = moduleOf(profile)
    const client = profile.expectedSpringProfile
    const problem = endingOf(name) !== endingOf(profile.remoteFileName) ? `It needs a ${endingOf(profile.remoteFileName)} file.`
      : received && service && received !== service ? `It deploys "${service}", but this file is "${received}".`
        : client && file.artifactBakedProfile !== client ? `It needs a file for client "${client}", but this file ${file.artifactBakedProfile ? `is for "${file.artifactBakedProfile}"` : 'does not name any client'}.`
          : !client && !(carried && names.includes(carried)) && (carried || twin(names)) ? `It runs ${profile.remoteFileName}, but this file is called ${name}.`
            : !client && brands(allNames).length > 0 && brands(names).length === 0 ? `This file was built for "${brands(allNames)[0]}".` : null
    const warning = problem ? null
      : !received || !service ? 'This file does not say which service it is.'
        : !client && !carried && brands(names).length === 0 ? `This file is called ${name}, but it would replace ${profile.remoteFileName}. The name does not prove that it belongs there.` : null
    return { profileId: profile.id, name: profile.name, serverName: profile.serverName, environment: profile.environment, problem, warning }
  })
}
