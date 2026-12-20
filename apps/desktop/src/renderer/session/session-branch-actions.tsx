import {
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { Project, Session } from '../../shared/bridge.ts'
import { composerDraft } from '../components/composer-drafts.ts'
import type { Conversation } from '../components/conversation.tsx'
import type { MessageActionHandlers } from '../components/message-actions.tsx'
import { parseSlashInput } from '../components/slash-commands.ts'
import { errorMessage } from '../errors.ts'
import { formatClock } from '../format.ts'
import { sendInSession } from '../store.ts'
import { dismissUndo, showUndo } from '../ui/undo-bar.tsx'
import { vela } from '../vela.ts'
import {
  acceptBranchEdit,
  branchEditFor,
  discardBranchEdit,
  rememberBranchPath,
  rememberedBranchTip,
  restoreBranchEdit,
  startBranchEdit,
  subscribeBranchEdits,
} from './branch-drafts.ts'
import { ForkDialog } from './fork-dialog.tsx'
import { InspectorNavigation } from './inspector-navigation.ts'
import type { DisplayMessage } from './native-replies.ts'
import type { SessionBranches } from './use-session-branches.ts'

export type RetryTarget = { prompt: string; userMessageId: string }

/** Maps each user and assistant message to its retry prompt and owning user message ID. */
export function collectRetryTargets(
  messages: readonly DisplayMessage[],
): Map<string, RetryTarget> {
  const map = new Map<string, RetryTarget>()
  let lastUser: RetryTarget | undefined
  for (const message of messages) {
    if (message.role === 'user') {
      const trimmed = message.text.trim()
      if (trimmed) {
        lastUser = { prompt: trimmed, userMessageId: message.id }
        map.set(message.id, lastUser)
      } else {
        lastUser = undefined
      }
    } else if (message.role === 'assistant' && lastUser) {
      map.set(message.id, lastUser)
    }
  }
  return map
}

export const NATIVE_RETRY_META: MessageActionHandlers = {
  retryHint: 'New branch',
}

export function useSessionMessageActions({
  project,
  session,
  messages,
  lark,
  running,
  editing,
  branchBlocked,
  branchPending,
  retryingRunId,
  setRetryingRunId,
  setNotice,
  onFocusComposer,
  onDismissRewindUndo,
  transcriptRef,
  retryFromMessage,
}: {
  project: Project | undefined
  session: Session
  messages: readonly DisplayMessage[]
  lark: boolean
  running: boolean
  editing: boolean
  branchBlocked: boolean
  branchPending: boolean
  retryingRunId: string | undefined
  setRetryingRunId: React.Dispatch<React.SetStateAction<string | undefined>>
  setNotice: (text: string) => void
  onFocusComposer: () => void
  onDismissRewindUndo: () => void
  transcriptRef: RefObject<Conversation | null>
  retryFromMessage: (
    prompt: string,
    userMessageId: string,
    sendPrompt: (
      text: string,
      expectedLeafId?: string | null,
    ) => Promise<boolean>,
  ) => Promise<boolean>
}) {
  const retryPrompt = useCallback(
    (
      prompt: string,
      runKey: string,
      holdUntilRun = false,
      userMessageId?: string,
    ) => {
      if (retryingRunId === runKey) return
      setRetryingRunId(runKey)
      setNotice('')
      transcriptRef.current?.jumpToBottom()
      const sendPrompt = (text: string, expectedLeafId?: string | null) =>
        sendInSession(
          project,
          session,
          text,
          setNotice,
          expectedLeafId !== undefined ? { expectedLeafId } : undefined,
        )
      const task = userMessageId
        ? retryFromMessage(prompt, userMessageId, sendPrompt)
        : sendPrompt(prompt)
      void task
        .then((ok) => {
          if (!ok || !holdUntilRun) {
            setRetryingRunId((cur) => (cur === runKey ? undefined : cur))
          }
        })
        .catch(() => {
          setRetryingRunId((cur) => (cur === runKey ? undefined : cur))
        })
    },
    [
      project,
      retryFromMessage,
      retryingRunId,
      session,
      setNotice,
      setRetryingRunId,
      transcriptRef,
    ],
  )

  const isLocalVela =
    !lark && (!session.engine?.driver || session.engine.driver === 'vela')
  const canRetryMessages =
    !running &&
    session.state !== 'waiting' &&
    !lark &&
    !session.archived &&
    !editing &&
    !retryingRunId &&
    !branchPending &&
    !(isLocalVela && branchBlocked)
  const retryTargets = useMemo(
    () => (canRetryMessages ? collectRetryTargets(messages) : undefined),
    [canRetryMessages, messages],
  )
  const handleRetryMessage = useCallback(
    (prompt: string, messageId: string) => {
      const target = retryTargets?.get(messageId)
      retryPrompt(prompt, messageId, false, target?.userMessageId)
    },
    [retryPrompt, retryTargets],
  )
  const handleReplyMessage = useCallback(
    (message: DisplayMessage) => {
      composerDraft(`session:${session.sessionId}`).setReplyQuote({
        messageId: message.id,
        authorLabel: message.role === 'user' ? 'You' : 'Vela',
        timestamp: formatClock(message.createdAt) || undefined,
        text: message.text,
      })
      onFocusComposer()
    },
    [onFocusComposer, session.sessionId],
  )

  const handleConfirmSend = useCallback(() => {
    onDismissRewindUndo()
    transcriptRef.current?.jumpToBottom()
  }, [onDismissRewindUndo, transcriptRef])

  return {
    retryPrompt,
    canRetryMessages,
    retryTargets,
    handleRetryMessage,
    handleReplyMessage,
    handleConfirmSend,
  }
}

export function useSessionBranchActions(
  session: Session,
  { info, blocked, refresh }: SessionBranches,
  report: (text: string) => void,
  openSession?: (id: string) => void,
) {
  const id = session.sessionId
  const inspector = useContext(InspectorNavigation)
  const edit = useSyncExternalStore(subscribeBranchEdits, () =>
    session.archived ? undefined : branchEditFor(id),
  )
  const [fork, setFork] = useState<{ id: string; entry?: string }>()
  const [pending, setPending] = useState(false)
  const lock = useRef(false)
  const activeSessionRef = useRef(id)
  activeSessionRef.current = id
  const activeUndoRef = useRef<{
    undoId: number
    previousLeafId: string
    rewoundLeafId: string
    seenRewoundLeaf: boolean
  } | null>(null)
  const clearActiveUndo = useCallback(() => {
    const active = activeUndoRef.current
    if (!active) return
    activeUndoRef.current = null
    dismissUndo(active.undoId)
  }, [])

  useEffect(() => {
    activeSessionRef.current = id
    return () => {
      activeSessionRef.current = ''
      clearActiveUndo()
    }
  }, [id, clearActiveUndo])

  useEffect(() => {
    const active = activeUndoRef.current
    if (!active || !info) return
    if (info.leafId === active.rewoundLeafId) {
      active.seenRewoundLeaf = true
    } else if (
      active.seenRewoundLeaf ||
      info.leafId !== active.previousLeafId
    ) {
      clearActiveUndo()
    }
  }, [info, clearActiveUndo])

  const unavailable = blocked || pending || !!edit
  const isNativeBranching = Boolean(
    info?.native && !session.archived && session.channel === 'local',
  )
  function forgetEdit(key: string) {
    if (branchEditFor(id)?.key !== key) return
    discardBranchEdit(id)
  }
  const run = useCallback(
    async (task: () => Promise<void>) => {
      if (lock.current) return
      clearActiveUndo()
      lock.current = true
      setPending(true)
      report('')
      try {
        await task()
        await refresh()
      } catch (cause) {
        report(errorMessage(cause))
      } finally {
        lock.current = false
        setPending(false)
      }
    },
    [clearActiveUndo, report, refresh],
  )
  const navigate = useCallback(
    async (entryId: string, exact: boolean, expectedLeafId: string | null) => {
      const result = await vela.branchAction(id, {
        kind: 'navigate',
        entryId,
        exact,
        expectedLeafId,
      })
      if (result.cancelled) throw Error('Navigation cancelled.')
      return result
    },
    [id],
  )
  const beginEdit = useCallback(
    (entryId: string) => {
      if (unavailable || !info?.leafId) return
      const oldLeaf = info.leafId
      void run(async () => {
        await startBranchEdit(id, oldLeaf, async () => {
          const result = await navigate(entryId, false, oldLeaf)
          if (result.editorText === undefined || result.leafId === undefined) {
            await navigate(oldLeaf, true, result.leafId ?? null).catch(() => {})
            throw Error('This message has no editable text')
          }
          return { text: result.editorText, leaf: result.leafId }
        })
      })
    },
    [id, info, navigate, run, unavailable],
  )
  const rewindTo = useCallback(
    (entryId: string) => {
      if (unavailable || !info?.native || !info.leafId) return
      const targetSessionId = id
      const previousLeafId = info.leafId
      if (entryId === previousLeafId) return
      rememberBranchPath(targetSessionId, info.entries, previousLeafId)
      void run(async () => {
        const result = await navigate(entryId, true, previousLeafId)
        if (activeSessionRef.current !== targetSessionId) return
        const rewoundLeafId = result.leafId ?? entryId
        const undoId = showUndo({
          message: 'Rewound to earlier message',
          undoLabel: 'Undo',
          onUndo: async () => {
            if (activeSessionRef.current !== targetSessionId) return
            if (lock.current) {
              throw Error('Finish the current operation before undoing.')
            }
            lock.current = true
            setPending(true)
            report('')
            try {
              await navigate(previousLeafId, true, rewoundLeafId)
              if (activeUndoRef.current?.undoId === undoId) {
                activeUndoRef.current = null
              }
              if (activeSessionRef.current === targetSessionId) await refresh()
            } finally {
              lock.current = false
              if (activeSessionRef.current === targetSessionId) {
                setPending(false)
              }
            }
          },
        })
        activeUndoRef.current = {
          undoId,
          previousLeafId,
          rewoundLeafId,
          seenRewoundLeaf: false,
        }
      })
    },
    [id, info, navigate, refresh, report, run, unavailable],
  )
  function cancel() {
    if (!edit) return
    void run(async () => {
      await restoreBranchEdit(id, edit)
      forgetEdit(edit.key)
    })
  }
  const entryIndex = useMemo(() => {
    const entries = info?.entries
    const native = Boolean(info?.native)
    if (!entries?.length) return undefined
    const byId = new Map<string, (typeof entries)[number]>()
    const childrenByParent = new Map<
      string | null,
      (typeof entries)[number][]
    >()
    for (const entry of entries) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry)
      if (native) {
        const parentId = entry.parentId ?? null
        const siblings = childrenByParent.get(parentId)
        if (siblings) siblings.push(entry)
        else childrenByParent.set(parentId, [entry])
      }
    }
    return { byId, childrenByParent }
  }, [info?.entries, info?.native])

  const retryFromMessage = useCallback(
    async (
      prompt: string,
      userMessageId: string,
      sendPrompt: (
        text: string,
        expectedLeafId?: string | null,
      ) => Promise<boolean>,
    ): Promise<boolean> => {
      clearActiveUndo()
      if (!isNativeBranching || !info?.leafId || !entryIndex) {
        return sendPrompt(prompt)
      }
      const userEntry = entryIndex.byId.get(userMessageId)
      if (userEntry?.role !== 'user') {
        return sendPrompt(prompt)
      }
      if (lock.current || unavailable) return false
      const oldLeaf = info.leafId
      rememberBranchPath(id, info.entries, oldLeaf)
      lock.current = true
      setPending(true)
      report('')
      let navigatedLeaf: string | null | undefined
      try {
        // Always navigate with `exact: false` on the user entry so SessionStore
        // lands on its real parentId (preserving invisible model/compaction rows).
        const nav = await navigate(userEntry.id, false, oldLeaf)
        navigatedLeaf =
          nav.leafId !== undefined ? nav.leafId : userEntry.parentId
        const sent = await sendPrompt(prompt, navigatedLeaf)
        if (!sent) {
          await navigate(oldLeaf, true, navigatedLeaf).catch(() => {})
          await refresh()
          return false
        }
        await refresh()
        return true
      } catch (cause) {
        if (navigatedLeaf !== undefined) {
          await navigate(oldLeaf, true, navigatedLeaf).catch(() => {})
          await refresh().catch(() => {})
        }
        report(errorMessage(cause))
        return false
      } finally {
        lock.current = false
        setPending(false)
      }
    },
    [
      clearActiveUndo,
      entryIndex,
      id,
      info,
      isNativeBranching,
      navigate,
      refresh,
      report,
      unavailable,
    ],
  )

  const row = useCallback(
    (idOfMessage: string): MessageActionHandlers | undefined => {
      if (
        !info ||
        !entryIndex ||
        session.archived ||
        session.channel !== 'local'
      )
        return undefined
      const entry = entryIndex.byId.get(idOfMessage)
      if (!entry) return undefined
      const siblings = info.native
        ? (entryIndex.childrenByParent.get(entry.parentId ?? null) ?? [])
        : []
      const index = siblings.findIndex((e) => e.id === entry.id)
      const switchTo = (offset: number) => {
        const next = siblings[index + offset]
        if (!next || unavailable) return
        rememberBranchPath(id, info.entries, info.leafId)
        void run(async () => {
          await navigate(
            rememberedBranchTip(id, next.id) ?? next.tipId,
            true,
            info.leafId,
          )
        })
      }
      const canRewind = Boolean(
        info.native &&
          !blocked &&
          !edit &&
          info.leafId &&
          entry.id !== info.leafId,
      )
      const canEdit = Boolean(info.native && entry.role === 'user')
      const canFork = Boolean(entry.forkPosition)
      if (siblings.length < 2 && !canFork && !canEdit && !canRewind) {
        return undefined
      }
      return {
        ...(siblings.length > 1
          ? {
              branches: {
                index,
                count: siblings.length,
                disabled: unavailable,
                onPrev: () => switchTo(-1),
                onNext: () => switchTo(1),
              },
            }
          : {}),
        ...(canEdit
          ? {
              onEdit: () => beginEdit(entry.id),
              editLabel: 'Edit & resend',
              editHint: 'New branch',
              editDisabled: unavailable,
            }
          : {}),
        ...(canFork
          ? {
              onFork: () => setFork({ id, entry: entry.id }),
              forkDisabled: unavailable,
            }
          : {}),
        ...(canRewind
          ? {
              onRewind: () => rewindTo(entry.id),
              rewindLabel: 'Rewind to here',
              rewindDisabled: unavailable,
            }
          : {}),
      }
    },
    [
      beginEdit,
      blocked,
      edit,
      entryIndex,
      id,
      info,
      navigate,
      rewindTo,
      run,
      session.archived,
      session.channel,
      unavailable,
    ],
  )
  const command = (text: string) => {
    const parsed = parseSlashInput(text)
    if (!parsed || !['tree', 'fork', 'clone'].includes(parsed.name)) return
    if (session.channel !== 'local' || session.archived)
      return {
        handled: true,
        error: 'Branch actions require a current Local session.',
      }
    if (parsed.name === 'tree') {
      inspector?.openTree(id)
      return { handled: true }
    }
    if (unavailable)
      return {
        handled: true,
        error: 'Finish the current operation before branching.',
      }
    if (
      parsed.name === 'clone'
        ? !info?.canClone
        : !info?.entries.some((e) => e.forkPosition) && !info?.canClone
    )
      return { handled: true, error: 'The engine has no available fork point.' }
    setFork({ id, entry: parsed.name === 'clone' ? '' : undefined })
    return { handled: true }
  }
  return {
    row,
    retryFromMessage,
    dismissRewindUndo: clearActiveUndo,
    isNativeBranching,
    command,
    edit,
    acceptEdit: (key: string) => acceptBranchEdit(id, key),
    forgetEdit,
    cancel,
    pending,
    blocked,
    stale: !!edit && !!info && info.leafId !== edit.expectedLeaf,
    dialog:
      fork?.id === id && info ? (
        <ForkDialog
          id={id}
          initial={fork.entry}
          info={info}
          blocked={unavailable}
          openSession={openSession}
          close={() => setFork(undefined)}
        />
      ) : null,
  }
}
