/**
 * Worktree inspection and GitHub PR/CI metadata hooks for Vela Projects
 * (thread PR badges + Delete project dirty/unmerged safety check).
 */

import { useEffect, useMemo, useState } from 'react'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import type {
  HerdrWorktreeInspection,
  HerdrWorktreePrInfo,
} from '../../shared/herdr-worktree.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import { getHerdrBridge } from '../conversation-chrome/bridge.ts'
import { shouldQueryPrForInspection } from '../conversation-chrome/helpers.ts'
import { errorMessage } from '../errors.ts'

export type ProjectWorktreeDeleteCheck = {
  thread: ProjectThreadRef
  inspection: HerdrWorktreeInspection | null
  error?: string
}

export type ProjectThreadWorktreeMeta = {
  isGitRepo: boolean
  isWorktree: boolean
  branchName: string | null
  defaultBranch: string | null
  dirty: boolean
  dirtyCount: number
  unpushedCount: number
  landed: boolean
  pr: HerdrWorktreePrInfo | null
}

/**
 * Inspects all worktrees belonging to a project prior to deletion so dirty
 * files, unmerged branches, or inspection failures are surfaced explicitly in
 * the confirmation dialog.
 */
export async function inspectProjectWorktreesForDelete(
  threads: readonly ProjectThreadRef[],
): Promise<ProjectWorktreeDeleteCheck[]> {
  const inspectWorktree = getHerdrBridge()?.inspectWorktree
  const seen = new Set<string>()
  const targets: ProjectThreadRef[] = []
  for (const t of threads) {
    const wt = t.worktreePath?.trim()
    if (!wt || t.worktreeCleanedAt) continue
    const key = `${t.machine ?? 'local'}\0${wt.replace(/[\\/]+$/, '')}`
    if (seen.has(key)) continue
    seen.add(key)
    targets.push(t)
  }
  if (targets.length === 0) return []
  if (!inspectWorktree) {
    return targets.map((thread) => ({
      thread,
      inspection: null,
      error: 'Worktree inspection unavailable.',
    }))
  }
  return Promise.all(
    targets.map(async (thread) => {
      try {
        const inspection = await inspectWorktree({
          machine: thread.machine,
          worktreePath: thread.worktreePath!,
        })
        return { thread, inspection }
      } catch (cause) {
        return { thread, inspection: null, error: errorMessage(cause) }
      }
    }),
  )
}

/**
 * Fetches bounded worktree & PR/CI metadata for project threads so the Overview
 * rail displays real `⑂ #N` PR badges + CI dots cleanly.
 */
export function useProjectThreadsWorktreeMeta(
  threads: readonly ProjectThreadRef[],
  herdrSnapshot?: HerdrSnapshot,
  isRemoteProject = false,
): ReadonlyMap<string, ProjectThreadWorktreeMeta> {
  const [metaById, setMetaById] = useState<
    ReadonlyMap<string, ProjectThreadWorktreeMeta>
  >(() => new Map())
  const targetKey = useMemo(
    () =>
      threads
        .map(
          (t) =>
            `${t.id}:${t.machine ?? ''}:${t.worktreePath ?? t.cwd ?? ''}:${t.branch ?? ''}:${t.status}:${t.worktreeCleanedAt ?? ''}`,
        )
        .join('|'),
    [threads],
  )
  const connected = herdrSnapshot?.connection === 'connected'

  useEffect(() => {
    void targetKey
    // Remote host project worktrees live on the remote host's filesystem,
    // never on local `herdr.inspectWorktree`.
    if (isRemoteProject) {
      setMetaById((prev) => (prev.size === 0 ? prev : new Map()))
      return
    }
    if (!connected || threads.length === 0) return
    const bridge = getHerdrBridge()
    const inspectWorktree = bridge?.inspectWorktree
    const getPrStatus = bridge?.getWorktreePrStatus
    if (!inspectWorktree && !getPrStatus) return

    let cancelled = false
    const run = async () => {
      const next = new Map<string, ProjectThreadWorktreeMeta>()
      for (const thread of threads) {
        if (cancelled) return
        if (thread.worktreeCleanedAt) continue
        const path = (thread.worktreePath || thread.cwd || '').trim()
        if (!path) continue
        try {
          const inspection = inspectWorktree
            ? await inspectWorktree({
                machine: thread.machine,
                worktreePath: path,
              })
            : null
          if (cancelled) return
          let pr: HerdrWorktreePrInfo | null = null
          if (
            getPrStatus &&
            (!inspection || shouldQueryPrForInspection(inspection))
          ) {
            try {
              const prRes = await getPrStatus({
                machine: thread.machine,
                repoPath: inspection?.worktreePath || path,
                ...(inspection?.branchName || thread.branch
                  ? { branch: inspection?.branchName ?? thread.branch }
                  : {}),
              })
              if (!cancelled && prRes.available) pr = prRes.pr
            } catch {
              // Keep worktree inspection even if gh pr lookup is unavailable.
            }
          }
          if (cancelled) return
          next.set(thread.id, {
            isGitRepo: inspection?.isGitRepo ?? Boolean(pr),
            isWorktree: inspection?.isWorktree ?? Boolean(thread.worktreePath),
            branchName:
              inspection?.branchName ??
              thread.branch ??
              pr?.headRefName ??
              null,
            defaultBranch:
              inspection?.landedState.baseRef ??
              inspection?.defaultBranch ??
              thread.baseRef ??
              null,
            dirty: inspection?.dirty ?? false,
            dirtyCount: inspection?.dirtyCount ?? 0,
            unpushedCount: inspection?.unpushedCount ?? 0,
            landed: inspection?.landed ?? false,
            pr,
          })
        } catch {
          // Skip unreachable paths quietly.
        }
      }
      if (!cancelled) setMetaById(next)
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [connected, targetKey, threads, isRemoteProject])

  return metaById
}
