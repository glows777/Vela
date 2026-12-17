/**
 * Strict PID -> open file descriptor session discovery for `codex --no-daemon`.
 * Never guesses by `cwd + mtime`; only returns a binding when a process (or its
 * direct child under a wrapper) holds exactly one allowlisted rollout JSONL or
 * `thread-writer-locks/<uuid>.lock` file.
 */

import { execFile } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { readdir, readFile, readlink } from 'node:fs/promises'
import { basename, dirname, posix, resolve } from 'node:path'
import { promisify } from 'node:util'
import { assertUnderAllowedRoot, isValidPid } from './parsers/normalize.ts'
import type { TranscriptIO } from './parsers/types.ts'

const execFileAsync = promisify(execFile)

const PROBE_TIMEOUT_MS = 3_000
const PROBE_TIMEOUT_SEC = 3
const MAX_LSOF_BYTES = 1024 * 1024
const MAX_FD_ENTRIES = 4_096
const MAX_CHILD_PIDS = 16

const CODEX_ROLLOUT_RE =
  /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
const CODEX_LOCK_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i
const REMOTE_ROLLOUT_RE = /(?:^|\/)(\.codex\/sessions\/.+)$/
const REMOTE_LOCK_RE =
  /(?:^|\/)\.codex\/thread-writer-locks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i

export type CodexOpenSession =
  | { kind: 'rollout'; path: string; sessionId: string }
  | { kind: 'lock'; sessionId: string }

/** Parse `lsof -nPbw -a -p <pids> -Ffn` output for numeric file descriptors of `expectedPids`. */
export function parseCodexLsofPaths(
  stdout: string,
  expectedPids: ReadonlySet<number>,
): string[] | null {
  if (!stdout) return []
  if (stdout.length > MAX_LSOF_BYTES || !stdout.endsWith('\n')) return null
  const paths: string[] = []
  let currentPid: number | null = null
  let currentFd: string | null = null

  for (const line of stdout.slice(0, -1).split('\n')) {
    if (!line) continue
    const tag = line[0]
    const value = line.slice(1)
    if (tag === 'p') {
      if (!/^\d+$/.test(value)) return null
      const pid = Number(value)
      if (!isValidPid(pid) || !expectedPids.has(pid)) return null
      currentPid = pid
      currentFd = null
    } else if (tag === 'f') {
      if (currentPid === null) return null
      currentFd = value
    } else if (tag === 'n') {
      if (currentFd !== null && /^\d+$/.test(currentFd)) {
        if (paths.length >= MAX_FD_ENTRIES) return null
        if (!value.endsWith(' (deleted)')) paths.push(value)
      }
    }
  }
  return paths
}

function hasUnsafePathChars(filePath: string): boolean {
  return (
    !filePath ||
    filePath.includes('\0') ||
    filePath.includes('\\') ||
    filePath.endsWith(' (deleted)') ||
    filePath.split('/').some((segment) => segment === '..')
  )
}

function matchRolloutPath(
  filePath: string,
  local: boolean,
  homeDir: string,
): { path: string; sessionId: string } | null {
  if (hasUnsafePathChars(filePath)) return null
  const name = local ? basename(filePath) : posix.basename(filePath)
  const idMatch = CODEX_ROLLOUT_RE.exec(name)
  if (!idMatch?.[1]) return null

  if (local) {
    try {
      const validated = assertUnderAllowedRoot('codex', filePath, homeDir, {
        verifyLocal: true,
      })
      return { path: validated, sessionId: idMatch[1] }
    } catch {
      return null
    }
  }

  const relMatch = REMOTE_ROLLOUT_RE.exec(filePath)
  if (!relMatch?.[1]) return null
  try {
    assertUnderAllowedRoot('codex', relMatch[1], homeDir, {
      verifyLocal: false,
    })
    return { path: relMatch[1], sessionId: idMatch[1] }
  } catch {
    return null
  }
}

function matchLockUuid(
  filePath: string,
  local: boolean,
  homeDir: string,
): string | null {
  if (hasUnsafePathChars(filePath)) return null
  if (!local) {
    return REMOTE_LOCK_RE.exec(filePath)?.[1] ?? null
  }
  const name = basename(filePath)
  const match = CODEX_LOCK_RE.exec(name)
  if (!match?.[1]) return null
  const lockDir = resolve(homeDir, '.codex', 'thread-writer-locks')
  if (dirname(resolve(filePath)) !== lockDir) return null
  const stat = lstatSync(filePath, { throwIfNoEntry: false })
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) return null
  return match[1]
}

/**
 * Select a unique Codex rollout JSONL (preferred) or thread-writer lock UUID
 * from open descriptor paths. Returns `null` on 0 or >1 unique matches.
 */
export function selectUniqueCodexSession(
  paths: readonly string[],
  options: { local: boolean; homeDir: string },
): CodexOpenSession | null {
  const rollouts = new Map<string, string>()
  const locks = new Set<string>()
  for (const filePath of paths) {
    const rollout = matchRolloutPath(filePath, options.local, options.homeDir)
    if (rollout) {
      rollouts.set(rollout.path, rollout.sessionId)
      continue
    }
    const lockId = matchLockUuid(filePath, options.local, options.homeDir)
    if (lockId) locks.add(lockId)
  }
  if (rollouts.size > 1) return null
  if (rollouts.size === 1) {
    const [path, sessionId] = rollouts.entries().next().value!
    return { kind: 'rollout', path, sessionId }
  }
  if (locks.size === 1) {
    return { kind: 'lock', sessionId: locks.values().next().value! }
  }
  return null
}

function hasAnyCodexCandidate(
  paths: readonly string[],
  options: { local: boolean; homeDir: string },
): boolean {
  return paths.some(
    (filePath) =>
      matchRolloutPath(filePath, options.local, options.homeDir) !== null ||
      matchLockUuid(filePath, options.local, options.homeDir) !== null,
  )
}

async function defaultLocalExec(
  file: string,
  args: string[],
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(file, args, {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: MAX_LSOF_BYTES,
      encoding: 'utf8',
    })
    return stdout
  } catch {
    return null
  }
}

async function defaultReadProcFds(pid: number): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(`/proc/${pid}/fd`)
  } catch {
    return []
  }
  if (names.length > MAX_FD_ENTRIES) return []
  const targets: string[] = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const target = await readlink(`/proc/${pid}/fd/${name}`)
      if (!target.endsWith(' (deleted)')) targets.push(target)
    } catch {
      // Descriptor closed between readdir and readlink.
    }
  }
  return targets
}

async function readLinuxDirectChildren(pid: number): Promise<number[]> {
  try {
    const raw = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8')
    return raw
      .trim()
      .split(/\s+/)
      .map(Number)
      .filter((child) => isValidPid(child) && child !== pid)
      .slice(0, MAX_CHILD_PIDS)
  } catch {
    return []
  }
}

async function findLocalDarwinSession(
  pid: number,
  homeDir: string,
  runExec: (file: string, args: string[]) => Promise<string | null>,
): Promise<CodexOpenSession | null> {
  const opts = { local: true, homeDir }
  const stdout = await runExec('/usr/sbin/lsof', [
    '-nPbw',
    '-a',
    '-p',
    String(pid),
    '-Ffn',
  ])
  if (stdout !== null) {
    const paths = parseCodexLsofPaths(stdout, new Set([pid]))
    if (paths === null) return null
    if (hasAnyCodexCandidate(paths, opts)) {
      return selectUniqueCodexSession(paths, opts)
    }
  }

  // Wrapper binaries (e.g. Node/npm shim) spawn the native Codex binary as a direct child.
  const childStdout = await runExec('/usr/bin/pgrep', ['-P', String(pid)])
  if (!childStdout) return null
  const children = [
    ...new Set(
      childStdout
        .split('\n')
        .map((line) => Number(line.trim()))
        .filter((child) => isValidPid(child) && child !== pid),
    ),
  ].slice(0, MAX_CHILD_PIDS)
  if (children.length === 0) return null

  const childLsof = await runExec('/usr/sbin/lsof', [
    '-nPbw',
    '-a',
    '-p',
    children.join(','),
    '-Ffn',
  ])
  if (!childLsof) return null
  const childPaths = parseCodexLsofPaths(childLsof, new Set(children))
  return childPaths ? selectUniqueCodexSession(childPaths, opts) : null
}

async function findLocalLinuxSession(
  pid: number,
  homeDir: string,
  readProcFds: (targetPid: number) => Promise<string[]>,
): Promise<CodexOpenSession | null> {
  const opts = { local: true, homeDir }
  const ownPaths = await readProcFds(pid)
  if (hasAnyCodexCandidate(ownPaths, opts)) {
    return selectUniqueCodexSession(ownPaths, opts)
  }
  const children = await readLinuxDirectChildren(pid)
  if (children.length === 0) return null
  const childPaths = (
    await Promise.all(children.map((child) => readProcFds(child)))
  ).flat()
  return selectUniqueCodexSession(childPaths, opts)
}

async function findRemoteSession(
  pid: number,
  on: string,
  io: Pick<TranscriptIO, 'exec' | 'homeDir'>,
): Promise<CodexOpenSession | null> {
  const opts = { local: false, homeDir: io.homeDir }
  const procRes = await io
    .exec({
      on,
      argv: [
        'find',
        `/proc/${pid}/fd`,
        '-maxdepth',
        '1',
        '-type',
        'l',
        '-exec',
        'readlink',
        '{}',
        '+',
      ],
      timeout: PROBE_TIMEOUT_SEC,
    })
    .catch(() => null)
  if (
    procRes &&
    !procRes.timedOut &&
    !procRes.truncated &&
    (procRes.code === 0 || procRes.stdout.trim().length > 0)
  ) {
    const lines = procRes.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => Boolean(line) && !line.endsWith(' (deleted)'))
    return selectUniqueCodexSession(lines, opts)
  }

  const lsofRes = await io
    .exec({
      on,
      argv: ['lsof', '-nPbw', '-a', '-p', String(pid), '-Ffn'],
      timeout: PROBE_TIMEOUT_SEC,
    })
    .catch(() => null)
  if (lsofRes?.code !== 0 || lsofRes.timedOut || lsofRes.truncated) return null
  const paths = parseCodexLsofPaths(lsofRes.stdout, new Set([pid]))
  return paths ? selectUniqueCodexSession(paths, opts) : null
}

/**
 * Inspect open file descriptors of `pid` (local or remote) to strictly bind a
 * `codex --no-daemon` process to its active rollout file or lock UUID.
 */
export async function findCodexOpenSession(input: {
  pid: number
  on: string | null
  io: Pick<TranscriptIO, 'exec' | 'isLocal' | 'homeDir'>
  platform?: NodeJS.Platform
  runLocalExec?: (file: string, args: string[]) => Promise<string | null>
  readLocalProcFds?: (pid: number) => Promise<string[]>
}): Promise<CodexOpenSession | null> {
  if (!isValidPid(input.pid)) return null
  try {
    if (!input.io.isLocal(input.on) && input.on !== null) {
      return await findRemoteSession(input.pid, input.on, input.io)
    }
    const platform = input.platform ?? process.platform
    if (platform === 'darwin') {
      return await findLocalDarwinSession(
        input.pid,
        input.io.homeDir,
        input.runLocalExec ?? defaultLocalExec,
      )
    }
    if (platform === 'linux') {
      return await findLocalLinuxSession(
        input.pid,
        input.io.homeDir,
        input.readLocalProcFds ?? defaultReadProcFds,
      )
    }
    return null
  } catch {
    return null
  }
}
