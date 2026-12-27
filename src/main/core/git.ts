import type { GitInfo } from '@shared/types'
import { UserError } from './errors'
import { capture } from './process'

// Status must not take the index lock: IntelliJ may be using the same clone.
const git = (cwd: string, ...args: string[]) => capture('git', ['--no-optional-locks', ...args], { cwd })

export function cleanRemote(url: string): string {
  return url.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/i, '$1')
}

/** Reads repository facts. Never changes the repository. */
export async function readGitInfo(path: string): Promise<GitInfo | null> {
  try {
    const inside = await git(path, 'rev-parse', '--is-inside-work-tree')
    if (inside.code !== 0 || inside.stdout.trim() !== 'true') return null
    const [branch, log, status, remote] = await Promise.all([
      git(path, 'branch', '--show-current'),
      git(path, 'log', '-1', '--format=%H%x1f%h%x1f%s%x1f%cI'),
      git(path, 'status', '--porcelain'),
      git(path, 'remote', 'get-url', 'origin')
    ])
    if (status.code !== 0) throw new UserError(`Git could not read the status of ${path}: ${status.stderr.trim()}`)
    const [commit, commitShort, commitMessage, commitDate] = log.code === 0 ? log.stdout.trim().split('\x1f') : []
    return {
      branch: branch.stdout.trim() || null,
      commit: commit || null,
      commitShort: commitShort || null,
      commitMessage: commitMessage || null,
      commitDate: commitDate || null,
      remote: remote.code === 0 ? cleanRemote(remote.stdout) : null,
      dirtyFiles: status.stdout.split('\n').filter(Boolean).length
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function listBranches(path: string): Promise<string[]> {
  const result = await git(path, 'for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads')
  if (result.code !== 0) throw new UserError(`Could not list branches: ${result.stderr.trim()}`)
  return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
}

/** Switches to an existing local branch. Refuses when tracked files have changes; never forces or stashes. */
export async function switchBranch(path: string, branch: string): Promise<void> {
  if (!(await listBranches(path)).includes(branch)) throw new UserError(`Branch "${branch}" does not exist in this clone.`)
  const status = await git(path, 'status', '--porcelain', '--untracked-files=no')
  if (status.code !== 0 || status.stdout.trim()) {
    throw new UserError('This clone has uncommitted changes, so the branch was not switched.', 'Commit or stash them in IntelliJ first.')
  }
  const result = await capture('git', ['switch', '--no-guess', branch], { cwd: path, timeout: 120_000 })
  if (result.code !== 0) throw new UserError(`Git could not switch the branch: ${result.stderr.trim()}`)
}
