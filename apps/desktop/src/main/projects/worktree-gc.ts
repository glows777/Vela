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
import { estimateLocalDirectoryBytes } from '../storage-maintenance.ts'
import type { ProjectHerdrClient } from './launcher.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import {
  mutateProjectThreadById,
  reclaimProjectTerminalZeroPty,
  requireProject,
  requireProjectThread,
  stopOwnedProjectTerminals,
} from './thread-status.ts'

export const DEFAULT_WORKTREE_GC_GRACE_MS = 7 * 24 * 60 * 60_000
export const DEFAULT_LANDED_WORKTREE_GC_GRACE_MS = 24 * 60 * 60_000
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

type CleanableLandedWorktreeItem = {
  projectSlug: string
  threadId: string
  worktreePath: string
  branch?: string
  estimatedBytes: number
}

export type InspectCleanableLandedWorktreesResult = {
  count: number
  estimatedBytes: number
  items: CleanableLandedWorktreeItem[]
}

export type CleanupLandedWorktreesResult = {
  cleanedCount: number
  skippedCount: number
  errorCount: number
  reclaimedBytes: number
  cleaned: Array<
    Omit<CleanableLandedWorktreeItem, 'estimatedBytes'> & {
      reclaimedBytes: number
    }
  >
  skipped: Array<{ projectSlug: string; threadId: string; reason: string }>
  errors: Array<{ projectSlug: string; threadId: string; error: string }>
}

export type ProjectWorktreeGcOptions = {
  store: ProjectStore
  herdrClient: ProjectHerdrClient
  worktreeService: GitWorktreeService
  sleepPolicy?: ProjectSleepPolicy | null
  serializeCleanup?: <T>(fn: () => Promise<T>) => Promise<T>
  onRevokeThreadTokens?: (projectSlug: string, threadId: string) => void
  graceMs?: number
  landedGraceMs?: number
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

const errMsg = (e: unknown): string =>
  e instanceof Error ? e.message : String(e)

const resolveBranch = (
  thread: ProjectThreadRef,
  inspection: HerdrWorktreeInspection,
): string | undefined =>
  thread.branch?.trim() || inspection.branchName?.trim() || undefined

function isMissingWorktreeError(
  error: unknown,
  machine: string | null,
  worktreePath: string,
): boolean {
  if (!/^Worktree path does not exist:/i.test(errMsg(error))) return false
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
  private readonly landedGraceMs: number
  private readonly sweepIntervalMs: number
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | null = null
  private sweepPromise: Promise<ProjectWorktreeGcSweepResult> | null = null
  private disposed = false

  constructor(private readonly opts: ProjectWorktreeGcOptions) {
    this.graceMs = opts.graceMs ?? DEFAULT_WORKTREE_GC_GRACE_MS
    // Preserve backward compatibility when callers override `graceMs` alone.
    this.landedGraceMs =
      opts.landedGraceMs ??
      (opts.graceMs !== undefined
        ? opts.graceMs
        : DEFAULT_LANDED_WORKTREE_GC_GRACE_MS)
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
      if (await this.isWorktreeSharedOrInUse(input)) {
        return { status: 'blocked', reason: 'in_use' }
      }
    } catch (cause) {
      return {
        status: 'blocked',
        reason: 'inspect_failed',
        error: errMsg(cause),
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
        error: errMsg(cause),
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
    const findTerm = (s = this.opts.herdrClient.getSnapshot()) =>
      s.terminals.find((t) => t.address === thread.terminalAddress)
    const term = findTerm(snap)
    if (
      this.opts.sleepPolicy &&
      (term?.state === 'live' ||
        Boolean(snap.sleeping?.[thread.terminalAddress]))
    ) {
      await this.opts.sleepPolicy
        .sleepThread(slug, thread.id, { manual: true, reclaimZeroPty: true })
        .catch(() => {})
    }
    const refreshed = findTerm()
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

  private isOwningTerminalLive(thread: ProjectThreadRef): boolean {
    const term = this.opts.herdrClient
      .getSnapshot()
      .terminals.find((t) => t.address === thread.terminalAddress)
    return term?.state === 'live'
  }

  private async resolveTargetProjects(
    projectSlug?: string,
  ): Promise<ProjectRecord[]> {
    if (projectSlug !== undefined) {
      return [
        await requireProject(this.opts.store, projectSlug, {
          allowArchived: true,
        }),
      ]
    }
    return await this.opts.store.listProjects({ includeArchived: true })
  }

  async cleanupThreadWorktree(
    slug: string,
    threadId: string,
    opts?: CleanupThreadWorktreeOptions,
  ): Promise<CleanupThreadWorktreeResult> {
    return (await this.cleanupThreadWorktreeInternal(slug, threadId, opts)).res
  }

  private checkThreadWorktree(
    projectSlug: string,
    thread: ProjectThreadRef,
    worktreePath: string,
    force: boolean,
  ): Promise<WorktreeCheckResult> {
    return this.checkWorktreeForCleanup({
      machine: thread.machine,
      worktreePath,
      force,
      excludeThreadKeys: new Set([`${projectSlug}\0${thread.id}`]),
      excludeAddresses: new Set([thread.terminalAddress]),
    })
  }

  private async cleanupThreadWorktreeInternal(
    slug: string,
    threadId: string,
    opts?: CleanupThreadWorktreeOptions & {
      allowLanded?: boolean
      allowMissing?: boolean
      missingError?: string
      measureBytes?: boolean
    },
  ): Promise<{
    res: CleanupThreadWorktreeResult
    reclaimedBytes: number
    branch?: string
  }> {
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
    ) => ({
      res: {
        cleaned: false as const,
        projectSlug: project.slug,
        thread,
        reason,
        ...extra,
      },
      reclaimedBytes: 0,
    })

    const worktreePath = thread.worktreePath?.trim()
    if (!worktreePath) return fail('no_worktree')
    const force = opts?.force === true
    if (thread.status !== 'done' && !force) return fail('thread_not_done')

    const check = await this.checkThreadWorktree(
      project.slug,
      thread,
      worktreePath,
      force,
    )
    if (check.status === 'blocked') {
      return fail(check.reason, {
        ...(check.inspection ? { inspection: check.inspection } : {}),
        ...(check.error ? { error: check.error } : {}),
      })
    }
    if (check.status === 'missing' && opts?.allowMissing === false) {
      return fail('inspect_failed', {
        error: opts.missingError ?? 'grace_period',
      })
    }
    if (check.status === 'ready' && opts?.allowLanded === false) {
      return fail('inspect_failed', { error: 'grace_period' })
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

    let alreadyMissing = false
    let branchDeleted = false
    let deletedBranch: string | null = null
    let reclaimedBytes = 0
    let branch: string | undefined
    if (check.status === 'missing') {
      alreadyMissing = true
      await this.opts.worktreeService
        .revokeManagedWorktreeTrust({ machine: thread.machine, worktreePath })
        .catch(() => {})
    } else {
      branch = resolveBranch(thread, check.inspection)
      if (opts?.measureBytes && thread.machine === null) {
        reclaimedBytes = await estimateLocalDirectoryBytes(worktreePath)
      }
      try {
        const removed = await this.opts.worktreeService.removeWorktree({
          machine: thread.machine,
          worktreePath,
          force,
          deleteBranch: opts?.deleteBranch ?? true,
        })
        branchDeleted = removed.branchDeleted
        deletedBranch = removed.deletedBranch
      } catch (cause) {
        return fail('remove_failed', {
          inspection: check.inspection,
          error: errMsg(cause),
        })
      }
    }

    const updated = await this.stampWorktreeCleaned(
      project.slug,
      thread.id,
      force,
    )
    this.opts.onEvent?.({
      type: 'thread_worktree_cleaned',
      projectSlug: project.slug,
      thread: updated,
      branchDeleted,
      alreadyMissing,
    })
    return {
      res: {
        cleaned: true,
        projectSlug: project.slug,
        thread: updated,
        worktreePath,
        alreadyMissing,
        branchDeleted,
        deletedBranch,
      },
      reclaimedBytes,
      ...(branch ? { branch } : {}),
    }
  }

  private async listDoneUncleanedThreads(
    projectSlug?: string,
  ): Promise<Array<{ projectSlug: string; thread: ProjectThreadRef }>> {
    const out: Array<{ projectSlug: string; thread: ProjectThreadRef }> = []
    for (const project of await this.resolveTargetProjects(projectSlug)) {
      if (this.disposed) break
      const threads = await this.opts.store
        .listThreads(project.slug)
        .catch(() => [])
      for (const thread of threads) {
        if (
          thread.status === 'done' &&
          thread.worktreeCleanedAt === undefined &&
          thread.worktreePath?.trim()
        ) {
          out.push({ projectSlug: project.slug, thread })
        }
      }
    }
    return out
  }

  async inspectCleanableLandedWorktrees(
    projectSlug?: string,
  ): Promise<InspectCleanableLandedWorktreesResult> {
    const items: CleanableLandedWorktreeItem[] = []
    let estimatedBytes = 0
    if (this.disposed) return { count: 0, estimatedBytes: 0, items }

    for (const {
      projectSlug: slug,
      thread,
    } of await this.listDoneUncleanedThreads(projectSlug)) {
      if (this.disposed) break
      if (this.isOwningTerminalLive(thread)) continue
      const worktreePath = thread.worktreePath!.trim()
      const check = await this.checkThreadWorktree(
        slug,
        thread,
        worktreePath,
        false,
      )
      if (check.status !== 'ready') continue
      const bytes =
        thread.machine === null
          ? await estimateLocalDirectoryBytes(worktreePath)
          : 0
      const branch = resolveBranch(thread, check.inspection)
      items.push({
        projectSlug: slug,
        threadId: thread.id,
        worktreePath,
        ...(branch ? { branch } : {}),
        estimatedBytes: bytes,
      })
      estimatedBytes += bytes
    }
    return { count: items.length, estimatedBytes, items }
  }

  private async runSerializedCandidatePass(opts: {
    mode: 'sweep' | 'landed_batch'
    projectSlug?: string
  }): Promise<{
    inspected: number
    reclaimedBytes: number
    cleaned: CleanupLandedWorktreesResult['cleaned']
    skipped: CleanupLandedWorktreesResult['skipped']
    errors: CleanupLandedWorktreesResult['errors']
  }> {
    const cleaned: CleanupLandedWorktreesResult['cleaned'] = []
    const skipped: CleanupLandedWorktreesResult['skipped'] = []
    const errors: CleanupLandedWorktreesResult['errors'] = []
    let inspected = 0
    let reclaimedBytes = 0
    if (this.disposed) {
      return { inspected, reclaimedBytes, cleaned, skipped, errors }
    }

    const isSweep = opts.mode === 'sweep'
    const minGraceMs = isSweep ? Math.min(this.graceMs, this.landedGraceMs) : 0
    const liveReason = isSweep ? 'terminal_active' : 'in_use'
    const runSerialized = this.opts.serializeCleanup ?? ((fn) => fn())

    for (const {
      projectSlug: slug,
      thread: candidate,
    } of await this.listDoneUncleanedThreads(opts.projectSlug)) {
      if (this.disposed) break
      const ref = { projectSlug: slug, threadId: candidate.id }
      if (isSweep && this.now() - candidate.updatedAt < minGraceMs) continue
      if (isSweep && this.isOwningTerminalLive(candidate)) {
        skipped.push({ ...ref, reason: liveReason })
        continue
      }
      inspected += 1
      try {
        await runSerialized(async () => {
          const latest = (
            await this.opts.store.listThreads(slug).catch(() => [])
          ).find((t) => t.id === candidate.id)
          const ageMs = latest ? this.now() - latest.updatedAt : -1
          if (
            latest?.status !== 'done' ||
            latest.worktreeCleanedAt !== undefined ||
            !latest.worktreePath?.trim() ||
            (isSweep && ageMs < minGraceMs)
          ) {
            skipped.push({ ...ref, reason: 'state_changed' })
            return
          }
          if (this.isOwningTerminalLive(latest)) {
            skipped.push({ ...ref, reason: liveReason })
            return
          }
          const {
            res,
            reclaimedBytes: bytes,
            branch,
          } = await this.cleanupThreadWorktreeInternal(slug, latest.id, {
            force: false,
            deleteBranch: true,
            allowLanded: isSweep ? ageMs >= this.landedGraceMs : true,
            allowMissing: isSweep ? ageMs >= this.graceMs : false,
            missingError: isSweep ? 'grace_period' : 'already_missing',
            measureBytes: !isSweep,
          })
          if (res.cleaned) {
            cleaned.push({
              ...ref,
              worktreePath: res.worktreePath,
              ...(branch ? { branch } : {}),
              reclaimedBytes: bytes,
            })
            reclaimedBytes += bytes
          } else if (!isSweep && res.reason === 'remove_failed') {
            errors.push({ ...ref, error: res.error ?? 'remove_failed' })
          } else {
            const reason =
              res.error === 'grace_period' || res.error === 'already_missing'
                ? res.error
                : res.reason
            skipped.push({ ...ref, reason })
          }
        })
      } catch (cause) {
        errors.push({ ...ref, error: errMsg(cause) })
      }
    }
    return { inspected, reclaimedBytes, cleaned, skipped, errors }
  }

  async cleanupLandedWorktrees(
    projectSlug?: string,
  ): Promise<CleanupLandedWorktreesResult> {
    const pass = await this.runSerializedCandidatePass({
      mode: 'landed_batch',
      projectSlug,
    })
    return {
      cleanedCount: pass.cleaned.length,
      skippedCount: pass.skipped.length,
      errorCount: pass.errors.length,
      reclaimedBytes: pass.reclaimedBytes,
      cleaned: pass.cleaned,
      skipped: pass.skipped,
      errors: pass.errors,
    }
  }

  sweepCleanableWorktrees(): Promise<ProjectWorktreeGcSweepResult> {
    if (this.sweepPromise) return this.sweepPromise
    const run = this.runSerializedCandidatePass({ mode: 'sweep' })
      .then((pass) => ({
        inspected: pass.inspected,
        cleaned: pass.cleaned.map(
          ({ projectSlug, threadId, worktreePath }) => ({
            projectSlug,
            threadId,
            worktreePath,
          }),
        ),
        skipped: pass.skipped,
        errors: pass.errors,
      }))
      .finally(() => {
        if (this.sweepPromise === run) this.sweepPromise = null
      })
    this.sweepPromise = run
    return run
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
