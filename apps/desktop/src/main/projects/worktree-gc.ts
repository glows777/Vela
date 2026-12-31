/**
 * Safe lazy worktree garbage collection, manual thread worktree cleanup, and
 * safe project-delete worktree cleanup for Vela Projects (Epic #1297 Slice 2).
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import type { HerdrWorktreeInspection } from '../../shared/herdr-worktree.ts'
import type { ProjectRecord, ProjectThreadRef } from '../../shared/projects.ts'
import type { ProjectCleanupWorktreeResult } from '../../shared/projects-bridge.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import { resolveLocalPathStrict } from '../herdr/worktree-trust.ts'
import { isStrictlyInsideDir } from '../herdr/worktree-trust-toml.ts'
import type { ProjectHerdrClient } from './launcher.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import {
  mutateProjectThreadById,
  reclaimProjectTerminalZeroPty,
  requireProjectThread,
  stopOwnedProjectTerminals,
} from './thread-status.ts'

export const DEFAULT_WORKTREE_GC_GRACE_MS = 7 * 24 * 60 * 60_000
const DEFAULT_WORKTREE_GC_INTERVAL_MS = 60 * 60_000

export type CleanupThreadWorktreeOptions = {
  force?: boolean
  deleteBranch?: boolean
}

export type CleanupThreadWorktreeResult = ProjectCleanupWorktreeResult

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

type PreserveReason =
  | 'dirty'
  | 'unmerged'
  | 'in_use'
  | 'unmanaged_worktree'
  | 'inspect_failed'
  | 'remove_failed'

export type ProjectDeleteWorktreeSummary = {
  removedWorktrees: string[]
  preservedWorktrees: Array<{
    worktreePath: string
    branch?: string
    reason: PreserveReason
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

type WorktreeCheckResult =
  | { status: 'ready'; inspection: HerdrWorktreeInspection }
  | { status: 'missing' }
  | {
      status: 'blocked'
      reason: Exclude<PreserveReason, 'remove_failed'>
      inspection?: HerdrWorktreeInspection
      error?: string
    }

function isMissingWorktreeError(
  error: unknown,
  machine: string | null,
  worktreePath: string,
): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  if (!/^Worktree path does not exist:/i.test(msg)) return false
  return !(machine === null && existsSync(worktreePath))
}

function normalizeWorktreePath(
  machine: string | null,
  rawPath: string,
): string {
  const trimmed = rawPath.trim()
  return machine === null
    ? (resolveLocalPathStrict(trimmed) ?? path.resolve(trimmed))
    : path.posix.resolve(trimmed)
}

function cwdInsideWorktree(
  machine: string | null,
  cwd: string | undefined,
  wtNorm: string,
): boolean {
  const trimmed = cwd?.trim()
  if (!trimmed) return false
  const norm = normalizeWorktreePath(machine, trimmed)
  return norm === wtNorm || isStrictlyInsideDir(norm, wtNorm, machine)
}

export class ProjectWorktreeGcService {
  private readonly graceMs: number
  private readonly sweepIntervalMs: number
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | null = null
  private sweepPromise: Promise<ProjectWorktreeGcSweepResult> | null = null
  private disposed = false

  constructor(private readonly opts: ProjectWorktreeGcOptions) {
    this.graceMs = opts.graceMs ?? DEFAULT_WORKTREE_GC_GRACE_MS
    this.sweepIntervalMs =
      opts.sweepIntervalMs ?? DEFAULT_WORKTREE_GC_INTERVAL_MS
    this.now = opts.now ?? Date.now
  }

  start(): void {
    if (this.disposed || this.timer || this.sweepIntervalMs <= 0) return
    this.timer = setInterval(() => {
      if (this.disposed) return
      void this.sweepCleanableWorktrees().catch((cause) => {
        this.opts.onError?.(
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
    const wtNorm = normalizeWorktreePath(input.machine, input.worktreePath)
    for (const term of this.opts.herdrClient.getSnapshot().terminals) {
      if (term.state !== 'live' || term.machine !== input.machine) continue
      if (input.excludeAddresses.has(term.address)) continue
      if (
        cwdInsideWorktree(input.machine, term.cwd, wtNorm) ||
        cwdInsideWorktree(input.machine, term.foreground?.cwd, wtNorm)
      ) {
        return true
      }
    }
    for (const proj of await this.opts.store.listProjects({
      includeArchived: true,
    })) {
      for (const other of await this.opts.store.listThreads(proj.slug)) {
        if (
          input.excludeThreadKeys.has(`${proj.slug}\0${other.id}`) ||
          other.machine !== input.machine ||
          other.worktreeCleanedAt !== undefined ||
          !other.worktreePath?.trim()
        ) {
          continue
        }
        if (
          normalizeWorktreePath(input.machine, other.worktreePath) === wtNorm
        ) {
          return true
        }
      }
    }
    return false
  }

  /** Shared safety gate for managed, unshared, clean, landed worktree removal. */
  private async checkWorktreeForCleanup(input: {
    machine: string | null
    worktreePath: string
    force: boolean
    excludeThreadKeys: ReadonlySet<string>
    excludeAddresses: ReadonlySet<string>
  }): Promise<WorktreeCheckResult> {
    const managed = await this.opts.worktreeService
      .isManagedWorktreePath(input.machine, input.worktreePath)
      .catch(() => false)
    if (!managed) return { status: 'blocked', reason: 'unmanaged_worktree' }

    try {
      const inUse = await this.isWorktreeSharedOrInUse(input)
      if (inUse) return { status: 'blocked', reason: 'in_use' }
    } catch (cause) {
      return {
        status: 'blocked',
        reason: 'inspect_failed',
        error: cause instanceof Error ? cause.message : String(cause),
      }
    }

    let inspection: HerdrWorktreeInspection
    try {
      inspection = await this.opts.worktreeService.inspectWorktree({
        machine: input.machine,
        worktreePath: input.worktreePath,
      })
    } catch (cause) {
      if (isMissingWorktreeError(cause, input.machine, input.worktreePath)) {
        return { status: 'missing' }
      }
      return {
        status: 'blocked',
        reason: 'inspect_failed',
        error: cause instanceof Error ? cause.message : String(cause),
      }
    }

    if (!input.force && inspection.dirty) {
      return { status: 'blocked', reason: 'dirty', inspection }
    }
    if (!input.force && !inspection.landed) {
      return { status: 'blocked', reason: 'unmerged', inspection }
    }
    return { status: 'ready', inspection }
  }

  private async stampWorktreeCleaned(
    slug: string,
    threadId: string,
    markDoneIfForced: boolean,
  ): Promise<ProjectThreadRef> {
    const ts = this.now()
    return await mutateProjectThreadById(
      this.opts.store,
      slug,
      threadId,
      (cur) => ({
        ...cur,
        ...(markDoneIfForced && cur.status !== 'done'
          ? { status: 'done' as const }
          : {}),
        worktreeCleanedAt: cur.worktreeCleanedAt ?? ts,
        updatedAt: Math.max(ts, cur.updatedAt + 1),
      }),
    )
  }

  private async ensureTerminalStoppedBeforeRemove(
    slug: string,
    thread: ProjectThreadRef,
  ): Promise<string | null> {
    const snap = this.opts.herdrClient.getSnapshot()
    const term = snap.terminals.find(
      (t) => t.address === thread.terminalAddress,
    )
    if (
      this.opts.sleepPolicy &&
      (term?.state === 'live' ||
        Boolean(snap.sleeping?.[thread.terminalAddress]))
    ) {
      await this.opts.sleepPolicy
        .sleepThread(slug, thread.id, { manual: true, reclaimZeroPty: true })
        .catch(() => {})
    }
    const refreshed = this.opts.herdrClient
      .getSnapshot()
      .terminals.find((t) => t.address === thread.terminalAddress)
    if (refreshed) {
      const err = await reclaimProjectTerminalZeroPty(
        this.opts.herdrClient,
        refreshed.address,
        refreshed.state === 'live',
      )
      if (err !== null) return err
    }
    this.opts.sleepPolicy?.forgetSleepingTerminal(thread.terminalAddress)
    this.opts.onRevokeThreadTokens?.(slug, thread.id)
    return null
  }

  async cleanupThreadWorktree(
    slug: string,
    threadId: string,
    opts?: CleanupThreadWorktreeOptions,
  ): Promise<CleanupThreadWorktreeResult> {
    const { project, thread } = await requireProjectThread(
      this.opts.store,
      slug,
      threadId,
    )
    const fail = (
      reason: Extract<
        CleanupThreadWorktreeResult,
        { cleaned: false }
      >['reason'],
      extra?: { inspection?: HerdrWorktreeInspection; error?: string },
    ): CleanupThreadWorktreeResult => ({
      cleaned: false,
      projectSlug: project.slug,
      thread,
      reason,
      ...extra,
    })

    const worktreePath = thread.worktreePath?.trim()
    if (!worktreePath) return fail('no_worktree')
    const force = opts?.force === true
    if (thread.status !== 'done' && !force) return fail('thread_not_done')

    const check = await this.checkWorktreeForCleanup({
      machine: thread.machine,
      worktreePath,
      force,
      excludeThreadKeys: new Set([`${project.slug}\0${thread.id}`]),
      excludeAddresses: new Set([thread.terminalAddress]),
    })
    if (check.status === 'blocked') {
      return fail(check.reason, {
        ...(check.inspection ? { inspection: check.inspection } : {}),
        ...(check.error ? { error: check.error } : {}),
      })
    }

    const stopErr = await this.ensureTerminalStoppedBeforeRemove(
      project.slug,
      thread,
    )
    if (stopErr !== null) {
      return fail('remove_failed', {
        error: `Failed to stop owning terminal (${stopErr}) before ${check.status === 'missing' ? 'cleaning' : 'removing'} worktree.`,
      })
    }

    if (check.status === 'missing') {
      await this.opts.worktreeService
        .revokeManagedWorktreeTrust({ machine: thread.machine, worktreePath })
        .catch(() => {})
      const updated = await this.stampWorktreeCleaned(
        project.slug,
        thread.id,
        force,
      )
      this.opts.onEvent?.({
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

    try {
      const removed = await this.opts.worktreeService.removeWorktree({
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
      this.opts.onEvent?.({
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
      return fail('remove_failed', {
        inspection: check.inspection,
        error: cause instanceof Error ? cause.message : String(cause),
      })
    }
  }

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
    const runSerialized = this.opts.serializeCleanup ?? ((fn) => fn())

    for (const project of await this.opts.store.listProjects({
      includeArchived: true,
    })) {
      if (this.disposed) break
      const threads = await this.opts.store
        .listThreads(project.slug)
        .catch(() => [])
      for (const candidate of threads) {
        if (this.disposed) break
        if (
          candidate.status !== 'done' ||
          candidate.worktreeCleanedAt !== undefined ||
          !candidate.worktreePath?.trim() ||
          this.now() - candidate.updatedAt < this.graceMs
        ) {
          continue
        }
        const preTerm = this.opts.herdrClient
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
        try {
          const outcome = await runSerialized(async () => {
            const latest = (
              await this.opts.store.listThreads(project.slug).catch(() => [])
            ).find((t) => t.id === candidate.id)
            if (
              latest?.status !== 'done' ||
              latest.worktreeCleanedAt !== undefined ||
              this.now() - latest.updatedAt < this.graceMs
            ) {
              return { kind: 'skip' as const, reason: 'state_changed' }
            }
            const freshTerm = this.opts.herdrClient
              .getSnapshot()
              .terminals.find((t) => t.address === latest.terminalAddress)
            if (freshTerm?.state === 'live') {
              return { kind: 'skip' as const, reason: 'terminal_active' }
            }
            return {
              kind: 'result' as const,
              res: await this.cleanupThreadWorktree(project.slug, latest.id, {
                force: false,
                deleteBranch: true,
              }),
            }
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

  async cleanupCapturedProjectWorktreesOnDelete(
    project: ProjectRecord,
    threads: readonly ProjectThreadRef[],
    opts?: {
      preStoppedAddresses?: ReadonlySet<string>
      skipTerminalStop?: boolean
    },
  ): Promise<ProjectDeleteWorktreeSummary> {
    const summary: ProjectDeleteWorktreeSummary = {
      removedWorktrees: [],
      preservedWorktrees: [],
    }
    const stoppedAddresses = opts?.skipTerminalStop
      ? new Set<string>(opts.preStoppedAddresses ?? [])
      : await stopOwnedProjectTerminals({
          mode: 'delete',
          client: this.opts.herdrClient,
          sleepPolicy: this.opts.sleepPolicy,
          capturedProject: project,
          capturedThreads: threads,
          preStoppedAddresses: opts?.preStoppedAddresses,
          onError: (cause) =>
            this.opts.onError?.(
              cause instanceof Error ? cause : new Error(String(cause)),
            ),
        })

    const excludeThreadKeys = new Set(
      threads.map((t) => `${project.slug}\0${t.id}`),
    )
    const seen = new Set<string>()
    for (const thread of threads) {
      const wt = thread.worktreePath?.trim()
      if (!wt || thread.worktreeCleanedAt !== undefined) continue
      const key = `${thread.machine ?? 'local'}\0${normalizeWorktreePath(thread.machine, wt)}`
      if (seen.has(key)) continue
      seen.add(key)
      const preserve = (reason: PreserveReason) =>
        summary.preservedWorktrees.push({
          worktreePath: wt,
          ...(thread.branch ? { branch: thread.branch } : {}),
          reason,
        })

      const check = await this.checkWorktreeForCleanup({
        machine: thread.machine,
        worktreePath: wt,
        force: false,
        excludeThreadKeys,
        excludeAddresses: stoppedAddresses,
      })
      if (check.status === 'missing') {
        await this.opts.worktreeService
          .revokeManagedWorktreeTrust({
            machine: thread.machine,
            worktreePath: wt,
          })
          .catch(() => {})
        continue
      }
      if (check.status === 'blocked') {
        preserve(check.reason)
        continue
      }
      try {
        await this.opts.worktreeService.removeWorktree({
          machine: thread.machine,
          worktreePath: wt,
          force: false,
          deleteBranch: true,
        })
        summary.removedWorktrees.push(wt)
      } catch {
        preserve('remove_failed')
      }
    }
    return summary
  }
}
