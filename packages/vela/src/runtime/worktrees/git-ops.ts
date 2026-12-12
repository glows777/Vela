import type { ExecutionEnv } from '../../shared/execution.ts'

export async function runGit(env: ExecutionEnv, cwd: string, args: string[]) {
  let stdout = ''
  let stderr = ''
  const result = await env.exec(
    ['git', '-c', 'core.hooksPath=/dev/null', ...args],
    {
      cwd,
      timeout: 60,
      env: { GIT_TERMINAL_PROMPT: '0' },
      onOutput(text, _signal, { stream }) {
        if (stream === 'stdout') stdout += text
        else stderr = (stderr + text).slice(-4096)
      },
    },
  )
  if (!result.ok) throw result.error
  return { code: result.value.exitCode, stdout, stderr }
}

export async function git(env: ExecutionEnv, cwd: string, ...args: string[]) {
  const result = await runGit(env, cwd, args)
  if (result.code !== 0)
    throw Error(
      `git ${args[0]} failed: ${result.stderr.trim() || `exit ${result.code}`}`,
    )
  return result.stdout.replace(/\r?\n$/, '')
}

export async function mainCheckout(env: ExecutionEnv) {
  const list = await git(env, env.cwd, 'worktree', 'list', '--porcelain', '-z')
  const [first, kind] = list.split('\0')
  if (!first?.startsWith('worktree ') || kind === 'bare')
    throw Error('A non-bare main Git checkout is required')
  const path = await env.canonicalPath(first.slice('worktree '.length))
  if (!path.ok) throw path.error
  return path.value
}

export async function localBranchExists(
  env: ExecutionEnv,
  root: string,
  branch: string,
) {
  if (
    branch.startsWith('-') ||
    (await git(env, root, 'check-ref-format', '--branch', branch)) !== branch
  )
    throw Error('Invalid Git branch name')
  const result = await runGit(env, root, [
    'show-ref',
    '--verify',
    '--quiet',
    `refs/heads/${branch}`,
  ])
  if (result.code === 1) return false
  if (result.code !== 0)
    throw Error(`Cannot inspect branch ${branch}: ${result.stderr.trim()}`)
  return true
}

export async function verifiedMergedTip(
  env: ExecutionEnv,
  repo: string,
  base: string,
  head: string,
) {
  const short = base.replace(/^refs\/remotes\//, '')
  const remote = (await git(env, repo, 'remote'))
    .split('\n')
    .filter((name) => name && short.startsWith(`${name}/`))
    .sort((a, b) => b.length - a.length)[0]
  if (!remote) return false
  // Fetch the particular branch. A stale tracking ref left behind by a deleted remote branch is insufficient.
  const source = `refs/heads/${short.slice(remote.length + 1)}`
  const target = `refs/remotes/${short}`
  const fetched = await runGit(env, repo, [
    'fetch',
    '--no-tags',
    '--',
    remote,
    `+${source}:${target}`,
  ])
  if (fetched.code !== 0) return false
  const tip = await git(
    env,
    repo,
    'rev-parse',
    '--verify',
    `${target}^{commit}`,
  )
  if (
    (await runGit(env, repo, ['merge-base', '--is-ancestor', head, tip]))
      .code === 0
  )
    return true
  const merged = await runGit(env, repo, [
    'merge-tree',
    '--write-tree',
    tip,
    head,
  ])
  return (
    merged.code === 0 &&
    merged.stdout.trim() ===
      (await git(env, repo, 'rev-parse', `${tip}^{tree}`))
  )
}

export const defaultBaseRef = 'origin/main'

async function resolveCommit(env: ExecutionEnv, root: string, ref: string) {
  const result = await runGit(env, root, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    `${ref}^{commit}`,
  ])
  if (result.code === 1) return undefined
  if (result.code !== 0)
    throw Error(
      `Could not verify Git ref "${ref}". Check the repository and try again.`,
      { cause: result.stderr.trim() },
    )
  return result.stdout.trim()
}

export class BaseResolver {
  private readonly fetches = new Map<string, Promise<boolean>>()

  async resolve(
    env: ExecutionEnv,
    environment: string,
    root: string,
    configuredBase?: string,
  ) {
    const base = configuredBase ?? defaultBaseRef
    const settingsHint =
      'Set baseRef to an existing branch in .vela/config.json in the folder shown in Project / Workspace Settings.'
    // Accept branch/ref names, never options or rev expressions from project configuration.
    if (
      base.startsWith('-') ||
      (await runGit(env, root, ['check-ref-format', `refs/heads/${base}`]))
        .code !== 0
    )
      throw Error(
        `Worktree base "${base}" is not a valid Git ref. ${settingsHint}`,
      )
    const remotes = (await git(env, root, 'remote')).split('\n').filter(Boolean)
    const short = base.replace(/^refs\/remotes\//, '')
    const remote = remotes
      .filter((name) => short.startsWith(`${name}/`))
      .sort((a, b) => b.length - a.length)[0]
    let fallback: string | undefined
    if (remote) {
      const key = JSON.stringify([environment, root, remote])
      let fetching = this.fetches.get(key)
      if (!fetching) {
        fetching = runGit(env, root, ['fetch', '--no-tags', '--', remote])
          .then((result) => result.code === 0)
          .finally(() => this.fetches.delete(key))
        this.fetches.set(key, fetching)
      }
      if (!(await fetching)) fallback = `Fetch of ${remote} failed.`
    } else if (
      base.startsWith('refs/remotes/') ||
      short.startsWith('origin/')
    ) {
      fallback = `No remote available for ${base}.`
    }

    const ref = remote ? `refs/remotes/${short}` : base
    const commit = fallback ? undefined : await resolveCommit(env, root, ref)
    if (commit) return { baseRef: base, commit, notice: undefined }

    const useDefault = configuredBase === undefined
    const reason = fallback ?? `Remote base ${base} is unavailable.`
    if (fallback || useDefault) {
      const main = await resolveCommit(env, root, 'refs/heads/main')
      if (main)
        return {
          baseRef: 'main',
          commit: main,
          notice: `${reason} Using local main.`,
        }
    }
    if (useDefault) {
      const symbolic = await runGit(env, root, [
        'symbolic-ref',
        '--quiet',
        'HEAD',
      ])
      if (symbolic.code !== 0 && symbolic.code !== 1)
        throw Error(
          'Could not read the current Git branch. Check the repository and try again.',
          { cause: symbolic.stderr.trim() },
        )
      const branch = symbolic.code === 0 ? symbolic.stdout.trim() : undefined
      const head = await resolveCommit(env, root, branch ?? 'HEAD')
      if (head) {
        const name = branch?.replace(/^refs\/heads\//, '') ?? 'detached HEAD'
        return {
          baseRef: branch ?? head,
          commit: head,
          notice: `${reason} Using ${name}.`,
        }
      }
    }
    throw Error(
      `Worktree base "${base}" could not be resolved to a commit. Create an initial commit if the repository is empty. ${settingsHint}`,
    )
  }
}
