/**
 * Shared client controller for Projects v3 Overview maintenance actions:
 * - Conditional Landed Worktree batch inspection & cleanup (threshold `>= 3`)
 * - `Flush Memory & Compact` action shared across Topbar `⋯` menu and `⌘K`
 *   Command Palette with synchronous busy guards and non-layout-shifting status
 *   feedback.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import {
  createTranslator,
  type TranslateFn,
} from '../../shared/i18n/translate.ts'
import type {
  ProjectPresenceView,
  ProjectThreadRef,
} from '../../shared/projects.ts'
import type {
  ProjectCleanupLandedWorktreesResult,
  ProjectFlushCoordinatorAction,
  ProjectFlushMemoryCompactResult,
  ProjectInspectCleanableLandedWorktreesResult,
} from '../../shared/projects-bridge.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import { errorMessage } from '../errors.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import {
  reportProjectPresenceView,
  setProjectMainMessagesDraft,
} from './project-messages-store.ts'
import {
  cleanupLandedWorktrees,
  flushProjectMemoryAndCompact,
  inspectCleanableLandedWorktrees,
} from './projects-actions.ts'
import { formatLibraryBytes } from './projects-resources-actions.ts'
import type { ProjectThreadWorktreeMeta } from './projects-worktree-meta.ts'

export const LANDED_WORKTREE_BANNER_THRESHOLD = 3

export type LandedWorktreeCleanupFeedback = {
  kind: 'ok' | 'warn' | 'error'
  summary: string
  detail?: string
}

export type ProjectFlushMemoryNotice = {
  kind: 'ok' | 'error'
  message: string
}

type FlushStoreSnapshot = {
  busyByKey: Readonly<Record<ProjectKey, boolean>>
  noticeByKey: Readonly<Record<ProjectKey, ProjectFlushMemoryNotice>>
}

const dismissedBannerKeys = new Set<ProjectKey>()
const inFlightFlushKeys = new Set<ProjectKey>()
const flushListeners = new Set<() => void>()
let flushState: FlushStoreSnapshot = { busyByKey: {}, noticeByKey: {} }

function emitFlushState(next: FlushStoreSnapshot): void {
  flushState = next
  for (const listener of flushListeners) listener()
}

export function formatReclaimedBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  }
  return formatLibraryBytes(bytes)
}

function formatCoordinatorActionLabel(
  action: ProjectFlushCoordinatorAction,
  t: TranslateFn,
): string {
  switch (action) {
    case 'notified':
      return t('projects.flushMemory.actionNotified')
    case 'queued':
      return t('projects.flushMemory.actionQueued')
    case 'skipped_blocked':
      return t('projects.flushMemory.actionSkippedBlocked')
    case 'skipped_paused':
      return t('projects.flushMemory.actionSkippedPaused')
    case 'skipped_offline':
      return t('projects.flushMemory.actionSkippedOffline')
    case 'skipped':
      return t('projects.flushMemory.actionSkipped')
  }
}

function formatFlushMemoryResultMessage(
  result: ProjectFlushMemoryCompactResult,
  t: TranslateFn,
): string {
  const parts = [
    t('projects.flushMemory.compactedLines', {
      count: result.dreamReport.indexLines,
    }),
  ]
  if (result.dreamReport.mergedGroupCount > 0) {
    parts.push(
      t('projects.flushMemory.mergedGroups', {
        count: result.dreamReport.mergedGroupCount,
      }),
    )
  }
  parts.push(formatCoordinatorActionLabel(result.coordinatorAction, t))
  return parts.join(' · ')
}

function formatCleanupLandedFeedback(
  result: ProjectCleanupLandedWorktreesResult,
  t: TranslateFn,
): LandedWorktreeCleanupFeedback {
  const size = formatReclaimedBytes(result.reclaimedBytes)
  const parts: string[] = []
  if (result.cleanedCount > 0) {
    parts.push(
      size
        ? t('projects.cleanupBanner.cleanedWithSize', {
            count: result.cleanedCount,
            size,
          })
        : t('projects.cleanupBanner.cleanedSummary', {
            count: result.cleanedCount,
          }),
    )
  } else {
    parts.push(t('projects.cleanupBanner.nothingCleaned'))
  }
  if (result.skippedCount > 0) {
    parts.push(
      t('projects.cleanupBanner.skippedCount', { count: result.skippedCount }),
    )
  }
  if (result.errorCount > 0) {
    parts.push(
      t('projects.cleanupBanner.errorCount', { count: result.errorCount }),
    )
  }

  const detailItems: string[] = [
    ...result.errors.map((e) => `${e.threadId}: ${e.error}`),
    ...result.skipped.map((s) => `${s.threadId} (${s.reason})`),
  ]
  const kind: LandedWorktreeCleanupFeedback['kind'] =
    result.errorCount > 0
      ? 'error'
      : result.skippedCount > 0 || result.cleanedCount === 0
        ? 'warn'
        : 'ok'
  return {
    kind,
    summary: parts.join(' · '),
    ...(detailItems.length > 0 ? { detail: detailItems.join(' · ') } : {}),
  }
}

/** Triggers `Flush Memory & Compact` for `projectKey` with synchronous busy lock. */
export async function runProjectFlushMemoryAndCompact(
  projectKey: ProjectKey,
): Promise<ProjectFlushMemoryCompactResult | null> {
  if (inFlightFlushKeys.has(projectKey)) return null
  inFlightFlushKeys.add(projectKey)
  const nextNotice = { ...flushState.noticeByKey }
  delete nextNotice[projectKey]
  emitFlushState({
    busyByKey: { ...flushState.busyByKey, [projectKey]: true },
    noticeByKey: nextNotice,
  })
  const t = createTranslator(getLocaleState().locale)
  try {
    const res = await flushProjectMemoryAndCompact(projectKey)
    emitFlushState({
      busyByKey: { ...flushState.busyByKey, [projectKey]: false },
      noticeByKey: {
        ...flushState.noticeByKey,
        [projectKey]: {
          kind: 'ok',
          message: formatFlushMemoryResultMessage(res, t),
        },
      },
    })
    return res
  } catch (cause) {
    emitFlushState({
      busyByKey: { ...flushState.busyByKey, [projectKey]: false },
      noticeByKey: {
        ...flushState.noticeByKey,
        [projectKey]: { kind: 'error', message: errorMessage(cause) },
      },
    })
    return null
  } finally {
    inFlightFlushKeys.delete(projectKey)
  }
}

function dismissProjectFlushNotice(projectKey: ProjectKey): void {
  if (!(projectKey in flushState.noticeByKey)) return
  const nextNotice = { ...flushState.noticeByKey }
  delete nextNotice[projectKey]
  emitFlushState({ ...flushState, noticeByKey: nextNotice })
}

export type ProjectWorktreeCleanupBannerState = {
  cleanable: ProjectInspectCleanableLandedWorktreesResult | null
  dismissed: boolean
  busy: boolean
  disabled: boolean
  feedback: LandedWorktreeCleanupFeedback | null
  onCleanup: () => void
  onDismissBanner: () => void
  onDismissFeedback: () => void
}

export function useProjectMaintenance(params: {
  projectKey: ProjectKey
  threads: readonly ProjectThreadRef[]
  terminalsByAddress?: ReadonlyMap<string, HerdrTerminal>
  worktreeMetaById?: ReadonlyMap<string, ProjectThreadWorktreeMeta>
  detailLoadedAt?: number
  isRemoteOffline: boolean
}) {
  const {
    projectKey,
    threads,
    terminalsByAddress,
    worktreeMetaById,
    detailLoadedAt = 0,
    isRemoteOffline,
  } = params
  const { t } = useI18n()
  const [cleanable, setCleanable] =
    useState<ProjectInspectCleanableLandedWorktreesResult | null>(null)
  const [dismissed, setDismissed] = useState(() =>
    dismissedBannerKeys.has(projectKey),
  )
  const [cleanupBusy, setCleanupBusy] = useState(false)
  const [cleanupFeedback, setCleanupFeedback] =
    useState<LandedWorktreeCleanupFeedback | null>(null)
  const [flushTick, setFlushTick] = useState(0)
  const cleanupBusyRef = useRef(false)
  const inspectSeqRef = useRef(0)
  const trackedKeyRef = useRef(projectKey)

  useEffect(() => {
    const onChange = () => setFlushTick((n) => n + 1)
    flushListeners.add(onChange)
    return () => {
      flushListeners.delete(onChange)
    }
  }, [])

  if (trackedKeyRef.current !== projectKey) {
    trackedKeyRef.current = projectKey
    setCleanable(null)
    setDismissed(dismissedBannerKeys.has(projectKey))
    setCleanupFeedback(null)
    setCleanupBusy(false)
    cleanupBusyRef.current = false
  }

  const doneUncleanedSig = useMemo(() => {
    const entries = threads
      .filter(
        (th) =>
          th.status === 'done' &&
          Boolean(th.worktreePath?.trim()) &&
          th.worktreeCleanedAt === undefined,
      )
      .map((th) => {
        const term = terminalsByAddress?.get(th.terminalAddress)
        const termState = term?.state ?? 'none'
        const prState = worktreeMetaById?.get(th.id)?.pr?.state ?? ''
        return `${th.id}:${th.updatedAt}:${termState}:${prState}`
      })
      .sort()
    return `${entries.length}|${detailLoadedAt}|${entries.join(',')}`
  }, [threads, terminalsByAddress, worktreeMetaById, detailLoadedAt])

  const doneUncleanedCount = Number(doneUncleanedSig.split('|', 1)[0] ?? 0)

  const refreshCleanable = useCallback(async () => {
    const seq = ++inspectSeqRef.current
    if (
      isRemoteOffline ||
      doneUncleanedCount < LANDED_WORKTREE_BANNER_THRESHOLD
    ) {
      setCleanable(null)
      return
    }
    try {
      const inspected = await inspectCleanableLandedWorktrees(projectKey)
      if (
        inspectSeqRef.current !== seq ||
        trackedKeyRef.current !== projectKey
      ) {
        return
      }
      setCleanable(inspected)
    } catch {
      if (
        inspectSeqRef.current === seq &&
        trackedKeyRef.current === projectKey
      ) {
        setCleanable(null)
      }
    }
  }, [projectKey, isRemoteOffline, doneUncleanedCount])

  useEffect(() => {
    if (!doneUncleanedSig) return
    void refreshCleanable()
  }, [doneUncleanedSig, refreshCleanable])

  const handleCleanupLanded = useCallback(() => {
    if (cleanupBusyRef.current || isRemoteOffline) return
    cleanupBusyRef.current = true
    setCleanupBusy(true)
    setCleanupFeedback(null)
    const targetKey = projectKey
    void (async () => {
      try {
        const res = await cleanupLandedWorktrees(targetKey)
        if (trackedKeyRef.current !== targetKey) return
        setCleanupFeedback(formatCleanupLandedFeedback(res, t))
        const seq = ++inspectSeqRef.current
        const refreshed = await inspectCleanableLandedWorktrees(
          targetKey,
        ).catch(() => null)
        if (
          trackedKeyRef.current === targetKey &&
          inspectSeqRef.current === seq
        ) {
          setCleanable(refreshed)
        }
      } catch (cause) {
        if (trackedKeyRef.current === targetKey) {
          setCleanupFeedback({
            kind: 'error',
            summary: errorMessage(cause),
          })
        }
      } finally {
        cleanupBusyRef.current = false
        if (trackedKeyRef.current === targetKey) {
          setCleanupBusy(false)
        }
      }
    })()
  }, [projectKey, isRemoteOffline, t])

  const handleDismissBanner = useCallback(() => {
    dismissedBannerKeys.add(projectKey)
    setDismissed(true)
  }, [projectKey])

  const handleDismissFeedback = useCallback(() => {
    setCleanupFeedback(null)
  }, [])

  void flushTick
  const flushBusy = Boolean(flushState.busyByKey[projectKey])
  const flushNotice = flushState.noticeByKey[projectKey] ?? null

  const worktreeBanner: ProjectWorktreeCleanupBannerState = {
    cleanable,
    dismissed,
    busy: cleanupBusy,
    disabled: isRemoteOffline,
    feedback: cleanupFeedback,
    onCleanup: handleCleanupLanded,
    onDismissBanner: handleDismissBanner,
    onDismissFeedback: handleDismissFeedback,
  }

  return {
    worktreeBanner,
    flushBusy,
    flushNotice,
    onFlushMemoryAndCompact: () => {
      if (isRemoteOffline) return
      void runProjectFlushMemoryAndCompact(projectKey)
    },
    onDismissFlushNotice: () => dismissProjectFlushNotice(projectKey),
  }
}

export function useProjectWorkspacePresence(params: {
  projectKey: ProjectKey
  isRemote: boolean
  isRemoteOffline: boolean
  remoteHostState: string | undefined
  mainTerminalAddress: string | null
  overviewOpen: boolean
  activeThreadId: string | null
  fullscreenThreadId: string | null
  hasMainDraft: boolean
}): void {
  const {
    projectKey,
    isRemote,
    isRemoteOffline,
    remoteHostState,
    mainTerminalAddress,
    overviewOpen,
    activeThreadId,
    fullscreenThreadId,
    hasMainDraft,
  } = params
  const [windowFocused, setWindowFocused] = useState(() =>
    typeof document === 'undefined'
      ? true
      : document.visibilityState !== 'hidden',
  )
  const prevRemoteHostStateRef = useRef<string | undefined>(remoteHostState)

  const presenceThreadId =
    fullscreenThreadId ?? (overviewOpen ? activeThreadId : null)
  const presenceView: ProjectPresenceView = presenceThreadId
    ? 'thread'
    : 'channel'
  const effectiveMainDraft =
    windowFocused && !fullscreenThreadId && hasMainDraft

  useEffect(() => {
    setProjectMainMessagesDraft(
      projectKey,
      mainTerminalAddress,
      effectiveMainDraft,
    )
    return () => setProjectMainMessagesDraft(projectKey, null, false)
  }, [projectKey, mainTerminalAddress, effectiveMainDraft])

  useEffect(() => {
    const prevRemoteState = prevRemoteHostStateRef.current
    prevRemoteHostStateRef.current = remoteHostState
    if (isRemoteOffline) return
    const justConnected =
      isRemote &&
      remoteHostState === 'connected' &&
      prevRemoteState !== 'connected'
    reportProjectPresenceView(
      projectKey,
      {
        view: windowFocused ? presenceView : 'none',
        threadId: windowFocused ? presenceThreadId : null,
        hasMainDraft: effectiveMainDraft,
      },
      justConnected ? { force: true } : undefined,
    )
  }, [
    projectKey,
    isRemote,
    isRemoteOffline,
    remoteHostState,
    windowFocused,
    presenceView,
    presenceThreadId,
    effectiveMainDraft,
  ])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onFocusReturn = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        setWindowFocused(false)
        return
      }
      setWindowFocused(true)
      reportProjectPresenceView(
        projectKey,
        {
          view: presenceView,
          threadId: presenceThreadId,
          hasMainDraft: !fullscreenThreadId && hasMainDraft,
        },
        { force: true },
      )
    }
    const onBlur = () => setWindowFocused(false)
    window.addEventListener('focus', onFocusReturn)
    window.addEventListener('blur', onBlur)
    document?.addEventListener('visibilitychange', onFocusReturn)
    return () => {
      window.removeEventListener('focus', onFocusReturn)
      window.removeEventListener('blur', onBlur)
      document?.removeEventListener('visibilitychange', onFocusReturn)
    }
  }, [
    projectKey,
    presenceView,
    presenceThreadId,
    fullscreenThreadId,
    hasMainDraft,
  ])

  useEffect(
    () => () => {
      setProjectMainMessagesDraft(projectKey, null, false)
      reportProjectPresenceView(projectKey, {
        view: 'none',
        threadId: null,
        hasMainDraft: false,
      })
    },
    [projectKey],
  )
}
