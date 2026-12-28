/**
 * Safe lazy worktree garbage collection, manual thread worktree cleanup, and
 * safe project-delete worktree cleanup for Vela Projects v2 (Epic #1297 Slice 2).
 *
 * Safety invariants (Liam `2A` / `3A`):
 * - Only worktrees strictly inside `<worktreesRootDir>` (managed by Vela) and
 *   not referenced by any other active thread or live terminal are ever removed.
 * - `Resolve` keeps worktrees intact; background GC only removes worktrees where
 *   `status === 'done'`, `!dirty`, `landed === true`, terminal is not live, and
 *   `now - updatedAt >= graceMs` (default 7 days), serialized on `ProjectRuntime`'s
 *   operation queue so concurrent `reopenThread`/`wakeThread` calls never race.
 * - Dirty or unmerged worktrees are NEVER auto-deleted (nor deleted during
 *   `deleteProject({ cleanupWorktrees: true })`).
 * - Cleaning a thread's worktree forgets stale sleep records, revokes trust,
 *   and stamps `worktreeCleanedAt` while preserving `threads.json` and history.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import type { HerdrWorktreeInspection } from '../../shared/herdr-worktree.ts'
import type { ProjectRecord, ProjectThreadRef } from '../../shared/projects.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import { resolveLocalPathStrict } from '../herdr/worktree-trust.ts'
import { isStrictlyInsideDir } from '../herdr/worktree-trust-toml.ts'
import type { ProjectHerdrClient } from './launcher.ts'
import { isTerminalNotFoundError } from './send-retry.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import {
  mutateProjectThreadById,
  reclaimProjectTerminalZeroPty,
  requireProjectThread,
} from './thread-status.ts'

export const DEFAULT_WORKTREE_GC_GRACE_MS = 7 * 24 * 60 * 60_000
const DEFAULT_WORKTREE_GC_INTERVAL_MS = 60 * 60_000

export type CleanupThreadWorktreeOptions = {
  force?: boolean
  deleteBranch?: boolean
}

export type CleanupThreadWorktreeResult =
  | {
      cleaned: true
      projectSlug: string
      thread: ProjectThreadRef
      worktreePath: string
      alreadyMissing: boolean
      branchDeleted: boolean
      deletedBranch: string | null
    }
  | {
      cleaned: false
      projectSlug: string
      thread: ProjectThreadRef
      reason:
        | 'no_worktree'
        | 'unmanaged_worktree'
        | 'in_use'
        | 'thread_not_done'
        | 'dirty'
        | 'unmerged'
        | 'inspect_failed'
        | 'remove_failed'
      inspection?: HerdrWorktreeInspection
      error?: string
    }

export type ProjectWorktreeGcSweepResult = {
  inspected: number
  cleaned: Array<{
    projectSlug: string
    threadId: string
    worktreePath: string
  }>
  skipped: Array<{ projectSlug: string; threadId: string; reason: string }>
  errors: Array<{ projectSlug: string; threadId: string; error: string }>
}

export type ProjectDeleteWorktreeSummary = {
  removedWorktrees: string[]
  preservedWorktrees: Array<{
    worktreePath: string
    branch?: string
    reason:
      | 'dirty'
      | 'unmerged'
      | 'in_use'
      | 'unmanaged_worktree'
      | 'inspect_failed'
      | 'remove_failed'
  }>
}

export type ProjectWorktreeGcEvent = {
  type: 'thread_worktree_cleaned'
  projectSlug: string
  thread: ProjectThreadRef
  branchDeleted: boolean
  alreadyMissing: boolean
}

export type ProjectWorktreeGcOptions = {
  store: ProjectStore
  herdrClient: ProjectHerdrClient
  worktreeService: GitWorktreeService
  sleepPolicy?: ProjectSleepPolicy | null
  serializeCleanup?: <T>(fn: () => Promise<T>) => Promise<T>
  onRevokeThreadTokens?: (projectSlug: string, threadId: string) => void
  graceMs?: number
  sweepIntervalMs?: number
  now?: () => number
  onEvent?: (event: ProjectWorktreeGcEvent) => void
  onError?: (error: Error) => void
}

function isMissingWorktreeError(
  error: unknown,
  machine: string | null,
  worktreePath: string,
): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  if (!/^Worktree path does not exist:/i.test(msg)) return false
  if (machine === null && existsSync(worktreePath)) return false
  return true
}

function normalizeWorktreeKeyPath(
  machine: string | null,
  rawPath: string,
): string {
  const trimmed = rawPath.trim()
  if (machine === null) {
    return resolveLocalPathStrict(trimmed) ?? path.resolve(trimmed)
  }
  return path.posix.resolve(trimmed)
}

function cwdMatchesOrInside(
  machine: string | null,
  cwd: string | undefined,
  worktreeNorm: string,
): boolean {
  const trimmed = cwd?.trim()
  if (!trimmed) return false
  const cwdNorm = normalizeWorktreeKeyPath(machine, trimmed)
  return (
    cwdNorm === worktreeNorm ||
    isStrictlyInsideDir(cwdNorm, worktreeNorm, machine)
  )
}

export class ProjectWorktreeGcService {
  private readonly store: ProjectStore
  private readonly herdrClient: ProjectHerdrClient
  private readonly worktreeService: GitWorktreeService
  private readonly sleepPolicy: ProjectSleepPolicy | null
  private readonly serializeCleanup?: <T>(fn: () => Promise<T>) => Promise<T>
  private readonly onRevokeThreadTokens?: (
    projectSlug: string,
    threadId: string,
  ) => void
  private readonly graceMs: number
  private readonly sweepIntervalMs: number
  private readonly now: () => number
  private readonly onEvent?: (event: ProjectWorktreeGcEvent) => void
  private readonly onError?: (error: Error) => void

  private timer: ReturnType<typeof setInterval> | null = null
  private sweepPromise: Promise<ProjectWorktreeGcSweepResult> | null = null
  private disposed = false

  constructor(options: ProjectWorktreeGcOptions) {
    this.store = options.store
    this.herdrClient = options.herdrClient
    this.worktreeService = options.worktreeService
    this.sleepPolicy = options.sleepPolicy ?? null
    this.serializeCleanup = options.serializeCleanup
    this.onRevokeThreadTokens = options.onRevokeThreadTokens
    this.graceMs = options.graceMs ?? DEFAULT_WORKTREE_GC_GRACE_MS
    this.sweepIntervalMs =
      options.sweepIntervalMs ?? DEFAULT_WORKTREE_GC_INTERVAL_MS
    this.now = options.now ?? Date.now
    this.onEvent = options.onEvent
    this.onError = options.onError
  }

  start(): void {
    if (this.disposed || this.timer || this.sweepIntervalMs <= 0) return
    this.timer = setInterval(() => {
      if (this.disposed) return
      void this.sweepCleanableWorktrees().catch((cause) => {
        this.onError?.(
          cause instanceof Error ? cause : new Error(String(cause)),
        )
      })
    }, this.sweepIntervalMs)
    this.timer.unref?.()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private async isWorktreeSharedOrInUse(input: {
    machine: string | null
    worktreePath: string
    excludeThreadKeys: ReadonlySet<string>
    excludeAddresses: ReadonlySet<string>
  }): Promise<boolean> {
    const wtNorm = normalizeWorktreeKeyPath(input.machine, input.worktreePath)
    const snap = this.herdrClient.getSnapshot()
    for (const term of snap.terminals) {
      if (term.state !== 'live' || term.machine !== input.machine) continue
      if (input.excludeAddresses.has(term.address)) continue
      if (
        cwdMatchesOrInside(input.machine, term.cwd, wtNorm) ||
        cwdMatchesOrInside(input.machine, term.foreground?.cwd, wtNorm)
      ) {
        return true
      }
    }
    const projects = await this.store.listProjects({ includeArchived: true })
    for (const proj of projects) {
      const threads = await this.store.listThreads(proj.slug)
      for (const other of threads) {
        const key = `${proj.slug}\0${other.id}`
        if (input.excludeThreadKeys.has(key)) continue
        if (other.machine !== input.machine) continue
        if (
          other.worktreeCleanedAt !== undefined ||
          !other.worktreePath?.trim()
        ) {
          continue
        }
        if (
          normalizeWorktreeKeyPath(input.machine, other.worktreePath) === wtNorm
        ) {
          return true
        }
      }
    }
    return false
  }

  private async stampWorktreeCleaned(
    slug: string,
    threadId: string,
    markDoneIfForced: boolean,
  ): Promise<ProjectThreadRef> {
    const timestamp = this.now()
    return await mutateProjectThreadById(this.store, slug, threadId, (cur) => ({
      ...cur,
      ...(markDoneIfForced && cur.status !== 'done'
        ? { status: 'done' as const }
        : {}),
      worktreeCleanedAt: cur.worktreeCleanedAt ?? timestamp,
      updatedAt: Math.max(timestamp, cur.updatedAt + 1),
    }))
  }

  private async ensureTerminalStoppedBeforeRemove(
    slug: string,
    thread: ProjectThreadRef,
  ): Promise<string | null> {
    const snap = this.herdrClient.getSnapshot()
    const term = snap.terminals.find(
      (t) => t.address === thread.terminalAddress,
    )
    const isSleeping = Boolean(snap.sleeping?.[thread.terminalAddress])
    if (this.sleepPolicy && (term?.state === 'live' || isSleeping)) {
      await this.sleepPolicy
        .sleepThread(slug, thread.id, { manual: true, reclaimZeroPty: true })
        .catch(() => {})
    }
    const refreshed = this.herdrClient
      .getSnapshot()
      .terminals.find((t) => t.address === thread.terminalAddress)
    if (refreshed) {
      const reclaimErr = await reclaimProjectTerminalZeroPty(
        this.herdrClient,
        refreshed.address,
        refreshed.state === 'live',
      )
      if (reclaimErr !== null) return reclaimErr
    }
    this.sleepPolicy?.forgetSleepingTerminal(thread.terminalAddress)
    this.onRevokeThreadTokens?.(slug, thread.id)
    return null
  }

  /**
   * Cleans up the managed Git worktree for a single project thread while
   * preserving `threads.json` and engine transcript history.
   */
  async cleanupThreadWorktree(
    slug: string,
    threadId: string,
    opts?: CleanupThreadWorktreeOptions,
  ): Promise<CleanupThreadWorktreeResult> {
    const { project, thread } = await requireProjectThread(
      this.store,
      slug,
      threadId,
    )
    const worktreePath = thread.worktreePath?.trim()
    if (!worktreePath) {
      return {
        cleaned: false,
        projectSlug: project.slug,
        thread,
        reason: 'no_worktree',
      }
    }
    const managed = await this.worktreeService
      .isManagedWorktreePath(thread.machine, worktreePath)
      .catch(() => false)
    if (!managed) {
      return {
        cleaned: false,
        projectSlug: project.slug,
        thread,
        reason: 'unmanaged_worktree',
      }
    }
    const force = opts?.force === true
    if (thread.status !== 'done' && !force) {
      return {
        cleaned: false,
        projectSlug: project.slug,
        thread,
        reason: 'thread_not_done',
      }
    }
    let inUse: boolean
    try {
      inUse = await this.isWorktreeSharedOrInUse({
        machine: thread.machine,
        worktreePath,
        excludeThreadKeys: new Set([`${project.slug}\0${thread.id}`]),
        excludeAddresses: new Set([thread.terminalAddress]),
      })
    } catch (cause) {
      return {
        cleaned: false,
        projectSlug: project.slug,
        thread,
        reason: 'inspect_failed',
        error: cause instanceof Error ? cause.message : String(cause),
      }
    }
    if (inUse) {
      return {
        cleaned: false,
        projectSlug: project.slug,
        thread,
        reason: 'in_use',
      }
    }

    let inspection: HerdrWorktreeInspection
    try {
      inspection = await this.worktreeService.inspectWorktree({
        machine: thread.machine,
        worktreePath,
      })
    } catch (cause) {
      if (isMissingWorktreeError(cause, thread.machine, worktreePath)) {
        const stopErr = await this.ensureTerminalStoppedBeforeRemove(
          project.slug,
          thread,
        )
        if (stopErr !== null) {
          return {
            cleaned: false,
            projectSlug: project.slug,
            thread,
            reason: 'remove_failed',
            error: `Failed to stop owning terminal (${stopErr}) before cleaning worktree.`,
          }
        }
        await this.worktreeService
          .revokeManagedWorktreeTrust({
            machine: thread.machine,
            worktreePath,
          })
          .catch(() => {})
        const updated = await this.stampWorktreeCleaned(
          project.slug,
          thread.id,
          force,
        )
        this.onEvent?.({
          type: 'thread_worktree_cleaned',
          projectSlug: project.slug,
          thread: updated,
          branchDeleted: false,
          alreadyMissing: true,
        })
        return {
          cleaned: true,
          projectSlug: project.slug,
          thread: updated,
          worktreePath,
          alreadyMissing: true,
          branchDeleted: false,
          deletedBranch: null,
        }
      }
      return {
        cleaned: false,
        projectSlug: project.slug,
        thread,
        reason: 'inspect_failed',
        error: cause instanceof Error ? cause.message : String(cause),
      }
    }

    if (!force && inspection.dirty) {
      return {
        cleaned: false,
        projectSlug: project.slug,
        thread,
        reason: 'dirty',
        inspection,
      }
    }
    if (!force && !inspection.landed) {
      return {
        cleaned: false,
        projectSlug: project.slug,
        thread,
        reason: 'unmerged',
        inspection,
      }
    }

    const stopErr = await this.ensureTerminalStoppedBeforeRemove(
      project.slug,
      thread,
    )
    if (stopErr !== null) {
      return {
        cleaned: false,
        projectSlug: project.slug,
        thread,
        reason: 'remove_failed',
        error: `Failed to stop owning terminal (${stopErr}) before removing worktree.`,
      }
    }

    try {
      const removed = await this.worktreeService.removeWorktree({
        machine: thread.machine,
        worktreePath,
        force,
        deleteBranch: opts?.deleteBranch ?? true,
      })
      const updated = await this.stampWorktreeCleaned(
        project.slug,
        thread.id,
        force,
      )
      this.onEvent?.({
        type: 'thread_worktree_cleaned',
        projectSlug: project.slug,
        thread: updated,
        branchDeleted: removed.branchDeleted,
        alreadyMissing: false,
      })
      return {
        cleaned: true,
        projectSlug: project.slug,
        thread: updated,
        worktreePath,
        alreadyMissing: false,
        branchDeleted: removed.branchDeleted,
        deletedBranch: removed.deletedBranch,
      }
    } catch (cause) {
      return {
        cleaned: false,
        projectSlug: project.slug,
        thread,
        reason: 'remove_failed',
        inspection,
        error: cause instanceof Error ? cause.message : String(cause),
      }
    }
  }

  /**
   * Periodic lazy auto-GC sweep: ONLY removes managed, unshared worktrees where
   * `status === 'done'`, `!worktreeCleanedAt`, terminal is not live,
   * `now - updatedAt >= graceMs`, `!dirty`, and `landed === true`.
   */
  sweepCleanableWorktrees(): Promise<ProjectWorktreeGcSweepResult> {
    if (this.sweepPromise) return this.sweepPromise
    const run = this.performSweep().finally(() => {
      if (this.sweepPromise === run) this.sweepPromise = null
    })
    this.sweepPromise = run
    return run
  }

  private async performSweep(): Promise<ProjectWorktreeGcSweepResult> {
    const result: ProjectWorktreeGcSweepResult = {
      inspected: 0,
      cleaned: [],
      skipped: [],
      errors: [],
    }
    if (this.disposed) return result
    const projects = await this.store.listProjects({ includeArchived: true })

    for (const project of projects) {
      if (this.disposed) break
      const threads = await this.store.listThreads(project.slug).catch(() => [])
      for (const candidate of threads) {
        if (this.disposed) break
        if (
          candidate.status !== 'done' ||
          candidate.worktreeCleanedAt !== undefined ||
          !candidate.worktreePath?.trim()
        ) {
          continue
        }
        if (this.now() - candidate.updatedAt < this.graceMs) continue
        const preTerm = this.herdrClient
          .getSnapshot()
          .terminals.find((t) => t.address === candidate.terminalAddress)
        if (preTerm?.state === 'live') {
          result.skipped.push({
            projectSlug: project.slug,
            threadId: candidate.id,
            reason: 'terminal_active',
          })
          continue
        }

        result.inspected += 1
        const runSerialized = this.serializeCleanup ?? ((fn) => fn())
        try {
          const outcome = await runSerialized(async () => {
            // Re-verify fresh thread state + live snapshot inside the runtime opQueue
            // so a concurrent reopenThread/wakeThread can never be clobbered.
            const latest = (
              await this.store.listThreads(project.slug).catch(() => [])
            ).find((t) => t.id === candidate.id)
            if (
              latest?.status !== 'done' ||
              latest.worktreeCleanedAt !== undefined ||
              this.now() - latest.updatedAt < this.graceMs
            ) {
              return { kind: 'skip' as const, reason: 'state_changed' }
            }
            const freshTerm = this.herdrClient
              .getSnapshot()
              .terminals.find((t) => t.address === latest.terminalAddress)
            if (freshTerm?.state === 'live') {
              return { kind: 'skip' as const, reason: 'terminal_active' }
            }
            const res = await this.cleanupThreadWorktree(
              project.slug,
              latest.id,
              { force: false, deleteBranch: true },
            )
            return { kind: 'result' as const, res }
          })
          if (outcome.kind === 'skip') {
            result.skipped.push({
              projectSlug: project.slug,
              threadId: candidate.id,
              reason: outcome.reason,
            })
          } else if (outcome.res.cleaned) {
            result.cleaned.push({
              projectSlug: project.slug,
              threadId: candidate.id,
              worktreePath: outcome.res.worktreePath,
            })
          } else {
            result.skipped.push({
              projectSlug: project.slug,
              threadId: candidate.id,
              reason: outcome.res.reason,
            })
          }
        } catch (cause) {
          result.errors.push({
            projectSlug: project.slug,
            threadId: candidate.id,
            error: cause instanceof Error ? cause.message : String(cause),
          })
        }
      }
    }
    return result
  }

  /**
   * Stops terminals and safely removes ONLY clean, landed, managed, unshared
   * worktrees after a project's metadata directory has already been deleted.
   */
  async cleanupCapturedProjectWorktreesOnDelete(
    project: ProjectRecord,
    threads: readonly ProjectThreadRef[],
  ): Promise<ProjectDeleteWorktreeSummary> {
    const summary: ProjectDeleteWorktreeSummary = {
      removedWorktrees: [],
      preservedWorktrees: [],
    }

    // 1. Stop captured project terminals (Main + Workers) and drop stale sleep records.
    // Track only terminals confirmed stopped so any live terminal whose kill failed
    // remains visible to the in-use check and preserves its worktree.
    const addresses = new Set<string>()
    if (project.mainTerminalAddress) addresses.add(project.mainTerminalAddress)
    for (const thread of threads) {
      if (thread.terminalAddress) addresses.add(thread.terminalAddress)
    }
    const stoppedAddresses = new Set<string>()
    const snap = this.herdrClient.getSnapshot()
    for (const addr of addresses) {
      const term = snap.terminals.find((t) => t.address === addr)
      let stopped = term?.state !== 'live'
      if (term?.state === 'live') {
        if (this.herdrClient.kill) {
          try {
            await this.herdrClient.kill(addr)
            stopped = true
          } catch (cause) {
            if (isTerminalNotFoundError(cause)) {
              stopped = true
            } else {
              this.onError?.(
                cause instanceof Error ? cause : new Error(String(cause)),
              )
            }
          }
        }
      }
      if (stopped) {
        stoppedAddresses.add(addr)
        if (term && this.herdrClient.rm) {
          await this.herdrClient.rm(addr).catch(() => {})
        }
        this.sleepPolicy?.forgetSleepingTerminal(addr)
      }
    }

    // 2. Remove ONLY managed, unshared, clean, landed worktrees; preserve all others.
    const excludeThreadKeys = new Set(
      threads.map((t) => `${project.slug}\0${t.id}`),
    )
    const seenPaths = new Set<string>()
    for (const thread of threads) {
      const wt = thread.worktreePath?.trim()
      if (!wt || thread.worktreeCleanedAt !== undefined) continue
      const key = `${thread.machine ?? 'local'}\0${normalizeWorktreeKeyPath(thread.machine, wt)}`
      if (seenPaths.has(key)) continue
      seenPaths.add(key)

      const managed = await this.worktreeService
        .isManagedWorktreePath(thread.machine, wt)
        .catch(() => false)
      if (!managed) {
        summary.preservedWorktrees.push({
          worktreePath: wt,
          ...(thread.branch ? { branch: thread.branch } : {}),
          reason: 'unmanaged_worktree',
        })
        continue
      }

      let inUse: boolean
      try {
        inUse = await this.isWorktreeSharedOrInUse({
          machine: thread.machine,
          worktreePath: wt,
          excludeThreadKeys,
          excludeAddresses: stoppedAddresses,
        })
      } catch {
        summary.preservedWorktrees.push({
          worktreePath: wt,
          ...(thread.branch ? { branch: thread.branch } : {}),
          reason: 'inspect_failed',
        })
        continue
      }
      if (inUse) {
        summary.preservedWorktrees.push({
          worktreePath: wt,
          ...(thread.branch ? { branch: thread.branch } : {}),
          reason: 'in_use',
        })
        continue
      }

      let inspection: HerdrWorktreeInspection
      try {
        inspection = await this.worktreeService.inspectWorktree({
          machine: thread.machine,
          worktreePath: wt,
        })
      } catch (cause) {
        if (isMissingWorktreeError(cause, thread.machine, wt)) {
          await this.worktreeService
            .revokeManagedWorktreeTrust({
              machine: thread.machine,
              worktreePath: wt,
            })
            .catch(() => {})
          continue
        }
        summary.preservedWorktrees.push({
          worktreePath: wt,
          ...(thread.branch ? { branch: thread.branch } : {}),
          reason: 'inspect_failed',
        })
        continue
      }

      if (inspection.dirty) {
        summary.preservedWorktrees.push({
          worktreePath: wt,
          ...(thread.branch ? { branch: thread.branch } : {}),
          reason: 'dirty',
        })
        continue
      }
      if (!inspection.landed) {
        summary.preservedWorktrees.push({
          worktreePath: wt,
          ...(thread.branch ? { branch: thread.branch } : {}),
          reason: 'unmerged',
        })
        continue
      }

      try {
        await this.worktreeService.removeWorktree({
          machine: thread.machine,
          worktreePath: wt,
          force: false,
          deleteBranch: true,
        })
        summary.removedWorktrees.push(wt)
      } catch {
        summary.preservedWorktrees.push({
          worktreePath: wt,
          ...(thread.branch ? { branch: thread.branch } : {}),
          reason: 'remove_failed',
        })
      }
    }

    return summary
  }
}
