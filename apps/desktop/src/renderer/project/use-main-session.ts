import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Project, Session } from '../../shared/bridge.ts'
import type {
  MainSessionRestartResult,
  PreviousMainConversationList,
} from '../../shared/main-session.ts'
import {
  loadProject,
  markMainSessionReset,
  refresh,
  useStoreSelector,
} from '../store.ts'
import { vela } from '../vela.ts'

export interface MainRestartNotice {
  sessionId: string
  resetAt: string
  droppedInboxCount: number
  heldInboxCount: number
}

export function projectMainSessionId(
  project?: Project,
  sessions?: Readonly<Record<string, Session>>,
): string | undefined {
  if (!project) return undefined
  if (project.channel === 'lark') return project.sessionId || undefined
  if (project.hubSessionId) return project.hubSessionId
  if (!sessions) return undefined
  return Object.values(sessions).find(
    (s) => s.channel === 'local' && s.projectId === project.id && s.isHub,
  )?.sessionId
}

export interface MainSessionDialogState {
  dialogTarget?: { project: Project; sessionId: string }
  openDialog: (project: Project) => void
  closeDialog: () => void
  getResetCount: (sessionId: string) => number
  handleRestarted: (
    project: Project,
    sessionId: string,
    result: MainSessionRestartResult,
    resetCountBefore: number,
  ) => Promise<void>
  handleRefreshAfterFailure: (project: Project) => Promise<void>
}

export interface MainSessionController {
  project: Project
  sessionId: string
  historyOpen: boolean
  hasActiveMessages: boolean
  list: PreviousMainConversationList | undefined
  lastRestart: MainRestartNotice | undefined
  openHistory: () => void
  closeHistory: () => void
  toggleHistory: () => void
  openNewMainDialog: () => void
  reloadList: () => Promise<void>
}

export function useMainSession(
  project: Project | undefined,
  sessions: Readonly<Record<string, Session>>,
  connected: boolean,
  inProjectFullView: boolean,
) {
  const sessionId = projectMainSessionId(project, sessions)
  const hasActiveMessages = useStoreSelector((state) =>
    sessionId ? (state.messages[sessionId]?.length ?? 0) > 0 : false,
  )
  const [dialogTarget, setDialogTarget] = useState<{
    project: Project
    sessionId: string
  }>()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [listState, setListState] = useState<{
    sessionId: string
    data: PreviousMainConversationList
  }>()
  const [lastRestartBySession, setLastRestartBySession] = useState<
    Record<string, MainRestartNotice>
  >({})

  const listSeqRef = useRef(0)
  const activeSessionRef = useRef(sessionId)
  activeSessionRef.current = sessionId
  const resetCountsRef = useRef(new Map<string, number>())

  const reloadList = useCallback(async (targetId?: string, rethrow = false) => {
    const id = targetId ?? activeSessionRef.current
    if (!id) return
    const seq = ++listSeqRef.current
    try {
      const data = await vela.listPreviousMainConversations(id)
      if (seq !== listSeqRef.current || activeSessionRef.current !== id) return
      setListState({ sessionId: id, data })
      if (!data.isActiveEmpty) {
        setLastRestartBySession((prev) => {
          if (!prev[id]) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
      }
    } catch (cause) {
      // Leave prior list untouched; explicit history view handles errors on open.
      if (rethrow) throw cause
    }
  }, [])

  useEffect(() => {
    setHistoryOpen(false)
    listSeqRef.current += 1
    setListState(undefined)
    if (!sessionId || !connected) return
    void reloadList(sessionId)
  }, [sessionId, connected, reloadList])

  useEffect(() => {
    if (inProjectFullView) setHistoryOpen(false)
  }, [inProjectFullView])

  useEffect(() => {
    const onReset = (event: Event) => {
      const resetId = (event as CustomEvent<string>).detail
      if (typeof resetId !== 'string' || !resetId) return
      resetCountsRef.current.set(
        resetId,
        (resetCountsRef.current.get(resetId) ?? 0) + 1,
      )
      if (resetId === activeSessionRef.current) {
        void reloadList(resetId)
      }
    }
    window.addEventListener('vela-session-reset', onReset)
    return () => window.removeEventListener('vela-session-reset', onReset)
  }, [reloadList])

  const liveSession = sessionId ? sessions[sessionId] : undefined
  const sessionKey = sessionId
    ? `${sessionId}:${liveSession?.updatedAt ?? ''}:${liveSession?.state ?? ''}`
    : ''
  const seenSessionKeyRef = useRef('')
  const listIsEmpty = Boolean(
    sessionId &&
      listState?.sessionId === sessionId &&
      listState.data.isActiveEmpty,
  )
  useEffect(() => {
    const prev = seenSessionKeyRef.current
    seenSessionKeyRef.current = sessionKey
    if (!sessionId || !connected || !listIsEmpty) return
    if (!sessionKey || prev === sessionKey || !prev.startsWith(`${sessionId}:`))
      return
    void reloadList(sessionId)
  }, [sessionId, connected, listIsEmpty, sessionKey, reloadList])

  const openDialog = useCallback(
    (targetProject: Project) => {
      const targetSessionId = projectMainSessionId(targetProject, sessions)
      if (!targetSessionId) return
      setDialogTarget({ project: targetProject, sessionId: targetSessionId })
    },
    [sessions],
  )

  const closeDialog = useCallback(() => setDialogTarget(undefined), [])

  const getResetCount = useCallback(
    (id: string) => resetCountsRef.current.get(id) ?? 0,
    [],
  )

  const handleRestarted = useCallback(
    async (
      targetProject: Project,
      targetSessionId: string,
      result: MainSessionRestartResult,
      resetCountBefore: number,
    ) => {
      if (result.restarted) {
        if (
          (resetCountsRef.current.get(targetSessionId) ?? 0) ===
          resetCountBefore
        ) {
          markMainSessionReset(targetProject.channel, targetSessionId)
        }
        setLastRestartBySession((prev) => ({
          ...prev,
          [targetSessionId]: {
            sessionId: targetSessionId,
            resetAt: result.resetAt ?? new Date().toISOString(),
            droppedInboxCount: result.droppedInboxCount,
            heldInboxCount: result.heldInboxCount,
          },
        }))
        if (targetSessionId === activeSessionRef.current) {
          setHistoryOpen(false)
        }
      }
      await Promise.all([
        refresh(),
        loadProject(targetProject.id),
        targetSessionId === activeSessionRef.current
          ? reloadList(targetSessionId)
          : Promise.resolve(),
      ])
    },
    [reloadList],
  )

  const handleRefreshAfterFailure = useCallback(
    async (targetProject: Project) => {
      await Promise.all([refresh(), loadProject(targetProject.id)])
    },
    [],
  )

  const reloadActiveList = useCallback(
    () => (sessionId ? reloadList(sessionId, true) : Promise.resolve()),
    [reloadList, sessionId],
  )

  const activeList =
    sessionId && listState?.sessionId === sessionId ? listState.data : undefined
  const previousCount = activeList?.conversations.length ?? 0
  const lastRestart = sessionId ? lastRestartBySession[sessionId] : undefined

  const controller = useMemo<MainSessionController | undefined>(() => {
    if (!project || !sessionId) return undefined
    return {
      project,
      sessionId,
      historyOpen,
      hasActiveMessages,
      list: activeList,
      lastRestart,
      openHistory: () => setHistoryOpen(true),
      closeHistory: () => setHistoryOpen(false),
      toggleHistory: () => setHistoryOpen((open) => !open),
      openNewMainDialog: () => openDialog(project),
      reloadList: reloadActiveList,
    }
  }, [
    project,
    sessionId,
    historyOpen,
    hasActiveMessages,
    activeList,
    lastRestart,
    openDialog,
    reloadActiveList,
  ])

  return {
    sessionId,
    previousCount,
    historyOpen,
    dialogTarget,
    controller,
    openDialog,
    closeDialog,
    getResetCount,
    handleRestarted,
    handleRefreshAfterFailure,
  }
}
