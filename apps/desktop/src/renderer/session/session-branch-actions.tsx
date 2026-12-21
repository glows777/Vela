import { RotateCcw, X } from 'lucide-react'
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
import type {
  ComposerAttachment,
  Project,
  Session,
  UserImage,
} from '../../shared/bridge.ts'
import { composerDraft } from '../components/composer-drafts.ts'
import type { Conversation } from '../components/conversation.tsx'
import type { MessageActionHandlers } from '../components/message-actions.tsx'
import { parseSlashInput } from '../components/slash-commands.ts'
import { errorMessage } from '../errors.ts'
import { formatClock } from '../format.ts'
import { sendInSession } from '../store.ts'
import { Button } from '../ui/button.tsx'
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

export type RetryTarget = {
  prompt: string
  userMessageId: string
  images?: readonly UserImage[]
}

const DATA_URL_BASE64_RE = /^data:([^;,]+);base64,(.+)$/s

/** Decodes a `data:image/...;base64,...` URL into a `ComposerAttachment`, or `null` if invalid. */
export function parseRetryImageDataUrl(
  url: string | undefined,
  name: string,
  index: number,
): ComposerAttachment | null {
  if (!url) return null
  const match = DATA_URL_BASE64_RE.exec(url)
  if (!match) return null
  const mimeType = match[1]?.trim().toLowerCase() ?? ''
  const dataBase64 = match[2]?.replace(/\s+/g, '') ?? ''
  if (!mimeType.startsWith('image/') || !dataBase64) return null
  let size: number
  try {
    size = atob(dataBase64).length
  } catch {
    return null
  }
  if (size === 0) return null
  const label = name.trim() || `image-${index + 1}`
  return {
    id: `retry-img-${index}-${label}`,
    name: label,
    mimeType,
    size,
    isImage: true,
    dataBase64,
  }
}

async function loadRetryAttachments(
  sessionId: string,
  userMessageId: string,
  images: readonly UserImage[] | undefined,
): Promise<ComposerAttachment[] | undefined> {
  if (!images?.length) return undefined
  const loaded: ComposerAttachment[] = []
  for (let index = 0; index < images.length; index++) {
    const image = images[index]!
    const url =
      image.source === 'draft' && image.preview.startsWith('data:')
        ? image.preview
        : await vela.readUserImage({
            sessionId,
            messageId: userMessageId,
            index,
          })
    const parsed = parseRetryImageDataUrl(url, image.name, index)
    if (!parsed) {
      const label = image.name.trim() || `image-${index + 1}`
      throw Error(
        `Could not read original image “${label}” to retry this message.`,
      )
    }
    loaded.push(parsed)
  }
  return loaded
}

/** Maps each user and assistant message to its retry prompt, owning user message ID, and images. */
export function collectRetryTargets(
  messages: readonly DisplayMessage[],
): Map<string, RetryTarget> {
  const map = new Map<string, RetryTarget>()
  let lastUser: RetryTarget | undefined
  for (const message of messages) {
    if (message.role === 'user') {
      const trimmed = message.text.trim()
      const images = message.images?.length ? message.images : undefined
      if (trimmed || images) {
        lastUser = {
          prompt: trimmed,
          userMessageId: message.id,
          ...(images ? { images } : {}),
        }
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
  const activeSessionIdRef = useRef(session.sessionId)
  useEffect(() => {
    activeSessionIdRef.current = session.sessionId
    return () => {
      activeSessionIdRef.current = ''
    }
  }, [session.sessionId])

  const retryPrompt = useCallback(
    (
      prompt: string,
      runKey: string,
      holdUntilRun = false,
      userMessageId?: string,
      images?: readonly UserImage[],
    ) => {
      if (retryingRunId === runKey) return
      const targetSessionId = session.sessionId
      setRetryingRunId(runKey)
      setNotice('')
      transcriptRef.current?.jumpToBottom()
      const task = (async () => {
        let attachments: ComposerAttachment[] | undefined
        if (userMessageId && images?.length) {
          try {
            attachments = await loadRetryAttachments(
              targetSessionId,
              userMessageId,
              images,
            )
          } catch (cause) {
            if (activeSessionIdRef.current === targetSessionId) {
              setNotice(errorMessage(cause))
            }
            return false
          }
          if (activeSessionIdRef.current !== targetSessionId) return false
        }
        const sendPrompt = (text: string, expectedLeafId?: string | null) =>
          sendInSession(
            project,
            session,
            text,
            setNotice,
            attachments?.length || expectedLeafId !== undefined
              ? {
                  ...(attachments?.length ? { attachments } : {}),
                  ...(expectedLeafId !== undefined ? { expectedLeafId } : {}),
                }
              : undefined,
          )
        return userMessageId
          ? retryFromMessage(prompt, userMessageId, sendPrompt)
          : sendPrompt(prompt)
      })()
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
      retryPrompt(
        prompt,
        messageId,
        false,
        target?.userMessageId,
        target?.images,
      )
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

type RewindUndoState = {
  id: number
  previousLeafId: string
  rewoundLeafId: string
  seenRewoundLeaf: boolean
  undoing: boolean
  error: string
}

const REWIND_UNDO_TIMEOUT_MS = 5500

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
  const [rewindUndo, setRewindUndo] = useState<RewindUndoState | null>(null)
  const lock = useRef(false)
  const activeSessionRef = useRef(id)
  activeSessionRef.current = id
  const rewindUndoSeqRef = useRef(0)
  const rewindUndoRef = useRef<RewindUndoState | null>(null)
  const rewindTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const clearRewindTimer = useCallback(() => {
    if (rewindTimerRef.current) {
      clearTimeout(rewindTimerRef.current)
      rewindTimerRef.current = undefined
    }
  }, [])
  const clearActiveUndo = useCallback(() => {
    clearRewindTimer()
    if (!rewindUndoRef.current) return
    rewindUndoRef.current = null
    setRewindUndo(null)
  }, [clearRewindTimer])
  const scheduleRewindDismiss = useCallback(
    (undoId: number) => {
      clearRewindTimer()
      rewindTimerRef.current = setTimeout(() => {
        rewindTimerRef.current = undefined
        if (rewindUndoRef.current?.id === undoId) {
          rewindUndoRef.current = null
          setRewindUndo(null)
        }
      }, REWIND_UNDO_TIMEOUT_MS)
    },
    [clearRewindTimer],
  )

  useEffect(() => {
    activeSessionRef.current = id
    return () => {
      activeSessionRef.current = ''
      clearActiveUndo()
    }
  }, [id, clearActiveUndo])

  useEffect(() => {
    const active = rewindUndoRef.current
    if (!active || !info || active.undoing) return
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
        const next: RewindUndoState = {
          id: ++rewindUndoSeqRef.current,
          previousLeafId,
          rewoundLeafId,
          seenRewoundLeaf: false,
          undoing: false,
          error: '',
        }
        rewindUndoRef.current = next
        setRewindUndo(next)
        scheduleRewindDismiss(next.id)
      })
    },
    [id, info, navigate, run, scheduleRewindDismiss, unavailable],
  )
  const undoRewind = useCallback(async () => {
    const active = rewindUndoRef.current
    if (!active || active.undoing) return
    const targetSessionId = id
    clearRewindTimer()
    const nextUndoing: RewindUndoState = { ...active, undoing: true, error: '' }
    rewindUndoRef.current = nextUndoing
    setRewindUndo(nextUndoing)
    try {
      if (lock.current) {
        throw Error('Finish the current operation before undoing.')
      }
      lock.current = true
      setPending(true)
      report('')
      try {
        await navigate(active.previousLeafId, true, active.rewoundLeafId)
        if (rewindUndoRef.current?.id === active.id) {
          rewindUndoRef.current = null
          setRewindUndo(null)
        }
        if (activeSessionRef.current === targetSessionId) await refresh()
      } finally {
        lock.current = false
        if (activeSessionRef.current === targetSessionId) {
          setPending(false)
        }
      }
    } catch (cause) {
      if (
        activeSessionRef.current === targetSessionId &&
        rewindUndoRef.current?.id === active.id
      ) {
        const failed: RewindUndoState = {
          ...active,
          undoing: false,
          error: errorMessage(cause),
        }
        rewindUndoRef.current = failed
        setRewindUndo(failed)
        scheduleRewindDismiss(active.id)
      }
    }
  }, [clearRewindTimer, id, navigate, refresh, report, scheduleRewindDismiss])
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
    rewindBanner: rewindUndo ? (
      <div
        className="flex items-center justify-between gap-3 rounded-inner border border-paper-edge bg-paper py-1.5 pr-2 pl-3.5 text-[length:var(--vela-text-sm)] text-ink shadow-paper"
        data-rewind-undo-banner="true"
        role="status"
        aria-live="polite"
      >
        <div className="flex min-w-0 items-center gap-2">
          <RotateCcw
            size={13}
            className="flex-none text-teal"
            aria-hidden="true"
          />
          <span className="min-w-0 truncate">Rewound to earlier message</span>
          {rewindUndo.error ? (
            <span
              className="text-[length:var(--vela-text-xs)] text-accent-ink"
              role="alert"
            >
              {rewindUndo.error}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={rewindUndo.undoing}
            onClick={() => void undoRewind()}
          >
            {rewindUndo.undoing ? 'Undoing…' : 'Undo'}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Dismiss"
            disabled={rewindUndo.undoing}
            onClick={clearActiveUndo}
          >
            <X size={13} aria-hidden="true" />
          </Button>
        </div>
      </div>
    ) : null,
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
