/**
 * Host-side remote SSH shadow-git checkpoint backend (`main/herdr/checkpoints-remote.ts`).
 *
 * Batches each operation into 1 SSH RTT over `machineExec` (`python3 -c` + JSON stdin),
 * maintaining per-`(machine, cwd)` serialization, 1500ms snapshot coalescing (bypassed
 * on `force: true` and invalidated on `restore`), 60s non-git negative caching, and host
 * `computeLineDiff` diff preview assembly matching local `HerdrCheckpointStore`.
 */

import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import type {
  HerdrRewindFilePreview,
  HerdrRewindFileStatus,
  HerdrRewindPreview,
} from '../../shared/herdr-rewind.ts'
import { computeLineDiff } from '../../shared/line-diff.ts'
import { REMOTE_SHADOW_GIT_PYTHON_SCRIPT } from './checkpoints-remote-script.ts'
import {
  MAX_DIFF_ROWS_PER_FILE,
  MAX_PREVIEW_FILE_BYTES,
  MAX_PREVIEW_FILES,
  WorkspaceContainmentError,
} from './workspace-path-guard.ts'
import { assertValidMachineName } from './worktree-exec.ts'

const REMOTE_CHECKPOINT_TIMEOUT_SEC = 30
const REMOTE_COALESCE_MS = 1_500
const REMOTE_NON_GIT_TTL_MS = 60_000
const MAX_CACHED_NON_GIT = 256
const MAX_CACHED_RECENT = 64
export const TREE_HASH_RE = /^[0-9a-f]{40,64}$/

/** Empty unavailable preview DTO shared by local and remote checkpoint stores. */
export function unavailableRewindPreview(error?: string): HerdrRewindPreview {
  return {
    available: false,
    filesChanged: 0,
    insertions: 0,
    deletions: 0,
    files: [],
    ...(error ? { error } : {}),
  }
}

export type RemoteCheckpointExecFn = (
  opts: HerdrExecOptions,
) => Promise<HerdrExecResult>

export type RemoteWorktreeCheckpoint = {
  at: number
  tree: string
}

type RemotePreviewFilePayload = {
  path: string
  status: HerdrRewindFileStatus
  added: number
  removed: number
  binary?: boolean
  truncated?: boolean
  oldText?: string
  newText?: string
}

function parseCheckpointEntry(value: unknown): RemoteWorktreeCheckpoint | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const rec = value as Record<string, unknown>
  if (
    typeof rec.at === 'number' &&
    Number.isFinite(rec.at) &&
    typeof rec.tree === 'string' &&
    TREE_HASH_RE.test(rec.tree)
  ) {
    return { at: rec.at, tree: rec.tree }
  }
  return null
}

function parseCheckpointList(value: unknown): RemoteWorktreeCheckpoint[] {
  if (!Array.isArray(value)) return []
  const out: RemoteWorktreeCheckpoint[] = []
  for (const item of value) {
    const parsed = parseCheckpointEntry(item)
    if (parsed) out.push(parsed)
  }
  return out
}

function parseFileStatus(value: unknown): HerdrRewindFileStatus {
  return value === 'added' || value === 'deleted' ? value : 'modified'
}

/** Serializes async operations per key while auto-cleaning idle queue tails. */
export function enqueueByKey<T>(
  queues: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  queues.set(key, tail)
  void tail.finally(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return run
}

export class RemoteHerdrCheckpointBackend {
  private readonly machineExec: RemoteCheckpointExecFn
  private readonly now: () => number
  private readonly queues = new Map<string, Promise<void>>()
  private readonly recent = new Map<
    string,
    { at: number; promise: Promise<RemoteWorktreeCheckpoint | null> }
  >()
  private readonly nonGit = new Map<string, number>()

  constructor(options: {
    machineExec: RemoteCheckpointExecFn
    now: () => number
  }) {
    this.machineExec = options.machineExec
    this.now = options.now
  }

  /** 1-RTT read-only git repo probe + checkpoint log read (zero remote disk writes). */
  async listWithGitProbe(
    machine: string,
    cwd: string,
  ): Promise<{ isGitRepo: boolean; checkpoints: RemoteWorktreeCheckpoint[] }> {
    if (!cwd) return { isGitRepo: false, checkpoints: [] }
    const key = this.cacheKey(machine, cwd)
    if (this.isCachedNonGit(key)) {
      return { isGitRepo: false, checkpoints: [] }
    }
    const payload = await this.execScript(machine, {
      action: 'probe_list',
      cwd,
      nowMs: this.now(),
    })
    this.throwIfErrorPayload(payload, cwd)
    if (payload.isGitRepo !== true) {
      this.markNonGit(key)
      return { isGitRepo: false, checkpoints: [] }
    }
    this.nonGit.delete(key)
    return {
      isGitRepo: true,
      checkpoints: parseCheckpointList(payload.checkpoints),
    }
  }

  /** Lists recorded remote shadow-git checkpoints, oldest first. */
  async list(
    machine: string,
    cwd: string,
  ): Promise<RemoteWorktreeCheckpoint[]> {
    return (await this.listWithGitProbe(machine, cwd)).checkpoints
  }

  /** Captures a remote shadow-git snapshot with per-`(machine, cwd)` queue and 1500ms coalescing. */
  async snapshot(
    machine: string,
    cwd: string,
    options?: { force?: boolean },
  ): Promise<RemoteWorktreeCheckpoint | null> {
    if (!cwd) return null
    const key = this.cacheKey(machine, cwd)
    const now = this.now()
    if (!options?.force) {
      if (this.isCachedNonGit(key)) return null
      const prev = this.recent.get(key)
      if (prev && now - prev.at < REMOTE_COALESCE_MS) {
        return prev.promise
      }
    }
    const promise = this.serialize(key, async () => {
      const payload = await this.execScript(machine, {
        action: 'snapshot',
        cwd,
        nowMs: this.now(),
      })
      this.throwIfErrorPayload(payload, cwd)
      if (payload.isGitRepo !== true) {
        this.markNonGit(key)
        return null
      }
      this.nonGit.delete(key)
      return parseCheckpointEntry(payload.checkpoint)
    })
    this.recent.set(key, { at: now, promise })
    if (this.recent.size > MAX_CACHED_RECENT) {
      const oldestKey = this.recent.keys().next().value
      if (oldestKey && oldestKey !== key) this.recent.delete(oldestKey)
    }
    return promise
  }

  /** Computes a live line-level diff preview for restoring remote `cwd` to `targetTree`. */
  async previewRestore(
    machine: string,
    cwd: string,
    targetTree: string,
  ): Promise<HerdrRewindPreview> {
    if (!TREE_HASH_RE.test(targetTree)) {
      return unavailableRewindPreview('Invalid checkpoint tree hash.')
    }
    if (!cwd) {
      return unavailableRewindPreview()
    }
    const key = this.cacheKey(machine, cwd)
    return this.serialize(key, async () => {
      const payload = await this.execScript(machine, {
        action: 'preview',
        cwd,
        targetTree,
        nowMs: this.now(),
        maxPreviewFiles: MAX_PREVIEW_FILES,
        maxPreviewFileBytes: MAX_PREVIEW_FILE_BYTES,
      })
      this.throwIfErrorPayload(payload, cwd)
      if (payload.available !== true) {
        return unavailableRewindPreview(
          typeof payload.error === 'string' ? payload.error : undefined,
        )
      }
      if (payload.same === true) {
        return {
          available: true,
          source: 'git-shadow',
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          files: [],
        }
      }
      const rawFiles = Array.isArray(payload.files)
        ? (payload.files as RemotePreviewFilePayload[])
        : []
      const files: HerdrRewindFilePreview[] = []
      for (const item of rawFiles) {
        if (!item || typeof item !== 'object' || typeof item.path !== 'string')
          continue
        const status = parseFileStatus(item.status)
        const added =
          typeof item.added === 'number' && Number.isFinite(item.added)
            ? item.added
            : 0
        const removed =
          typeof item.removed === 'number' && Number.isFinite(item.removed)
            ? item.removed
            : 0
        if (item.binary === true) {
          files.push({
            path: item.path,
            status,
            added,
            removed,
            binary: true,
            rows: [],
          })
          continue
        }
        const diff = computeLineDiff(item.oldText, item.newText, {
          maxRows: MAX_DIFF_ROWS_PER_FILE,
        })
        files.push({
          path: item.path,
          status,
          added,
          removed,
          ...(item.truncated || diff.truncated ? { truncated: true } : {}),
          rows: diff.rows,
        })
      }
      const filesChanged =
        typeof payload.filesChanged === 'number'
          ? payload.filesChanged
          : files.length
      const insertions =
        typeof payload.insertions === 'number' ? payload.insertions : 0
      const deletions =
        typeof payload.deletions === 'number' ? payload.deletions : 0
      return {
        available: true,
        source: 'git-shadow',
        filesChanged,
        insertions,
        deletions,
        files,
        ...(filesChanged > MAX_PREVIEW_FILES ? { truncatedFiles: true } : {}),
      }
    })
  }

  /** Restores remote `cwd` to `targetTree`, recording a logged safety backup snapshot first. */
  async restore(
    machine: string,
    cwd: string,
    targetTree: string,
  ): Promise<{ filesChanged: number; before: RemoteWorktreeCheckpoint }> {
    if (!TREE_HASH_RE.test(targetTree)) {
      throw new Error('Invalid checkpoint tree hash')
    }
    if (!cwd) {
      throw new Error('Workspace is not a git repository')
    }
    const key = this.cacheKey(machine, cwd)
    return this.serialize(key, async () => {
      const payload = await this.execScript(machine, {
        action: 'restore',
        cwd,
        targetTree,
        nowMs: this.now(),
      })
      this.throwIfErrorPayload(payload, cwd)
      const before = parseCheckpointEntry(payload.before)
      if (!before) {
        throw new Error(
          'Remote checkpoint restore did not return a valid backup snapshot',
        )
      }
      const filesChanged =
        typeof payload.filesChanged === 'number' &&
        Number.isFinite(payload.filesChanged)
          ? payload.filesChanged
          : 0
      this.recent.delete(key)
      this.nonGit.delete(key)
      return { filesChanged, before }
    })
  }

  private cacheKey(machine: string, cwd: string): string {
    const validMachine = assertValidMachineName(machine)
    if (!validMachine) {
      throw new TypeError(`Invalid remote machine name: ${machine}`)
    }
    return `${validMachine}\0${cwd}`
  }

  private isCachedNonGit(key: string): boolean {
    const at = this.nonGit.get(key)
    if (at === undefined) return false
    if (this.now() - at < REMOTE_NON_GIT_TTL_MS) return true
    this.nonGit.delete(key)
    return false
  }

  private markNonGit(key: string): void {
    this.nonGit.set(key, this.now())
    if (this.nonGit.size > MAX_CACHED_NON_GIT) {
      const oldestKey = this.nonGit.keys().next().value
      if (oldestKey && oldestKey !== key) this.nonGit.delete(oldestKey)
    }
  }

  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return enqueueByKey(this.queues, key, fn)
  }

  private throwIfErrorPayload(
    payload: Record<string, unknown>,
    fallbackPath: string,
  ): void {
    if (payload.ok !== false) return
    const message =
      typeof payload.message === 'string' && payload.message
        ? payload.message
        : 'Remote shadow-git checkpoint operation failed'
    if (payload.code === 'unsafe_path') {
      const rawPath =
        typeof payload.path === 'string' && payload.path
          ? payload.path
          : fallbackPath
      throw new WorkspaceContainmentError(rawPath, message)
    }
    throw new Error(message)
  }

  private async execScript(
    machine: string,
    spec: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const validMachine = assertValidMachineName(machine)
    if (!validMachine) {
      throw new TypeError(`Invalid remote machine name: ${machine}`)
    }
    const res = await this.machineExec({
      on: validMachine,
      argv: ['python3', '-c', REMOTE_SHADOW_GIT_PYTHON_SCRIPT],
      input: JSON.stringify(spec),
      timeout: REMOTE_CHECKPOINT_TIMEOUT_SEC,
    })
    if (res.timed_out) {
      throw new Error(`Remote checkpoint command timed out on ${machine}`)
    }
    if (res.truncated) {
      throw new Error(`Remote checkpoint response was truncated on ${machine}`)
    }
    if (res.code !== 0) {
      const detail = res.stderr.trim() || `exit code ${res.code ?? 'unknown'}`
      throw new Error(`Remote checkpoint failed on ${machine}: ${detail}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(res.stdout)
    } catch {
      throw new Error(
        `Invalid JSON returned from remote checkpoint on ${machine}`,
      )
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Malformed response from remote checkpoint on ${machine}`)
    }
    return parsed as Record<string, unknown>
  }
}
