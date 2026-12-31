/**
 * Shadow-git worktree checkpoints and strict workspace path-containment guards
 * for Herdr Rewind (`main/herdr/checkpoints.ts`).
 *
 * Each git worktree gets an isolated bare shadow repository under `<baseDir>`
 * sharing objects via `alternates` so the user's own index, refs, HEAD, and
 * stash are never touched. Restores always snapshot current disk state first
 * and reject any path traversal or symlink escaping the workspace root.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type {
  HerdrRewindFilePreview,
  HerdrRewindFileStatus,
  HerdrRewindPreview,
} from '../../shared/herdr-rewind.ts'
import { computeLineDiff } from '../../shared/line-diff.ts'
import {
  enqueueByKey,
  type RemoteCheckpointExecFn,
  RemoteHerdrCheckpointBackend,
  TREE_HASH_RE,
  unavailableRewindPreview,
} from './checkpoints-remote.ts'
import {
  isBinaryBuffer,
  MAX_DIFF_ROWS_PER_FILE,
  MAX_PREVIEW_FILE_BYTES,
  MAX_PREVIEW_FILES,
  resolveSafeWorkspacePath,
  WorkspaceContainmentError,
} from './workspace-path-guard.ts'

const CHECKPOINT_BIG_FILE_BYTES = 8 * 1024 * 1024
const CHECKPOINT_MAX_UNTRACKED = 20_000
const CHECKPOINT_KEEP_COUNT = 400
const CHECKPOINT_KEEP_MS = 30 * 24 * 3_600_000
const CHECKPOINT_COALESCE_MS = 1_500
const CHECKPOINT_GIT_TIMEOUT_MS = 30_000
const CHECKPOINT_STALE_LOCK_MS = 60_000
const CHECKPOINT_RETRY_REPO_MS = 60_000
const MAX_CACHED_REPOS = 256
const MAX_CACHED_LAST = 64

const EXCLUDE_SPECIAL_RE = /([*?[\]\\!#])/g
const ADD_VANISHED_RE = /unable to (?:stat|index)|No such file/i

export type WorktreeCheckpoint = {
  at: number
  tree: string
}

type ShadowRepo = {
  root: string
  gitDir: string
  commonDir: string
  shadow: string
}

export type CheckpointGitRunner = (
  args: readonly string[],
  cwd: string,
  env?: Record<string, string>,
) => Promise<Buffer>

const runCheckpointGitBuffer: CheckpointGitRunner = (args, cwd, env) =>
  new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        env: {
          ...process.env,
          ...(env ?? {}),
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
        },
        timeout: CHECKPOINT_GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'buffer',
      },
      (error, stdout, stderr) => {
        if (error) {
          const errText = Buffer.isBuffer(stderr)
            ? stderr.toString('utf8').trim()
            : String(stderr ?? '').trim()
          reject(
            new Error(
              `git ${args[0] ?? ''}: ${errText || error.message}`.trim(),
            ),
          )
          return
        }
        resolvePromise(
          Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout)),
        )
      },
    )
  })

/** True when a local agent transitions into or out of an active turn. */
export function isCheckpointTurnEdge(
  fromStatus: string | null | undefined,
  toStatus: string | null | undefined,
): boolean {
  const from = fromStatus ?? ''
  const to = toStatus ?? ''
  const started = to === 'working' && from !== 'working' && from !== 'blocked'
  const ended =
    (to === 'idle' || to === 'done') &&
    (from === 'working' || from === 'blocked')
  return started || ended
}

/** Picks the latest checkpoint taken within `[afterMs, beforeMs)`. */
export function selectCheckpointForWindow(
  list: readonly WorktreeCheckpoint[],
  afterMs: number | null,
  beforeMs: number | null,
): WorktreeCheckpoint | null {
  let best: WorktreeCheckpoint | null = null
  for (const cp of list) {
    if (afterMs !== null && cp.at < afterMs) continue
    if (beforeMs !== null && cp.at >= beforeMs) continue
    if (!best || cp.at >= best.at) best = cp
  }
  return best
}

function shadowEnv(repo: ShadowRepo): Record<string, string> {
  return {
    GIT_DIR: repo.shadow,
    GIT_WORK_TREE: repo.root,
    GIT_INDEX_FILE: join(repo.shadow, 'index'),
  }
}

function clearStaleShadowIndexLock(shadow: string, nowMs: number): void {
  const lockPath = join(shadow, 'index.lock')
  const st = lstatSync(lockPath, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink() || !st.isFile()) return
  if (nowMs - st.mtimeMs > CHECKPOINT_STALE_LOCK_MS) {
    try {
      unlinkSync(lockPath)
    } catch {
      // Already removed concurrently.
    }
  }
}

function checkpointLogPath(shadow: string): string {
  return join(shadow, 'vela-checkpoints.jsonl')
}

function readCheckpointLog(shadow: string): WorktreeCheckpoint[] {
  const file = checkpointLogPath(shadow)
  if (!existsSync(file)) return []
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out: WorktreeCheckpoint[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as { at?: unknown; tree?: unknown }
      if (
        typeof parsed.at === 'number' &&
        Number.isFinite(parsed.at) &&
        typeof parsed.tree === 'string' &&
        TREE_HASH_RE.test(parsed.tree)
      ) {
        out.push({ at: parsed.at, tree: parsed.tree })
      }
    } catch {
      // Skip malformed line.
    }
  }
  return out
}

function appendCheckpointLog(shadow: string, cp: WorktreeCheckpoint): void {
  const file = checkpointLogPath(shadow)
  appendFileSync(file, `${JSON.stringify(cp)}\n`, 'utf8')
  const st = statSync(file, { throwIfNoEntry: false })
  if (!st || st.size < CHECKPOINT_KEEP_COUNT * 2 * 80) return
  const kept = readCheckpointLog(shadow)
    .filter((entry) => cp.at - entry.at < CHECKPOINT_KEEP_MS)
    .slice(-CHECKPOINT_KEEP_COUNT)
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(
    tmp,
    `${kept.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8',
  )
  renameSync(tmp, file)
}

type DiffNumstatEntry = {
  path: string
  added: number
  removed: number
  binary: boolean
}

function parseZNumstat(raw: Buffer): DiffNumstatEntry[] {
  const text = raw.toString('utf8')
  const tokens = text.split('\0')
  const entries: DiffNumstatEntry[] = []
  for (const token of tokens) {
    if (!token) continue
    const firstTab = token.indexOf('\t')
    if (firstTab < 0) continue
    const secondTab = token.indexOf('\t', firstTab + 1)
    if (secondTab < 0) continue
    const addRaw = token.slice(0, firstTab)
    const delRaw = token.slice(firstTab + 1, secondTab)
    const filePath = token.slice(secondTab + 1)
    if (!filePath) continue
    const binary = addRaw === '-' || delRaw === '-'
    entries.push({
      path: filePath,
      added: binary ? 0 : Number.parseInt(addRaw, 10) || 0,
      removed: binary ? 0 : Number.parseInt(delRaw, 10) || 0,
      binary,
    })
  }
  return entries
}

type RawDiffTreeEntry = {
  oldMode: string
  newMode: string
  status: HerdrRewindFileStatus
  path: string
}

const SYMLINK_GIT_MODE = '120000'

function parseZRawDiffTree(raw: Buffer): RawDiffTreeEntry[] {
  const tokens = raw.toString('utf8').split('\0')
  const entries: RawDiffTreeEntry[] = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i]!
    const filePath = tokens[i + 1]!
    if (!meta || !filePath) continue
    const trimmed = meta.startsWith(':') ? meta.slice(1) : meta
    const fields = trimmed.split(' ')
    const oldMode = fields[0] ?? ''
    const newMode = fields[1] ?? ''
    const code = fields[4]?.[0] ?? 'M'
    const status: HerdrRewindFileStatus =
      code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified'
    entries.push({ oldMode, newMode, status, path: filePath })
  }
  return entries
}

function assertSafeDiffEntries(
  root: string,
  entries: readonly RawDiffTreeEntry[],
): void {
  for (const entry of entries) {
    if (
      entry.oldMode === SYMLINK_GIT_MODE ||
      entry.newMode === SYMLINK_GIT_MODE
    ) {
      throw new WorkspaceContainmentError(
        entry.path,
        `Refusing to restore or modify symbolic link in checkpoint tree: ${entry.path}`,
      )
    }
    resolveSafeWorkspacePath(root, entry.path)
  }
}

export class HerdrCheckpointStore {
  private readonly baseDir: string
  private readonly git: CheckpointGitRunner
  private readonly now: () => number
  private readonly remote?: RemoteHerdrCheckpointBackend
  private readonly repos = new Map<
    string,
    { promise: Promise<ShadowRepo | null>; at: number }
  >()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly recent = new Map<
    string,
    { at: number; promise: Promise<WorktreeCheckpoint | null> }
  >()

  constructor(options: {
    baseDir: string
    git?: CheckpointGitRunner
    machineExec?: RemoteCheckpointExecFn
    now?: () => number
  }) {
    this.baseDir = options.baseDir
    this.git = options.git ?? runCheckpointGitBuffer
    this.now = options.now ?? (() => Date.now())
    if (options.machineExec) {
      this.remote = new RemoteHerdrCheckpointBackend({
        machineExec: options.machineExec,
        now: this.now,
      })
    }
  }

  /** Captures a worktree snapshot into its shadow git repository; returns null if not a git repo or too large. */
  async snapshot(
    cwd: string,
    options?: { force?: boolean; machine?: string | null },
  ): Promise<WorktreeCheckpoint | null> {
    const machine = options?.machine?.trim() || null
    if (machine) {
      if (!this.remote) return null
      return this.remote.snapshot(machine, cwd, { force: options?.force })
    }
    const repo = await this.resolveRepo(cwd)
    if (!repo) return null
    const now = this.now()
    if (!options?.force) {
      const prev = this.recent.get(repo.root)
      if (prev && now - prev.at < CHECKPOINT_COALESCE_MS) {
        return prev.promise
      }
    }
    const promise = this.serialize(repo.root, () => this.take(repo, true))
    this.recent.set(repo.root, { at: now, promise })
    if (this.recent.size > MAX_CACHED_LAST) {
      const oldestKey = this.recent.keys().next().value
      if (oldestKey && oldestKey !== repo.root) this.recent.delete(oldestKey)
    }
    return promise
  }

  /** Lists recorded checkpoints for the git worktree containing `cwd`, oldest first. */
  async list(
    cwd: string,
    options?: { machine?: string | null },
  ): Promise<WorktreeCheckpoint[]> {
    const machine = options?.machine?.trim() || null
    if (machine) {
      if (!this.remote) return []
      return this.remote.list(machine, cwd)
    }
    const repo = await this.resolveRepo(cwd)
    if (!repo) return []
    return readCheckpointLog(repo.shadow)
  }

  /**
   * Read-only 1-RTT probe for whether `cwd` is inside a Git work tree together
   * with any existing checkpoints, creating zero shadow directories on disk.
   */
  async listWithGitProbe(
    cwd: string,
    options?: { machine?: string | null },
  ): Promise<{ isGitRepo: boolean; checkpoints: WorktreeCheckpoint[] }> {
    const machine = options?.machine?.trim() || null
    if (machine) {
      if (!this.remote) return { isGitRepo: false, checkpoints: [] }
      return this.remote.listWithGitProbe(machine, cwd)
    }
    if (!cwd || !existsSync(cwd)) {
      return { isGitRepo: false, checkpoints: [] }
    }
    const cached = this.repos.get(cwd)
    if (cached) {
      const resolved = await cached.promise
      if (resolved) {
        return {
          isGitRepo: true,
          checkpoints: readCheckpointLog(resolved.shadow),
        }
      }
      if (this.now() - cached.at < CHECKPOINT_RETRY_REPO_MS) {
        return { isGitRepo: false, checkpoints: [] }
      }
    }
    let root: string
    try {
      root = (
        await this.git(
          ['rev-parse', '--path-format=absolute', '--show-toplevel'],
          cwd,
        )
      )
        .toString('utf8')
        .trim()
    } catch {
      return { isGitRepo: false, checkpoints: [] }
    }
    if (!root) return { isGitRepo: false, checkpoints: [] }
    const digest = createHash('sha256').update(root).digest('hex').slice(0, 20)
    const shadow = join(this.baseDir, digest)
    return { isGitRepo: true, checkpoints: readCheckpointLog(shadow) }
  }

  /** Computes a live line-level diff preview for restoring `cwd` back to `targetTree`. */
  async previewRestore(
    cwd: string,
    targetTree: string,
    options?: { machine?: string | null },
  ): Promise<HerdrRewindPreview> {
    const machine = options?.machine?.trim() || null
    if (machine) {
      if (!this.remote) {
        return unavailableRewindPreview(
          'Remote checkpoint execution is unavailable.',
        )
      }
      return this.remote.previewRestore(machine, cwd, targetTree)
    }
    if (!TREE_HASH_RE.test(targetTree)) {
      return unavailableRewindPreview('Invalid checkpoint tree hash.')
    }
    const repo = await this.resolveRepo(cwd)
    if (!repo) return unavailableRewindPreview()
    return this.serialize(repo.root, async () => {
      const current = await this.take(repo, false)
      if (!current) return unavailableRewindPreview()
      if (current.tree === targetTree) {
        return {
          available: true,
          source: 'git-shadow',
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          files: [],
        }
      }
      const env = shadowEnv(repo)
      const [numstatBuf, rawBuf] = await Promise.all([
        this.git(
          [
            'diff-tree',
            '-r',
            '--numstat',
            '--no-renames',
            '-z',
            current.tree,
            targetTree,
          ],
          repo.root,
          env,
        ),
        this.git(
          [
            'diff-tree',
            '-r',
            '--raw',
            '--no-renames',
            '-z',
            current.tree,
            targetTree,
          ],
          repo.root,
          env,
        ),
      ])

      const rawEntries = parseZRawDiffTree(rawBuf)
      assertSafeDiffEntries(repo.root, rawEntries)
      const statuses = new Map<string, HerdrRewindFileStatus>(
        rawEntries.map((entry) => [entry.path, entry.status]),
      )
      const entries = parseZNumstat(numstatBuf)
      let insertions = 0
      let deletions = 0
      for (const entry of entries) {
        insertions += entry.added
        deletions += entry.removed
      }

      const files: HerdrRewindFilePreview[] = []
      const previewSlice = entries.slice(0, MAX_PREVIEW_FILES)
      for (const entry of previewSlice) {
        const safe = resolveSafeWorkspacePath(repo.root, entry.path)
        const status = statuses.get(entry.path) ?? 'modified'
        if (entry.binary) {
          files.push({
            path: safe.relPath,
            status,
            added: entry.added,
            removed: entry.removed,
            binary: true,
            rows: [],
          })
          continue
        }
        const [oldBuf, newBuf] = await Promise.all([
          status === 'added'
            ? Promise.resolve<Buffer | null>(null)
            : this.readTreeBlob(repo, current.tree, entry.path),
          status === 'deleted'
            ? Promise.resolve<Buffer | null>(null)
            : this.readTreeBlob(repo, targetTree, entry.path),
        ])
        if (
          (oldBuf && isBinaryBuffer(oldBuf)) ||
          (newBuf && isBinaryBuffer(newBuf))
        ) {
          files.push({
            path: safe.relPath,
            status,
            added: entry.added,
            removed: entry.removed,
            binary: true,
            rows: [],
          })
          continue
        }
        const tooLarge =
          (oldBuf?.byteLength ?? 0) > MAX_PREVIEW_FILE_BYTES ||
          (newBuf?.byteLength ?? 0) > MAX_PREVIEW_FILE_BYTES
        const oldText = oldBuf
          ? oldBuf.subarray(0, MAX_PREVIEW_FILE_BYTES).toString('utf8')
          : undefined
        const newText = newBuf
          ? newBuf.subarray(0, MAX_PREVIEW_FILE_BYTES).toString('utf8')
          : undefined
        const diff = computeLineDiff(oldText, newText, {
          maxRows: MAX_DIFF_ROWS_PER_FILE,
        })
        files.push({
          path: safe.relPath,
          status,
          added: entry.added,
          removed: entry.removed,
          ...(tooLarge || diff.truncated ? { truncated: true } : {}),
          rows: diff.rows,
        })
      }

      return {
        available: true,
        source: 'git-shadow',
        filesChanged: entries.length,
        insertions,
        deletions,
        files,
        ...(entries.length > MAX_PREVIEW_FILES ? { truncatedFiles: true } : {}),
      }
    })
  }

  /**
   * Restores the worktree back to `targetTree`, taking a safety backup snapshot first
   * and verifying every modified path stays safely inside the workspace root.
   */
  async restore(
    cwd: string,
    targetTree: string,
    options?: { machine?: string | null },
  ): Promise<{ filesChanged: number; before: WorktreeCheckpoint }> {
    const machine = options?.machine?.trim() || null
    if (machine) {
      if (!this.remote) {
        throw new Error('Remote checkpoint execution is unavailable')
      }
      return this.remote.restore(machine, cwd, targetTree)
    }
    if (!TREE_HASH_RE.test(targetTree)) {
      throw new Error('Invalid checkpoint tree hash')
    }
    const repo = await this.resolveRepo(cwd)
    if (!repo) {
      throw new Error('Workspace is not a git repository')
    }
    return this.serialize(repo.root, async () => {
      const before = await this.take(repo, true)
      if (!before) {
        throw new Error(
          'Could not snapshot the workspace before restoring code',
        )
      }
      if (before.tree === targetTree) {
        return { filesChanged: 0, before }
      }
      const env = shadowEnv(repo)
      const rawBuf = await this.git(
        [
          'diff-tree',
          '-r',
          '--raw',
          '--no-renames',
          '-z',
          before.tree,
          targetTree,
        ],
        repo.root,
        env,
      )
      const rawEntries = parseZRawDiffTree(rawBuf)
      assertSafeDiffEntries(repo.root, rawEntries)
      await this.git(['read-tree', '--reset', '-u', targetTree], repo.root, env)
      this.recent.delete(repo.root)
      return { filesChanged: rawEntries.length, before }
    })
  }

  private async readTreeBlob(
    repo: ShadowRepo,
    tree: string,
    relPath: string,
  ): Promise<Buffer | null> {
    try {
      return await this.git(
        ['cat-file', 'blob', `${tree}:${relPath}`],
        repo.root,
        shadowEnv(repo),
      )
    } catch {
      return null
    }
  }

  private serialize<T>(root: string, fn: () => Promise<T>): Promise<T> {
    return enqueueByKey(this.queues, root, fn)
  }

  private async take(
    repo: ShadowRepo,
    log: boolean,
  ): Promise<WorktreeCheckpoint | null> {
    const env = shadowEnv(repo)
    const untrackedBuf = await this.git(
      ['ls-files', '-o', '--exclude-standard', '-z'],
      repo.root,
      env,
    )
    const untracked = untrackedBuf.toString('utf8').split('\0').filter(Boolean)
    if (untracked.length > CHECKPOINT_MAX_UNTRACKED) return null

    const bigExcludes: string[] = []
    for (const rel of untracked) {
      const st = lstatSync(join(repo.root, rel), { throwIfNoEntry: false })
      if (st?.isFile() && st.size > CHECKPOINT_BIG_FILE_BYTES) {
        bigExcludes.push(`/${rel.replace(EXCLUDE_SPECIAL_RE, '\\$1')}`)
      }
    }
    if (bigExcludes.length > 0) {
      appendFileSync(
        join(repo.shadow, 'info', 'exclude'),
        `${bigExcludes.join('\n')}\n`,
        'utf8',
      )
    }

    clearStaleShadowIndexLock(repo.shadow, this.now())
    try {
      await this.git(
        ['add', '-A', '--ignore-errors', '--', '.'],
        repo.root,
        env,
      )
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (!ADD_VANISHED_RE.test(msg)) throw error
    }
    const treeOut = (await this.git(['write-tree'], repo.root, env))
      .toString('utf8')
      .trim()
    if (!TREE_HASH_RE.test(treeOut)) return null
    const cp: WorktreeCheckpoint = { at: this.now(), tree: treeOut }
    if (log) appendCheckpointLog(repo.shadow, cp)
    return cp
  }

  private async resolveRepo(cwd: string): Promise<ShadowRepo | null> {
    if (!cwd || !existsSync(cwd)) return null
    const now = this.now()
    const cached = this.repos.get(cwd)
    if (cached) {
      const resolved = await cached.promise
      if (resolved || now - cached.at < CHECKPOINT_RETRY_REPO_MS) {
        cached.at = now
        return resolved
      }
      this.repos.delete(cwd)
    }
    const promise = this.openRepo(cwd)
    this.repos.set(cwd, { promise, at: now })
    if (this.repos.size > MAX_CACHED_REPOS) {
      const oldestKey = this.repos.keys().next().value
      if (oldestKey && oldestKey !== cwd) this.repos.delete(oldestKey)
    }
    return promise
  }

  private async openRepo(cwd: string): Promise<ShadowRepo | null> {
    let out: string
    try {
      out = (
        await this.git(
          [
            'rev-parse',
            '--path-format=absolute',
            '--show-toplevel',
            '--git-dir',
            '--git-common-dir',
          ],
          cwd,
        )
      )
        .toString('utf8')
        .trim()
    } catch {
      return null
    }
    const lines = out.split(/\r?\n/).filter(Boolean)
    if (lines.length < 3) return null
    const [root, gitDir, commonDir] = [lines[0]!, lines[1]!, lines[2]!]
    const digest = createHash('sha256').update(root).digest('hex').slice(0, 20)
    const shadow = join(this.baseDir, digest)
    if (!existsSync(join(shadow, 'HEAD'))) {
      try {
        await this.makeShadow(shadow, root, gitDir, commonDir)
      } catch {
        return null
      }
    }
    return { root, gitDir, commonDir, shadow }
  }

  private async makeShadow(
    shadow: string,
    root: string,
    gitDir: string,
    commonDir: string,
  ): Promise<void> {
    mkdirSync(this.baseDir, { recursive: true })
    const tmp = `${shadow}.tmp-${process.pid}-${Date.now()}`
    rmSync(tmp, { recursive: true, force: true })
    try {
      await this.git(['init', '-q', '--bare', tmp], this.baseDir)
      await this.git(
        ['--git-dir', tmp, 'config', 'core.bare', 'false'],
        this.baseDir,
      )
      await this.git(['--git-dir', tmp, 'config', 'gc.auto', '0'], this.baseDir)
      mkdirSync(join(tmp, 'objects', 'info'), { recursive: true })
      writeFileSync(
        join(tmp, 'objects', 'info', 'alternates'),
        `${join(commonDir, 'objects')}\n`,
        'utf8',
      )
      mkdirSync(join(tmp, 'info'), { recursive: true })
      const baseExcludePath = join(commonDir, 'info', 'exclude')
      let exclude = existsSync(baseExcludePath)
        ? readFileSync(baseExcludePath, 'utf8')
        : ''
      if (exclude && !exclude.endsWith('\n')) exclude += '\n'
      writeFileSync(join(tmp, 'info', 'exclude'), exclude, 'utf8')
      const srcIndex = join(gitDir, 'index')
      if (existsSync(srcIndex)) {
        try {
          writeFileSync(join(tmp, 'index'), readFileSync(srcIndex))
        } catch {
          // Optional stat-cache seed.
        }
      }
      writeFileSync(join(tmp, 'vela-root'), `${root}\n`, 'utf8')
      try {
        renameSync(tmp, shadow)
      } catch (error) {
        rmSync(tmp, { recursive: true, force: true })
        if (!existsSync(join(shadow, 'HEAD'))) throw error
      }
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true })
      throw error
    }
  }
}
