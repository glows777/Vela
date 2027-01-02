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
import { getLocaleState } from '../i18n.tsx'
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
import { onProjectKeyDeleted } from './projects-store.ts'
import type { ProjectThreadWorktreeMeta } from './projects-worktree-meta.ts'

export const LANDED_WORKTREE_BANNER_THRESHOLD = 3

type LandedWorktreeCleanupFeedback = {
  kind: 'ok' | 'warn' | 'error'
  summary: string
  detail?: string
}

export type ProjectFlushMemoryNotice = {
  kind: 'ok' | 'error'
  message: string
}

type MaintenanceStoreSnapshot = {
  flushBusyByKey: Readonly<Record<ProjectKey, boolean>>
  flushNoticeByKey: Readonly<Record<ProjectKey, ProjectFlushMemoryNotice>>
  cleanupBusyByKey: Readonly<Record<ProjectKey, boolean>>
  cleanupFeedbackByKey: Readonly<
    Record<ProjectKey, LandedWorktreeCleanupFeedback>
  >
  cleanupVersionByKey: Readonly<Record<ProjectKey, number>>
  dismissedBannerByKey: Readonly<Record<ProjectKey, boolean>>
}

const inFlightFlushKeys = new Set<ProjectKey>()
const inFlightCleanupKeys = new Set<ProjectKey>()
const keyGeneration = new Map<ProjectKey, number>()
const maintenanceListeners = new Set<() => void>()
let maintenanceState: MaintenanceStoreSnapshot = {
  flushBusyByKey: {},
  flushNoticeByKey: {},
  cleanupBusyByKey: {},
  cleanupFeedbackByKey: {},
  cleanupVersionByKey: {},
  dismissedBannerByKey: {},
}

function emitMaintenanceState(next: MaintenanceStoreSnapshot): void {
  maintenanceState = next
  for (const listener of maintenanceListeners) listener()
}

function omitKey<T>(
  record: Readonly<Record<ProjectKey, T>>,
  key: ProjectKey,
): Readonly<Record<ProjectKey, T>> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

function clearProjectMaintenanceState(projectKey: ProjectKey): void {
  keyGeneration.set(projectKey, (keyGeneration.get(projectKey) ?? 0) + 1)
  inFlightFlushKeys.delete(projectKey)
  inFlightCleanupKeys.delete(projectKey)
  const next: MaintenanceStoreSnapshot = {
    flushBusyByKey: omitKey(maintenanceState.flushBusyByKey, projectKey),
    flushNoticeByKey: omitKey(maintenanceState.flushNoticeByKey, projectKey),
    cleanupBusyByKey: omitKey(maintenanceState.cleanupBusyByKey, projectKey),
    cleanupFeedbackByKey: omitKey(
      maintenanceState.cleanupFeedbackByKey,
      projectKey,
    ),
    cleanupVersionByKey: omitKey(
      maintenanceState.cleanupVersionByKey,
      projectKey,
    ),
    dismissedBannerByKey: omitKey(
      maintenanceState.dismissedBannerByKey,
      projectKey,
    ),
  }
  if (
    next.flushBusyByKey !== maintenanceState.flushBusyByKey ||
    next.flushNoticeByKey !== maintenanceState.flushNoticeByKey ||
    next.cleanupBusyByKey !== maintenanceState.cleanupBusyByKey ||
    next.cleanupFeedbackByKey !== maintenanceState.cleanupFeedbackByKey ||
    next.cleanupVersionByKey !== maintenanceState.cleanupVersionByKey ||
    next.dismissedBannerByKey !== maintenanceState.dismissedBannerByKey
  ) {
    emitMaintenanceState(next)
  }
}

onProjectKeyDeleted(clearProjectMaintenanceState)

function nonEmptyErrorMessage(cause: unknown, fallback: string): string {
  const raw = errorMessage(cause).trim()
  return raw.length > 0 ? raw : fallback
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
  const gen = keyGeneration.get(projectKey) ?? 0
  emitMaintenanceState({
    ...maintenanceState,
    flushBusyByKey: { ...maintenanceState.flushBusyByKey, [projectKey]: true },
    flushNoticeByKey: omitKey(maintenanceState.flushNoticeByKey, projectKey),
  })
  const t = createTranslator(getLocaleState().locale)
  try {
    const res = await flushProjectMemoryAndCompact(projectKey)
    if ((keyGeneration.get(projectKey) ?? 0) !== gen) return res
    emitMaintenanceState({
      ...maintenanceState,
      flushBusyByKey: {
        ...maintenanceState.flushBusyByKey,
        [projectKey]: false,
      },
      flushNoticeByKey: {
        ...maintenanceState.flushNoticeByKey,
        [projectKey]: {
          kind: 'ok',
          message: formatFlushMemoryResultMessage(res, t),
        },
      },
    })
    return res
  } catch (cause) {
    if ((keyGeneration.get(projectKey) ?? 0) !== gen) return null
    emitMaintenanceState({
      ...maintenanceState,
      flushBusyByKey: {
        ...maintenanceState.flushBusyByKey,
        [projectKey]: false,
      },
      flushNoticeByKey: {
        ...maintenanceState.flushNoticeByKey,
        [projectKey]: {
          kind: 'error',
          message: nonEmptyErrorMessage(
            cause,
            t('projects.flushMemory.errorFallback'),
          ),
        },
      },
    })
    return null
  } finally {
    if ((keyGeneration.get(projectKey) ?? 0) === gen) {
      inFlightFlushKeys.delete(projectKey)
    }
  }
}

function finishCleanupState(
  projectKey: ProjectKey,
  feedback: LandedWorktreeCleanupFeedback,
  bumpVersion: boolean,
): void {
  emitMaintenanceState({
    ...maintenanceState,
    cleanupBusyByKey: {
      ...maintenanceState.cleanupBusyByKey,
      [projectKey]: false,
    },
    cleanupFeedbackByKey: {
      ...maintenanceState.cleanupFeedbackByKey,
      [projectKey]: feedback,
    },
    ...(bumpVersion
      ? {
          cleanupVersionByKey: {
            ...maintenanceState.cleanupVersionByKey,
            [projectKey]:
              (maintenanceState.cleanupVersionByKey[projectKey] ?? 0) + 1,
          },
        }
      : {}),
  })
}

async function runProjectCleanupLandedWorktrees(
  projectKey: ProjectKey,
): Promise<void> {
  if (inFlightCleanupKeys.has(projectKey)) return
  inFlightCleanupKeys.add(projectKey)
  const gen = keyGeneration.get(projectKey) ?? 0
  emitMaintenanceState({
    ...maintenanceState,
    cleanupBusyByKey: {
      ...maintenanceState.cleanupBusyByKey,
      [projectKey]: true,
    },
    cleanupFeedbackByKey: omitKey(
      maintenanceState.cleanupFeedbackByKey,
      projectKey,
    ),
  })
  const t = createTranslator(getLocaleState().locale)
  try {
    const res = await cleanupLandedWorktrees(projectKey)
    if ((keyGeneration.get(projectKey) ?? 0) !== gen) return
    finishCleanupState(projectKey, formatCleanupLandedFeedback(res, t), true)
  } catch (cause) {
    if ((keyGeneration.get(projectKey) ?? 0) !== gen) return
    finishCleanupState(
      projectKey,
      {
        kind: 'error',
        summary: nonEmptyErrorMessage(
          cause,
          t('projects.cleanupBanner.errorFallback'),
        ),
      },
      false,
    )
  } finally {
    if ((keyGeneration.get(projectKey) ?? 0) === gen) {
      inFlightCleanupKeys.delete(projectKey)
    }
  }
}

function dismissProjectFlushNotice(projectKey: ProjectKey): void {
  if (!(projectKey in maintenanceState.flushNoticeByKey)) return
  emitMaintenanceState({
    ...maintenanceState,
    flushNoticeByKey: omitKey(maintenanceState.flushNoticeByKey, projectKey),
  })
}

function dismissProjectCleanupBanner(projectKey: ProjectKey): void {
  if (maintenanceState.dismissedBannerByKey[projectKey]) return
  emitMaintenanceState({
    ...maintenanceState,
    dismissedBannerByKey: {
      ...maintenanceState.dismissedBannerByKey,
      [projectKey]: true,
    },
  })
}

function dismissProjectCleanupFeedback(projectKey: ProjectKey): void {
  if (!(projectKey in maintenanceState.cleanupFeedbackByKey)) return
  emitMaintenanceState({
    ...maintenanceState,
    cleanupFeedbackByKey: omitKey(
      maintenanceState.cleanupFeedbackByKey,
      projectKey,
    ),
  })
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
  const [cleanableEntry, setCleanableEntry] = useState<{
    key: ProjectKey
    result: ProjectInspectCleanableLandedWorktreesResult | null
  }>({ key: projectKey, result: null })
  const [storeTick, setStoreTick] = useState(0)
  const inspectSeqRef = useRef(0)

  useEffect(() => {
    const onChange = () => setStoreTick((n) => n + 1)
    maintenanceListeners.add(onChange)
    return () => {
      maintenanceListeners.delete(onChange)
    }
  }, [])

  void storeTick
  const cleanupVersion = maintenanceState.cleanupVersionByKey[projectKey] ?? 0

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
    return `${entries.length}|${detailLoadedAt}|${cleanupVersion}|${entries.join(',')}`
  }, [
    threads,
    terminalsByAddress,
    worktreeMetaById,
    detailLoadedAt,
    cleanupVersion,
  ])

  useEffect(() => {
    let active = true
    const seq = ++inspectSeqRef.current
    const doneUncleanedCount = Number(doneUncleanedSig.split('|', 1)[0] ?? 0)
    if (
      isRemoteOffline ||
      doneUncleanedCount < LANDED_WORKTREE_BANNER_THRESHOLD
    ) {
      setCleanableEntry({ key: projectKey, result: null })
      return () => {
        active = false
      }
    }
    void (async () => {
      try {
        const inspected = await inspectCleanableLandedWorktrees(projectKey)
        if (!active || inspectSeqRef.current !== seq) return
        setCleanableEntry({ key: projectKey, result: inspected })
      } catch {
        if (!active || inspectSeqRef.current !== seq) return
        setCleanableEntry({ key: projectKey, result: null })
      }
    })()
    return () => {
      active = false
    }
  }, [projectKey, isRemoteOffline, doneUncleanedSig])

  const handleCleanupLanded = useCallback(() => {
    if (isRemoteOffline) return
    void runProjectCleanupLandedWorktrees(projectKey)
  }, [projectKey, isRemoteOffline])

  const handleDismissBanner = useCallback(() => {
    dismissProjectCleanupBanner(projectKey)
  }, [projectKey])

  const handleDismissFeedback = useCallback(() => {
    dismissProjectCleanupFeedback(projectKey)
  }, [projectKey])

  const cleanable =
    cleanableEntry.key === projectKey ? cleanableEntry.result : null
  const dismissed = Boolean(maintenanceState.dismissedBannerByKey[projectKey])
  const cleanupBusy = Boolean(maintenanceState.cleanupBusyByKey[projectKey])
  const cleanupFeedback =
    maintenanceState.cleanupFeedbackByKey[projectKey] ?? null
  const flushBusy = Boolean(maintenanceState.flushBusyByKey[projectKey])
  const flushNotice = maintenanceState.flushNoticeByKey[projectKey] ?? null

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
