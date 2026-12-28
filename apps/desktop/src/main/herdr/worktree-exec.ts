/**
 * Low-level local/remote command execution, strict input validation, Git porcelain
 * parsers, and `.vela/worktree-setup.sh` execution for `GitWorktreeService`.
 * Strictly Electron-free and shell-injection-free (argv arrays and POSIX positional params).
 */

import { execFile } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import type {
  HerdrWorktreeEntry,
  HerdrWorktreeInspection,
  HerdrWorktreeLandedState,
} from '../../shared/herdr-worktree.ts'
import {
  isValidGitRef,
  PROTOCOL_CONTROL_CHARS_RE,
} from '../../shared/protocol/common.ts'
import type {
  WorktreeCommandExec,
  WorktreeCommandExecResult,
} from './worktree-pr.ts'

export const DEFAULT_GIT_TIMEOUT_MS = 15_000
export const DEFAULT_SETUP_TIMEOUT_MS = 60_000
export const HEX_SHA_RE = /^[0-9a-f]{40,64}$/i
const CONTROL_CHARS_RE = PROTOCOL_CONTROL_CHARS_RE

const MAX_EXEC_BUFFER_BYTES = 4 * 1024 * 1024
const MAX_DIRTY_FILES_PREVIEW = 50
const MAX_SETUP_OUTPUT_CHARS = 4_000
const MACHINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const ZERO_SHA_RE = /^0+$/
const DEFAULT_BRANCH_CANDIDATES = [
  'main',
  'master',
  'trunk',
  'develop',
] as const

const REMOTE_WORKTREES_ROOT_SCRIPT = [
  'set -eu',
  'base="$HOME/.vela"',
  'root="$base/herdr-worktrees"',
  'mkdir -p "$root"',
  'cd "$root" && pwd -P',
].join('\n')

const REMOTE_EXPAND_TILDE_SCRIPT = [
  'set -eu',
  'raw="$1"',
  "prefix='~/'",
  'case "$raw" in',
  '  "~") printf "%s\\n" "$HOME" ;;',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
  '  "~/"*) printf "%s/%s\\n" "$HOME" "${raw#"$prefix"}" ;;',
  '  *) printf "%s\\n" "$raw" ;;',
  'esac',
].join('\n')

const REMOTE_SETUP_MISSING_SENTINEL = '__VELA_WORKTREE_SETUP_MISSING_96__'
const REMOTE_SETUP_SYMLINK_SENTINEL = '__VELA_WORKTREE_SETUP_SYMLINK_97__'

const REMOTE_SETUP_SCRIPT = [
  'set -eu',
  'wt="$1"; repo="$2"; repo_only="$3"',
  'pick_script() {',
  '  dir="$1"',
  '  if [ -L "$dir/.vela" ] || [ -L "$dir/.vela/worktree-setup.sh" ]; then',
  `    printf "${REMOTE_SETUP_SYMLINK_SENTINEL}:%s/.vela/worktree-setup.sh\\n" "$dir" >&2`,
  '    return 97',
  '  fi',
  '  if [ -e "$dir/.vela/worktree-setup.sh" ] && [ ! -f "$dir/.vela/worktree-setup.sh" ]; then',
  `    printf "${REMOTE_SETUP_SYMLINK_SENTINEL}:%s/.vela/worktree-setup.sh\\n" "$dir" >&2`,
  '    return 97',
  '  fi',
  '  if [ -f "$dir/.vela/worktree-setup.sh" ]; then',
  '    printf "%s\\n" "$dir/.vela/worktree-setup.sh"',
  '    return 0',
  '  fi',
  '  return 1',
  '}',
  'script=""; rc=1',
  'if [ "$repo_only" != "1" ]; then',
  '  rc=0; script="$(pick_script "$wt")" || rc=$?',
  '  if [ "$rc" -eq 97 ]; then exit 97; fi',
  'fi',
  'if [ "$rc" -ne 0 ]; then',
  '  rc=0; script="$(pick_script "$repo")" || rc=$?',
  '  if [ "$rc" -eq 97 ]; then exit 97; fi',
  `  if [ "$rc" -ne 0 ]; then printf "${REMOTE_SETUP_MISSING_SENTINEL}\\n"; exit 96; fi`,
  'fi',
  'cd "$wt"',
  'if [ -x "$script" ]; then',
  '  exec "$script"',
  'else',
  '  exec /bin/sh "$script"',
  'fi',
].join('\n')

export type LocalGitCommandRunner = (
  args: readonly string[],
  cwd: string,
) => Promise<{ stdout: string; stderr: string }>

export type WorktreeSetupResult = {
  ran: boolean
  scriptPath?: string
  exitCode?: number | null
  stdout?: string
  stderr?: string
}

export type WorktreeExecContext = {
  machineExec?: (opts: HerdrExecOptions) => Promise<HerdrExecResult>
  home?: string
  env?: Record<string, string | undefined>
  gitTimeoutMs: number
  setupTimeoutMs: number
  localGitOverride?: LocalGitCommandRunner
  execOverride?: WorktreeCommandExec
  allowHcCliFallback: boolean
}

export function assertValidMachineName(
  machine: string | null | undefined,
): string | null {
  if (machine === null || machine === undefined) return null
  const trimmed = machine.trim()
  if (!trimmed) return null
  if (CONTROL_CHARS_RE.test(trimmed) || !MACHINE_NAME_RE.test(trimmed)) {
    throw new TypeError(`Invalid remote machine name: ${machine}`)
  }
  return trimmed
}

export function assertValidGitRef(rawRef: string, field = 'ref'): string {
  const trimmed = rawRef.trim()
  if (!isValidGitRef(trimmed)) {
    throw new TypeError(`${field} is not a valid Git ref: ${rawRef}`)
  }
  return trimmed
}

export function assertValidWorktreePath(
  rawPath: string,
  field: string,
  machine: string | null,
): string {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    throw new TypeError(`${field} must not be empty`)
  }
  if (trimmed.length > 4096 || CONTROL_CHARS_RE.test(trimmed)) {
    throw new TypeError(`${field} contains invalid control characters`)
  }
  if (trimmed.startsWith('-')) {
    throw new TypeError(`${field} must not start with "-"`)
  }
  if (
    machine !== null &&
    !trimmed.startsWith('/') &&
    trimmed !== '~' &&
    !trimmed.startsWith('~/')
  ) {
    throw new TypeError(
      `Remote ${field} must be an absolute path or start with "~/": ${rawPath}`,
    )
  }
  return trimmed
}

export function sanitizeWorktreeSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return cleaned || fallback
}

function clampOutput(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length <= MAX_SETUP_OUTPUT_CHARS) return trimmed
  return `${trimmed.slice(0, MAX_SETUP_OUTPUT_CHARS)}\n...(truncated)`
}

function execFileRaw(
  file: string,
  args: readonly string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeoutMs: number
  },
): Promise<WorktreeCommandExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env: options.env,
        timeout: options.timeoutMs,
        encoding: 'utf8',
        maxBuffer: MAX_EXEC_BUFFER_BYTES,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr, code: 0, timedOut: false })
          return
        }
        const err = error as NodeJS.ErrnoException & {
          killed?: boolean
          signal?: string | null
          code?: string | number | null
        }
        const timedOut =
          err.code === 'ETIMEDOUT' ||
          (err.killed === true && typeof err.signal === 'string')
        const spawnErrorCode =
          typeof err.code === 'string' && err.code !== 'ETIMEDOUT'
            ? err.code
            : undefined
        const numericCode =
          typeof err.code === 'number' ? err.code : spawnErrorCode ? null : 1
        resolve({
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr:
            typeof stderr === 'string' && stderr.length > 0
              ? stderr
              : err.message,
          code: numericCode,
          timedOut,
          ...(spawnErrorCode ? { spawnErrorCode } : {}),
        })
      },
    )
  })
}

export async function execWorktreeCommand(
  ctx: WorktreeExecContext,
  input: {
    machine: string | null
    cwd: string
    argv: readonly string[]
    env?: Record<string, string>
    timeoutMs?: number
  },
): Promise<WorktreeCommandExecResult> {
  const machine = assertValidMachineName(input.machine)
  const timeoutMs = input.timeoutMs ?? ctx.gitTimeoutMs
  if (ctx.execOverride) {
    return ctx.execOverride({ ...input, machine, timeoutMs })
  }
  if (machine === null) {
    const bin = input.argv[0]
    if (!bin) throw new TypeError('Command argv must not be empty')
    if (ctx.localGitOverride && bin === 'git') {
      try {
        const out = await ctx.localGitOverride(input.argv.slice(1), input.cwd)
        return {
          stdout: out.stdout,
          stderr: out.stderr,
          code: 0,
          timedOut: false,
        }
      } catch (error) {
        const err = error as { stdout?: string; stderr?: string; code?: number }
        return {
          stdout: typeof err.stdout === 'string' ? err.stdout : '',
          stderr:
            typeof err.stderr === 'string' && err.stderr
              ? err.stderr
              : error instanceof Error
                ? error.message
                : String(error),
          code: typeof err.code === 'number' ? err.code : 1,
          timedOut: false,
        }
      }
    }
    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(ctx.env ?? {}),
      ...(input.env ?? {}),
    }
    return execFileRaw(bin, input.argv.slice(1), {
      cwd: input.cwd || undefined,
      env: mergedEnv,
      timeoutMs,
    })
  }

  const timeoutSec = Math.max(1, Math.min(600, Math.ceil(timeoutMs / 1000)))
  if (ctx.machineExec) {
    try {
      const res = await ctx.machineExec({
        on: machine,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        argv: [...input.argv],
        ...(input.env ? { env: input.env } : {}),
        timeout: timeoutSec,
      })
      return {
        stdout: res.stdout,
        stderr: res.stderr,
        code: res.code,
        timedOut: res.timed_out,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const lower = message.toLowerCase()
      const isMissingCwd =
        Boolean(input.cwd) &&
        (lower.includes('cannot start folder') || lower.includes('chdir')) &&
        (lower.includes('no such file or directory') ||
          lower.includes('not a directory') ||
          lower.includes('os error 2') ||
          lower.includes('os error 20'))
      if (isMissingCwd) {
        return {
          stdout: '',
          stderr: message,
          code: null,
          timedOut: false,
          spawnErrorCode: 'ENOENT',
        }
      }
      throw error
    }
  }

  if (!ctx.allowHcCliFallback) {
    throw new Error(
      `Remote Git operation on "${machine}" requires herdr-core machine.exec support`,
    )
  }
  const hcArgs: string[] = [
    'exec',
    '--on',
    machine,
    '--timeout',
    String(timeoutSec),
  ]
  if (input.cwd) hcArgs.push('--cwd', input.cwd)
  for (const [k, v] of Object.entries(input.env ?? {})) {
    hcArgs.push('--env', `${k}=${v}`)
  }
  hcArgs.push('--', ...input.argv)
  return execFileRaw('hc', hcArgs, {
    env: { ...process.env, ...(ctx.env ?? {}) },
    timeoutMs: timeoutMs + 5_000,
  })
}

export async function resolveEffectiveWorktreePath(
  ctx: WorktreeExecContext,
  machine: string | null,
  rawPath: string,
  field: string,
): Promise<string> {
  const valid = assertValidWorktreePath(rawPath, field, machine)
  if (machine === null) return path.resolve(valid)
  if (valid !== '~' && !valid.startsWith('~/')) return valid
  const res = await execWorktreeCommand(ctx, {
    machine,
    cwd: '',
    argv: ['/bin/sh', '-c', REMOTE_EXPAND_TILDE_SCRIPT, '_', valid],
    timeoutMs: ctx.gitTimeoutMs,
  })
  if (res.timedOut || res.code !== 0) {
    throw new Error(
      `Failed to resolve remote path "${valid}" on ${machine}: ${res.stderr.trim() || 'command failed'}`,
    )
  }
  const expanded = res.stdout.trim()
  if (!expanded.startsWith('/') || CONTROL_CHARS_RE.test(expanded)) {
    throw new Error(
      `Remote host "${machine}" returned invalid path: ${expanded}`,
    )
  }
  return expanded
}

export async function resolveWorktreesRootDir(
  ctx: WorktreeExecContext,
  machine: string | null,
): Promise<string> {
  if (machine === null) {
    const root = path.join(ctx.home ?? homedir(), '.vela', 'herdr-worktrees')
    await mkdir(root, { recursive: true })
    return root
  }
  const res = await execWorktreeCommand(ctx, {
    machine,
    cwd: '',
    argv: ['/bin/sh', '-c', REMOTE_WORKTREES_ROOT_SCRIPT],
    timeoutMs: ctx.gitTimeoutMs,
  })
  if (res.timedOut || res.code !== 0) {
    throw new Error(
      `Failed to prepare remote worktrees directory on "${machine}": ${res.stderr.trim() || `exit ${res.code ?? 1}`}`,
    )
  }
  const remoteRoot = res.stdout.trim()
  if (
    !remoteRoot.startsWith('/') ||
    CONTROL_CHARS_RE.test(remoteRoot) ||
    remoteRoot.split('/').some((seg) => seg === '..')
  ) {
    throw new Error(
      `Remote host "${machine}" returned unsafe worktrees root: ${remoteRoot}`,
    )
  }
  return remoteRoot
}

export async function runWorktreeSetupScript(
  ctx: WorktreeExecContext,
  input: {
    machine: string | null
    repoRoot: string
    worktreePath: string
    branchName: string
    baseRef: string
    /** When true, only run `.vela/worktree-setup.sh` from trusted `repoRoot` (never untrusted PR worktree). */
    trustedRepoRootOnly?: boolean
  },
): Promise<WorktreeSetupResult> {
  const setupEnv: Record<string, string> = {
    VELA_WORKTREE_PATH: input.worktreePath,
    VELA_REPO_ROOT: input.repoRoot,
    VELA_WORKTREE_BRANCH: input.branchName,
    VELA_WORKTREE_BASE_REF: input.baseRef,
  }

  if (input.machine === null) {
    let scriptPath: string | null = null
    let isExecutable = false
    const searchRoots = input.trustedRepoRootOnly
      ? [input.repoRoot]
      : [input.worktreePath, input.repoRoot]
    for (const base of searchRoots) {
      const velaDir = path.join(base, '.vela')
      const candidate = path.join(velaDir, 'worktree-setup.sh')
      const dirStat = lstatSync(velaDir, { throwIfNoEntry: false })
      if (dirStat?.isSymbolicLink()) {
        throw new Error(
          `Refusing to execute worktree setup script inside symlinked .vela directory: ${velaDir}`,
        )
      }
      const fileStat = lstatSync(candidate, { throwIfNoEntry: false })
      if (!fileStat) continue
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw new Error(
          `Refusing to execute symlinked or non-regular worktree setup script: ${candidate}`,
        )
      }
      scriptPath = candidate
      isExecutable = (fileStat.mode & 0o111) !== 0
      break
    }
    if (!scriptPath) return { ran: false }

    const argv = isExecutable ? [scriptPath] : ['/bin/sh', scriptPath]
    const res = await execWorktreeCommand(ctx, {
      machine: null,
      cwd: input.worktreePath,
      argv,
      env: setupEnv,
      timeoutMs: ctx.setupTimeoutMs,
    })
    if (res.timedOut) {
      throw new Error(
        `Worktree setup script "${scriptPath}" timed out after ${ctx.setupTimeoutMs}ms`,
      )
    }
    if (res.code !== 0) {
      const detail = clampOutput(res.stderr || res.stdout)
      throw new Error(
        `Worktree setup script "${scriptPath}" failed with exit code ${res.code ?? 1}${detail ? `: ${detail}` : ''}`,
      )
    }
    return {
      ran: true,
      scriptPath,
      exitCode: 0,
      ...(res.stdout.trim() ? { stdout: clampOutput(res.stdout) } : {}),
      ...(res.stderr.trim() ? { stderr: clampOutput(res.stderr) } : {}),
    }
  }

  const res = await execWorktreeCommand(ctx, {
    machine: input.machine,
    cwd: input.worktreePath,
    argv: [
      '/bin/sh',
      '-c',
      REMOTE_SETUP_SCRIPT,
      '_',
      input.worktreePath,
      input.repoRoot,
      input.trustedRepoRootOnly ? '1' : '0',
    ],
    env: setupEnv,
    timeoutMs: ctx.setupTimeoutMs,
  })
  if (
    res.code === 96 &&
    res.stdout.trim() === REMOTE_SETUP_MISSING_SENTINEL &&
    res.stderr.trim() === ''
  ) {
    return { ran: false }
  }
  if (res.code === 97 && res.stderr.includes(REMOTE_SETUP_SYMLINK_SENTINEL)) {
    throw new Error(
      `Refusing to execute symlinked or non-regular remote worktree setup script on "${input.machine}": ${res.stderr.trim()}`,
    )
  }
  if (res.timedOut) {
    throw new Error(
      `Remote worktree setup script (.vela/worktree-setup.sh) on "${input.machine}" timed out after ${ctx.setupTimeoutMs}ms`,
    )
  }
  if (res.code !== 0) {
    const detail = clampOutput(res.stderr || res.stdout)
    throw new Error(
      `Remote worktree setup script (.vela/worktree-setup.sh) on "${input.machine}" failed with exit code ${res.code ?? 1}${detail ? `: ${detail}` : ''}`,
    )
  }
  return {
    ran: true,
    scriptPath: path.posix.join(
      input.trustedRepoRootOnly ? input.repoRoot : input.worktreePath,
      '.vela',
      'worktree-setup.sh',
    ),
    exitCode: 0,
    ...(res.stdout.trim() ? { stdout: clampOutput(res.stdout) } : {}),
    ...(res.stderr.trim() ? { stderr: clampOutput(res.stderr) } : {}),
  }
}

/** Parses `git worktree list --porcelain` output into typed worktree entries. */
export function parseWorktreeListPorcelain(
  stdout: string,
): HerdrWorktreeEntry[] {
  const entries: HerdrWorktreeEntry[] = []
  let current: HerdrWorktreeEntry | null = null

  const flush = () => {
    if (!current) return
    entries.push(current)
    current = null
  }

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) {
      flush()
      continue
    }
    if (rawLine.startsWith('worktree ')) {
      flush()
      current = {
        path: rawLine.slice('worktree '.length),
        head: null,
        branch: null,
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
        isMain: entries.length === 0,
      }
      continue
    }
    if (!current) continue
    if (rawLine.startsWith('HEAD ')) {
      const sha = rawLine.slice('HEAD '.length).trim()
      current.head = HEX_SHA_RE.test(sha) && !ZERO_SHA_RE.test(sha) ? sha : null
    } else if (rawLine.startsWith('branch ')) {
      const ref = rawLine.slice('branch '.length).trim()
      current.branch = ref.startsWith('refs/heads/')
        ? ref.slice('refs/heads/'.length)
        : ref
    } else if (rawLine === 'bare') {
      current.bare = true
    } else if (rawLine === 'detached') {
      current.detached = true
    } else if (rawLine === 'locked' || rawLine.startsWith('locked ')) {
      current.locked = true
      const reason = rawLine.slice('locked'.length).trim()
      if (reason) current.lockReason = reason
    } else if (rawLine === 'prunable' || rawLine.startsWith('prunable ')) {
      current.prunable = true
      const reason = rawLine.slice('prunable'.length).trim()
      if (reason) current.pruneReason = reason
    }
  }
  flush()
  return entries
}

/** Parses `git status --porcelain=v1` output into dirty counts and a bounded file preview. */
export function parseGitStatusPorcelain(stdout: string): {
  dirty: boolean
  dirtyCount: number
  stagedCount: number
  unstagedCount: number
  untrackedCount: number
  dirtyFiles: string[]
} {
  let dirtyCount = 0
  let stagedCount = 0
  let unstagedCount = 0
  let untrackedCount = 0
  const dirtyFiles: string[] = []

  for (const line of stdout.split(/\r?\n/)) {
    if (line.length < 3) continue
    const x = line[0]!
    const y = line[1]!
    const file = line.slice(3).trim()
    if (!file) continue
    dirtyCount++
    if (x === '?' && y === '?') {
      untrackedCount++
    } else {
      if (x !== ' ' && x !== '?') stagedCount++
      if (y !== ' ' && y !== '?') unstagedCount++
    }
    if (dirtyFiles.length < MAX_DIRTY_FILES_PREVIEW) {
      dirtyFiles.push(file)
    }
  }

  return {
    dirty: dirtyCount > 0,
    dirtyCount,
    stagedCount,
    unstagedCount,
    untrackedCount,
    dirtyFiles,
  }
}

export function normalizeResolvedPath(
  base: string,
  candidate: string,
  machine: string | null,
): string {
  const pathImpl = machine === null ? path : path.posix
  return pathImpl.resolve(base, candidate).replace(/\/+$/, '') || '/'
}

export function resolveDefaultBranchFromRefs(
  originHeadShort: string | null,
  refs: ReadonlySet<string>,
  currentBranch: string | null,
): { defaultBranch: string | null; baseRef: string | null } {
  if (originHeadShort) {
    const shortName = originHeadShort.startsWith('origin/')
      ? originHeadShort.slice('origin/'.length)
      : originHeadShort
    if (shortName && refs.has(`refs/remotes/origin/${shortName}`)) {
      return { defaultBranch: shortName, baseRef: `origin/${shortName}` }
    }
  }
  for (const candidate of DEFAULT_BRANCH_CANDIDATES) {
    if (refs.has(`refs/remotes/origin/${candidate}`)) {
      return { defaultBranch: candidate, baseRef: `origin/${candidate}` }
    }
  }
  for (const candidate of DEFAULT_BRANCH_CANDIDATES) {
    if (refs.has(`refs/heads/${candidate}`)) {
      return { defaultBranch: candidate, baseRef: candidate }
    }
  }
  if (currentBranch) {
    if (refs.has(`refs/remotes/origin/${currentBranch}`)) {
      return {
        defaultBranch: currentBranch,
        baseRef: `origin/${currentBranch}`,
      }
    }
    if (refs.has(`refs/heads/${currentBranch}`)) {
      return { defaultBranch: currentBranch, baseRef: currentBranch }
    }
  }
  return { defaultBranch: null, baseRef: null }
}

export function isNotGitRepoStderr(stderr: string): boolean {
  const lower = stderr.toLowerCase()
  return (
    lower.includes('not a git repository') ||
    lower.includes('must be run in a work tree')
  )
}

export function isMissingPathError(res: WorktreeCommandExecResult): boolean {
  const lower = res.stderr.toLowerCase()
  return (
    res.spawnErrorCode === 'ENOENT' ||
    lower.includes('no such file or directory') ||
    lower.includes('cannot change to') ||
    lower.includes('chdir')
  )
}

export function buildNonGitWorktreeInspection(
  machine: string | null,
  worktreePath: string,
): HerdrWorktreeInspection {
  return {
    machine,
    isGitRepo: false,
    isWorktree: false,
    repoRoot: null,
    worktreePath,
    branchName: null,
    detached: false,
    defaultBranch: null,
    headSha: null,
    dirty: false,
    dirtyCount: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    dirtyFiles: [],
    unpushedCount: 0,
    aheadOfDefaultCount: 0,
    landed: false,
    landedState: {
      landed: false,
      reason: 'unknown',
      headSha: null,
      baseRef: null,
      baseSha: null,
      cached: false,
    },
    safeToRemove: false,
    warnings: ['Path is not a Git repository.'],
  }
}

export function buildWorktreeInspectionWarnings(input: {
  isWorktree: boolean
  dirty: boolean
  dirtyCount: number
  stagedCount: number
  unstagedCount: number
  untrackedCount: number
  branchName: string | null
  baseRef: string | null
  unpushedCount: number
  landedState: HerdrWorktreeLandedState
}): string[] {
  const warnings: string[] = []
  if (!input.isWorktree) {
    warnings.push(
      'Path is the main repository checkout, not a linked Git worktree.',
    )
  }
  if (input.dirty) {
    warnings.push(
      `Worktree has ${input.dirtyCount} uncommitted change(s) (${input.stagedCount} staged, ${input.unstagedCount} unstaged, ${input.untrackedCount} untracked).`,
    )
  }
  if (!input.landedState.landed) {
    if (input.landedState.reason === 'unmerged') {
      const label = input.branchName
        ? `Branch "${input.branchName}"`
        : 'Detached HEAD'
      warnings.push(
        `${label} has unmerged commit(s) not landed on ${input.baseRef ?? 'the default branch'}.`,
      )
    } else if (input.landedState.reason === 'no_base') {
      warnings.push(
        'Could not determine a default base branch to verify whether commits are landed.',
      )
    } else if (input.landedState.reason !== 'dirty') {
      warnings.push(
        'Could not verify that worktree commits are landed on the default branch.',
      )
    }
  }
  if (input.unpushedCount > 0 && !input.landedState.landed) {
    warnings.push(`Worktree has ${input.unpushedCount} unpushed commit(s).`)
  }
  return warnings
}
