/**
 * Route- and drawer-gated `inspectWorktree` hook + Mono status strip for
 * `HerdrChatDrawer`. Stops cleanly with zero background timers when the drawer
 * closes or the user navigates away from the Herdr agent route (PM-463).
 */

import { Check, GitBranch } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { HerdrWorktreeInspection } from '../../shared/herdr-worktree.ts'
import { useI18n } from '../i18n.tsx'
import { getHerdrBridge } from './herdr-store.ts'
import { recordWorktreeKnowledge } from './worktree-history.ts'

export function useHerdrWorktreeInspection({
  enabled,
  machine,
  cwd,
  diffRevision,
  refreshSeq,
}: {
  enabled: boolean
  machine: string | null
  cwd: string
  diffRevision: string
  refreshSeq: number
}): HerdrWorktreeInspection | null {
  const [inspection, setInspection] = useState<HerdrWorktreeInspection | null>(
    null,
  )
  const seqRef = useRef(0)
  const targetKey = `${machine ?? ''}::${cwd.trim()}`
  const prevKeyRef = useRef(targetKey)

  if (prevKeyRef.current !== targetKey) {
    prevKeyRef.current = targetKey
    setInspection(null)
  }

  useEffect(() => {
    void diffRevision
    void refreshSeq
    const seq = ++seqRef.current
    const trimmedCwd = cwd.trim()
    if (!enabled || !trimmedCwd) {
      return () => {
        seqRef.current += 1
      }
    }
    const inspect = getHerdrBridge()?.inspectWorktree
    if (!inspect) return

    let active = true
    void inspect({ machine, worktreePath: trimmedCwd }).then(
      (result) => {
        if (!active || seqRef.current !== seq) return
        recordWorktreeKnowledge(machine, trimmedCwd, result.isWorktree)
        setInspection(result)
      },
      () => {
        if (!active || seqRef.current !== seq) return
        setInspection(null)
      },
    )
    return () => {
      active = false
      seqRef.current += 1
    }
  }, [enabled, machine, cwd, diffRevision, refreshSeq])

  return inspection
}

export function HerdrDrawerWorktreeStrip({
  inspection,
}: {
  inspection: HerdrWorktreeInspection | null
}) {
  const { t } = useI18n()
  if (!inspection?.isWorktree) return null

  const branchLabel =
    inspection.branchName || t('herdr.worktree.drawer.detached')
  const baseRef =
    inspection.landedState.baseRef || inspection.defaultBranch || 'main'
  const tooltipParts = [
    inspection.worktreePath,
    inspection.landed
      ? t('herdr.worktree.drawer.landedTitle', { baseRef })
      : undefined,
    ...inspection.warnings,
  ].filter(Boolean)

  return (
    <section
      className="flex flex-none items-center justify-between gap-2 border-b border-b-hairline bg-canvas px-3.5 py-1.5 text-[11px] select-none"
      data-herdr-drawer-worktree="true"
      data-worktree-landed={inspection.landed ? 'true' : 'false'}
      aria-label={t('herdr.worktree.drawer.aria')}
      title={tooltipParts.join('\n')}
    >
      <span className="inline-flex min-w-0 items-center gap-1.5 text-muted">
        <GitBranch size={11.5} className="flex-none" aria-hidden="true" />
        <span className="min-w-0 truncate font-mono text-ink">
          {branchLabel}
        </span>
      </span>

      <span className="inline-flex flex-none items-center gap-1.5 tabular-nums">
        {inspection.dirtyCount > 0 ? (
          <span
            className="inline-flex items-center gap-1 rounded-[var(--vela-radius-pill)] bg-accent-soft px-1.5 py-[1px] font-mono text-[10.5px] font-medium text-accent-ink"
            data-worktree-dirty={inspection.dirtyCount}
          >
            {t('herdr.worktree.drawer.dirty', { count: inspection.dirtyCount })}
          </span>
        ) : null}

        {inspection.unpushedCount > 0 ? (
          <span
            className="inline-flex items-center rounded-[var(--vela-radius-pill)] bg-fill-quiet px-1.5 py-[1px] font-mono text-[10.5px] text-muted"
            data-worktree-unpushed={inspection.unpushedCount}
          >
            {t('herdr.worktree.drawer.unpushed', {
              count: inspection.unpushedCount,
            })}
          </span>
        ) : null}

        {inspection.landed ? (
          <span
            className="inline-flex items-center gap-1 rounded-[var(--vela-radius-pill)] bg-live-soft px-1.5 py-[1px] text-[10.5px] font-medium text-done"
            data-worktree-status="landed"
          >
            <Check size={10.5} strokeWidth={2.5} aria-hidden="true" />
            <span>{t('herdr.worktree.drawer.landed')}</span>
          </span>
        ) : inspection.dirtyCount === 0 &&
          inspection.unpushedCount === 0 &&
          inspection.aheadOfDefaultCount > 0 ? (
          <span
            className="inline-flex items-center rounded-[var(--vela-radius-pill)] bg-fill-quiet px-1.5 py-[1px] font-mono text-[10.5px] text-muted"
            data-worktree-status="unmerged"
          >
            {t('herdr.worktree.drawer.ahead', {
              count: inspection.aheadOfDefaultCount,
            })}
          </span>
        ) : null}
      </span>
    </section>
  )
}
