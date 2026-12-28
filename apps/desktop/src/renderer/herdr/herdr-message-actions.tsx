/**
 * Honest 5-engine capability matrix and action wiring for Herdr Chat messages
 * (`claude`, `codex`, `pi`, `agy`, `vela`): Copy MD/Plain, Reply quote chip,
 * true destructive Rewind-and-Resend for Retry & Edit, native GUI `HerdrRewindDialog`,
 * and live Herdr Session Branching into a new tab.
 */

import { Pencil, X } from 'lucide-react'
import {
  type MutableRefObject,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react'
import { attachmentMimeType } from '../../shared/attachment-mime.ts'
import type { ComposerAttachment, DisplayMessage } from '../../shared/bridge.ts'
import { restoreDraft } from '../../shared/draft.ts'
import {
  type HerdrQueueAttachmentInput,
  type HerdrRewindResult,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import {
  isProjectThreadTerminal,
  parseProjectForwardedMessage,
} from '../../shared/projects-forwarded.ts'
import {
  composerDraft,
  type ReplyQuote,
} from '../components/composer-drafts.ts'
import { type DraftFile, readyFile } from '../components/draft-files.ts'
import type { MessageActionHandlers } from '../components/message-actions.tsx'
import { errorMessage } from '../errors.ts'
import { formatClock } from '../format.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import {
  isImageAttachmentName,
  parseHerdrMessageAttachments,
} from './herdr-attachment-chips.tsx'
import { extractHcReports } from './herdr-hc-reports.ts'
import { HerdrRewindDialog } from './herdr-rewind-dialog.tsx'
import { getHerdrBridge } from './herdr-store.ts'
import { sanitizePutFilename } from './view-helpers.ts'

const NATIVE_REWIND_ENGINES = new Set(['claude', 'codex', 'pi', 'agy', 'vela'])
const CONVERSATION_RESEND_ENGINES = new Set(['claude', 'codex', 'pi', 'agy'])
const BRANCHABLE_ENGINES = new Set(['claude', 'codex', 'pi'])

export function isHerdrNativeRewindEngine(
  engine: string | null | undefined,
): boolean {
  const normalized =
    normalizeHerdrEngine(engine) ?? engine?.trim().toLowerCase()
  return Boolean(normalized && NATIVE_REWIND_ENGINES.has(normalized))
}

export function isHerdrConversationResendEngine(
  engine: string | null | undefined,
): boolean {
  const normalized =
    normalizeHerdrEngine(engine) ?? engine?.trim().toLowerCase()
  return Boolean(normalized && CONVERSATION_RESEND_ENGINES.has(normalized))
}

export function isHerdrBranchableEngine(
  engine: string | null | undefined,
): boolean {
  const normalized =
    normalizeHerdrEngine(engine) ?? engine?.trim().toLowerCase()
  return Boolean(normalized && BRANCHABLE_ENGINES.has(normalized))
}

export type HerdrRetryTarget = {
  messageId: string
  prompt: string
}

/** Maps each Herdr transcript message to its turn's user message ID and clean prompt. */
export function collectHerdrRetryTargets(
  messages: readonly DisplayMessage[],
  options?: { foldLeadingUserMessage?: boolean },
): Map<string, HerdrRetryTarget> {
  const map = new Map<string, HerdrRetryTarget>()
  let lastTurn: HerdrRetryTarget | undefined
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (message.role === 'user') {
      if (extractHcReports(message.text).length > 0) continue
      if (
        parseProjectForwardedMessage(message.text) ||
        (options?.foldLeadingUserMessage && index === 0)
      ) {
        lastTurn = undefined
        continue
      }
      const cleaned = parseHerdrMessageAttachments(message.text).text.trim()
      if (cleaned) {
        lastTurn = { messageId: message.id, prompt: cleaned }
        map.set(message.id, lastTurn)
      } else {
        lastTurn = undefined
      }
    } else if (message.role === 'assistant' && lastTurn) {
      map.set(message.id, lastTurn)
    }
  }
  return map
}

export type HerdrMessageActionCallbacks = {
  onReply?: (quote: ReplyQuote) => void
  onRetry?: (target: HerdrRetryTarget) => void
  onEdit?: (messageId: string, text: string) => void
  onRewind?: (messageId: string) => void
  onBranch?: (messageId: string, mode: 'after' | 'before') => void
  branching?: boolean
  resending?: boolean
}

/** Builds honest per-message actions gated by engine, locality, terminal state, and role. */
export function buildHerdrMessageActions({
  message,
  cleanText,
  timestamp,
  retryTarget,
  assistantLabel,
  engine,
  isLocal = true,
  terminalState,
  isWorking,
  isBlocked = false,
  callbacks,
  t = createTranslator(getLocaleState().locale),
}: {
  message: Pick<DisplayMessage, 'id' | 'role'>
  cleanText: string
  timestamp?: string
  retryTarget?: HerdrRetryTarget
  assistantLabel: string
  engine: string | null | undefined
  isLocal?: boolean
  terminalState: HerdrTerminal['state']
  isWorking: boolean
  isBlocked?: boolean
  callbacks?: HerdrMessageActionCallbacks
  t?: TranslateFn
}): MessageActionHandlers | undefined {
  if (message.role === 'system') return undefined
  const trimmed = cleanText.trim()
  const copyMarkdown = trimmed ? cleanText.replace(/\n$/, '') : undefined
  const isLive = terminalState === 'live'
  const canAct = isLive && !isWorking && !isBlocked
  const canNativeRewind = canAct && isLocal && isHerdrNativeRewindEngine(engine)
  const canResend = canAct && isLocal && isHerdrConversationResendEngine(engine)
  const canBranch = canAct && isLocal && isHerdrBranchableEngine(engine)
  const turnUserMessageId =
    message.role === 'user' ? message.id : retryTarget?.messageId

  const onReply =
    isLive && copyMarkdown && callbacks?.onReply
      ? () =>
          callbacks.onReply?.({
            messageId: message.id,
            authorLabel:
              message.role === 'user' ? t('herdr.message.you') : assistantLabel,
            timestamp,
            text: copyMarkdown,
          })
      : undefined
  const onRetry =
    canResend && retryTarget && callbacks?.onRetry
      ? () => callbacks.onRetry?.(retryTarget)
      : undefined
  const onEdit =
    canResend && message.role === 'user' && copyMarkdown && callbacks?.onEdit
      ? () => callbacks.onEdit?.(message.id, copyMarkdown)
      : undefined
  const onRewind =
    canNativeRewind && turnUserMessageId && callbacks?.onRewind
      ? () => callbacks.onRewind?.(turnUserMessageId)
      : undefined
  const onFork =
    canBranch && callbacks?.onBranch
      ? () =>
          callbacks.onBranch?.(
            message.id,
            message.role === 'user' ? 'before' : 'after',
          )
      : undefined

  if (
    !copyMarkdown &&
    !onReply &&
    !onRetry &&
    !onEdit &&
    !onRewind &&
    !onFork
  ) {
    return undefined
  }
  return {
    copyMarkdown,
    onReply,
    onRetry,
    retryHint: onRetry ? t('herdr.message.retryHint') : undefined,
    retryDisabled: callbacks?.resending,
    onEdit,
    editLabel: onEdit ? t('herdr.message.editLabel') : undefined,
    editHint: onEdit ? t('herdr.message.editHint') : undefined,
    editDisabled: callbacks?.resending,
    onFork,
    forkLabel: onFork
      ? callbacks?.branching
        ? t('herdr.branch.branching')
        : t('herdr.branch.createAction')
      : undefined,
    forkDisabled: callbacks?.branching,
    onRewind,
    rewindLabel: onRewind ? t('herdr.message.rewindLabel') : undefined,
  }
}

/** Builds a memoizable per-message action map for all display messages in a Herdr transcript. */
export function resolveFoldLeadingForwardedPrompt(
  mode: boolean | 'auto' | undefined,
  terminal: Pick<HerdrTerminal, 'labels'> | null | undefined,
  hasEarlier: boolean,
): boolean {
  if (hasEarlier || mode === false) return false
  if (mode === true) return true
  return isProjectThreadTerminal(terminal)
}

export function buildHerdrTranscriptActionsMap({
  messages,
  assistantLabel,
  bindingEngine,
  terminal,
  hasEarlier = false,
  foldLeadingForwardedPrompt = 'auto',
  callbacks,
  t = createTranslator(getLocaleState().locale),
}: {
  messages: readonly DisplayMessage[]
  assistantLabel: string
  bindingEngine: string
  terminal: HerdrTerminal
  hasEarlier?: boolean
  foldLeadingForwardedPrompt?: boolean | 'auto'
  callbacks?: HerdrMessageActionCallbacks
  t?: TranslateFn
}): Map<string, MessageActionHandlers> {
  const resolvedEngine =
    normalizeHerdrEngine(bindingEngine) ??
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    bindingEngine
  const isWorking =
    terminal.state === 'live' && terminal.status?.state === 'working'
  const isBlocked =
    terminal.state === 'live' && terminal.status?.state === 'blocked'
  const foldLeadingUser = resolveFoldLeadingForwardedPrompt(
    foldLeadingForwardedPrompt,
    terminal,
    hasEarlier,
  )
  const retryTargets = collectHerdrRetryTargets(messages, {
    foldLeadingUserMessage: foldLeadingUser,
  })
  const map = new Map<string, MessageActionHandlers>()
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (message.role === 'system') continue
    if (
      message.role === 'user' &&
      (parseProjectForwardedMessage(message.text) ||
        (foldLeadingUser && index === 0))
    ) {
      continue
    }
    const cleanText =
      message.role === 'user'
        ? parseHerdrMessageAttachments(message.text).text
        : message.text
    const handlers = buildHerdrMessageActions({
      message,
      cleanText,
      timestamp: formatClock(message.createdAt) || undefined,
      retryTarget: retryTargets.get(message.id),
      assistantLabel,
      engine: resolvedEngine,
      isLocal: terminal.machine === null,
      terminalState: terminal.state,
      isWorking,
      isBlocked,
      callbacks,
      t,
    })
    if (handlers) map.set(message.id, handlers)
  }
  return map
}

type EditResendState = {
  messageId: string
  priorText: string
  priorQuotes: ReplyQuote[]
  priorFiles: DraftFile[]
}

export type RewindDialogRequest = {
  open: boolean
  messageId: string | null
}

function toWireAttachments(
  attachments: readonly ComposerAttachment[] | undefined,
): HerdrQueueAttachmentInput[] | undefined {
  if (!attachments || attachments.length === 0) return undefined
  const out: HerdrQueueAttachmentInput[] = []
  for (const att of attachments) {
    if (!att.dataBase64) continue
    const name = sanitizePutFilename(att.name)
    const mimeType = attachmentMimeType(name, att.mimeType)
    out.push({
      name,
      ...(mimeType ? { mimeType } : {}),
      isImage: att.isImage || isImageAttachmentName(name),
      size: att.size,
      dataBase64: att.dataBase64,
    })
  }
  return out.length > 0 ? out : undefined
}

function populateComposerWithAttachments(
  address: string,
  text: string,
  attachments: readonly ComposerAttachment[] | undefined,
) {
  const draft = composerDraft(`herdr:${address}`)
  draft.write(text)
  if (attachments?.length) {
    draft.add(
      attachments
        .filter((att) => Boolean(att.dataBase64))
        .map((att) =>
          readyFile({
            id: crypto.randomUUID(),
            name: att.name,
            mimeType: att.mimeType,
            size: att.size,
            isImage: att.isImage,
            dataBase64: att.dataBase64!,
          }),
        ),
    )
  }
}

/**
 * Manages Herdr Reply quote, true destructive Retry & Edit-and-Resend,
 * native GUI `HerdrRewindDialog`, and live Session Branching.
 */
export function useHerdrMessageActions({
  terminalAddress,
  activeAddressRef,
  onFocusComposer,
  onResumeTerminal,
  onSelectTerminal,
  onRefreshInspector,
  setNotice,
}: {
  terminalAddress: string
  activeAddressRef: MutableRefObject<string>
  onFocusComposer: () => void
  onResumeTerminal?: (
    terminal: HerdrTerminal,
    reused: boolean,
    options?: { notice?: string; autoFocusComposer?: boolean },
  ) => void
  onSelectTerminal?: (address: string) => void
  onRefreshInspector?: () => void
  setNotice: (notice: string | null) => void
}) {
  const { t } = useI18n()
  const onOpenTerminalTab = useCallback(
    (
      nextTerminal: HerdrTerminal,
      options?: { notice?: string; autoFocusComposer?: boolean },
    ) => {
      if (onResumeTerminal) onResumeTerminal(nextTerminal, false, options)
      else onSelectTerminal?.(nextTerminal.address)
    },
    [onResumeTerminal, onSelectTerminal],
  )
  const [editByAddress, setEditByAddress] = useState<
    ReadonlyMap<string, EditResendState>
  >(() => new Map())
  const [rewindDialog, setRewindDialog] = useState<RewindDialogRequest>({
    open: false,
    messageId: null,
  })
  const [branching, setBranching] = useState(false)
  const [resending, setResending] = useState(false)
  const branchingRef = useRef(false)
  const resendingRef = useRef(false)

  const currentEdit = editByAddress.get(terminalAddress) ?? null
  const draftKey = `herdr:${terminalAddress}`

  const clearEditForAddress = useCallback((address: string) => {
    setEditByAddress((prev) => {
      if (!prev.has(address)) return prev
      const next = new Map(prev)
      next.delete(address)
      return next
    })
  }, [])

  const onReply = useCallback(
    (quote: ReplyQuote) => {
      composerDraft(draftKey).addReplyQuote(quote)
      onFocusComposer()
    },
    [draftKey, onFocusComposer],
  )

  const openRewindDialog = useCallback(
    (messageId: string | null = null) => {
      setNotice(null)
      setRewindDialog({ open: true, messageId })
    },
    [setNotice],
  )

  const closeRewindDialog = useCallback(() => {
    setRewindDialog((prev) =>
      prev.open ? { open: false, messageId: null } : prev,
    )
  }, [])

  const handleRewindCompleted = useCallback(
    (result: Extract<HerdrRewindResult, { ok: true }>) => {
      const doneNotice =
        result.mode === 'code'
          ? t('herdr.rewind.doneCode', { count: result.filesChanged })
          : result.mode === 'conversation'
            ? t('herdr.rewind.doneChat')
            : t('herdr.rewind.doneBoth')

      if (result.mode !== 'code') {
        const clean =
          parseHerdrMessageAttachments(result.text).text.trim() || result.text
        composerDraft(`herdr:${result.terminal.address}`).write(clean)
      }
      if (result.mode !== 'conversation') {
        onRefreshInspector?.()
      }

      if (result.terminal.address !== terminalAddress && onOpenTerminalTab) {
        onOpenTerminalTab(result.terminal, {
          notice: doneNotice,
          autoFocusComposer: result.mode !== 'code',
        })
        return
      }
      setNotice(doneNotice)
      if (result.mode !== 'code') onFocusComposer()
    },
    [
      terminalAddress,
      onOpenTerminalTab,
      onRefreshInspector,
      onFocusComposer,
      setNotice,
      t,
    ],
  )

  const onRetry = useCallback(
    (target: HerdrRetryTarget) => {
      if (resendingRef.current) return
      const targetAddress = terminalAddress
      const bridge = getHerdrBridge()
      if (typeof bridge?.rewindForResend !== 'function') {
        setNotice(t('herdr.message.rewindUnsupported'))
        return
      }
      setNotice(null)
      resendingRef.current = true
      setResending(true)
      void bridge
        .rewindForResend({
          terminal: targetAddress,
          messageId: target.messageId,
          text: target.prompt,
          stopIfWorking: false,
        })
        .then((res) => {
          if (!res.ok) {
            if (res.rewound && res.terminal) {
              const nextDraft = composerDraft(`herdr:${res.terminal.address}`)
              if (!nextDraft.text && nextDraft.files.length === 0) {
                nextDraft.write(res.text ?? target.prompt)
              }
              if (res.terminal.address !== targetAddress && onOpenTerminalTab) {
                onOpenTerminalTab(res.terminal, {
                  notice: res.message,
                  autoFocusComposer: true,
                })
                return
              }
            }
            if (activeAddressRef.current === targetAddress) {
              setNotice(res.message)
            }
            return
          }
          if (res.terminal.address !== targetAddress && onOpenTerminalTab) {
            onOpenTerminalTab(res.terminal)
          }
        })
        .catch((cause) => {
          if (activeAddressRef.current === targetAddress) {
            setNotice(errorMessage(cause))
          }
        })
        .finally(() => {
          resendingRef.current = false
          setResending(false)
        })
    },
    [activeAddressRef, onOpenTerminalTab, setNotice, t, terminalAddress],
  )

  const onEdit = useCallback(
    (messageId: string, text: string) => {
      const draft = composerDraft(draftKey)
      if (!currentEdit) {
        const priorFiles = [...draft.files]
        const saved: EditResendState = {
          messageId,
          priorText: draft.text,
          priorQuotes: [...draft.replyQuotes],
          priorFiles,
        }
        setEditByAddress((prev) => {
          const next = new Map(prev)
          next.set(terminalAddress, saved)
          return next
        })
        for (const file of priorFiles) draft.remove(file)
      } else {
        setEditByAddress((prev) => {
          const existing = prev.get(terminalAddress)
          if (!existing) return prev
          const next = new Map(prev)
          next.set(terminalAddress, { ...existing, messageId })
          return next
        })
      }
      draft.setReplyQuote(null)
      draft.write(text)
      onFocusComposer()
    },
    [currentEdit, draftKey, onFocusComposer, terminalAddress],
  )

  const cancelEdit = useCallback(() => {
    if (!currentEdit) return
    clearEditForAddress(terminalAddress)
    const draft = composerDraft(draftKey)
    for (const file of [...draft.files]) draft.remove(file)
    draft.write(currentEdit.priorText)
    draft.setReplyQuotes(currentEdit.priorQuotes)
    if (currentEdit.priorFiles.length > 0) {
      draft.add(currentEdit.priorFiles)
    }
    onFocusComposer()
  }, [
    clearEditForAddress,
    currentEdit,
    draftKey,
    onFocusComposer,
    terminalAddress,
  ])

  const submitEditResend = useCallback(
    async (
      text: string,
      attachments: ComposerAttachment[] | undefined,
      isCurrent: () => boolean,
    ): Promise<boolean> => {
      const edit = editByAddress.get(terminalAddress)
      if (!edit) return false
      const targetAddress = terminalAddress
      const bridge = getHerdrBridge()
      if (typeof bridge?.rewindForResend !== 'function') {
        if (isCurrent()) setNotice(t('herdr.message.rewindUnsupported'))
        return false
      }
      setNotice(null)
      resendingRef.current = true
      setResending(true)
      try {
        const res = await bridge.rewindForResend({
          terminal: targetAddress,
          messageId: edit.messageId,
          text,
          stopIfWorking: false,
          attachments: toWireAttachments(attachments),
        })
        if (!res.ok) {
          if (res.rewound && res.terminal) {
            clearEditForAddress(targetAddress)
            populateComposerWithAttachments(
              res.terminal.address,
              text,
              attachments,
            )
            if (res.terminal.address !== targetAddress && onOpenTerminalTab) {
              onOpenTerminalTab(res.terminal, {
                notice: res.message,
                autoFocusComposer: true,
              })
            } else if (isCurrent()) {
              setNotice(res.message)
              onFocusComposer()
            }
            return true
          }
          if (res.code === 'message_not_found') {
            clearEditForAddress(targetAddress)
          }
          if (isCurrent()) setNotice(res.message)
          return false
        }

        clearEditForAddress(targetAddress)
        const targetDraft = composerDraft(`herdr:${res.terminal.address}`)
        if (edit.priorText.trim()) {
          targetDraft.write(
            targetDraft.text
              ? restoreDraft(edit.priorText, targetDraft.text)
              : edit.priorText,
          )
        }
        if (
          edit.priorQuotes.length > 0 &&
          targetDraft.replyQuotes.length === 0
        ) {
          targetDraft.setReplyQuotes(edit.priorQuotes)
        }
        if (edit.priorFiles.length > 0 && targetDraft.files.length === 0) {
          targetDraft.add(edit.priorFiles)
        }
        if (res.terminal.address !== targetAddress && onOpenTerminalTab) {
          onOpenTerminalTab(res.terminal)
        }
        return true
      } catch (cause) {
        if (isCurrent()) setNotice(errorMessage(cause))
        return false
      } finally {
        resendingRef.current = false
        setResending(false)
      }
    },
    [
      clearEditForAddress,
      editByAddress,
      onFocusComposer,
      onOpenTerminalTab,
      setNotice,
      t,
      terminalAddress,
    ],
  )

  const onBranch = useCallback(
    (messageId: string, mode: 'after' | 'before') => {
      if (branchingRef.current) return
      const targetAddress = terminalAddress
      const bridge = getHerdrBridge()
      if (typeof bridge?.branchSession !== 'function') {
        setNotice(t('herdr.branch.failed'))
        return
      }
      setNotice(null)
      branchingRef.current = true
      setBranching(true)
      void bridge
        .branchSession({ terminal: targetAddress, messageId, mode })
        .then((res) => {
          if (!res.ok) {
            if (activeAddressRef.current === targetAddress) {
              setNotice(res.message)
            }
            return
          }
          if (res.text !== undefined) {
            const clean =
              parseHerdrMessageAttachments(res.text).text.trim() || res.text
            const nextDraft = composerDraft(`herdr:${res.terminal.address}`)
            if (!nextDraft.text && nextDraft.files.length === 0) {
              nextDraft.write(clean)
            }
          }
          onOpenTerminalTab?.(res.terminal, {
            autoFocusComposer: res.text !== undefined,
          })
        })
        .catch((cause) => {
          if (activeAddressRef.current === targetAddress) {
            setNotice(errorMessage(cause))
          }
        })
        .finally(() => {
          branchingRef.current = false
          setBranching(false)
        })
    },
    [activeAddressRef, onOpenTerminalTab, setNotice, t, terminalAddress],
  )

  const callbacks = useMemo<HerdrMessageActionCallbacks>(
    () => ({
      onReply,
      onRetry,
      onEdit,
      onRewind: (messageId) => openRewindDialog(messageId),
      onBranch,
      branching,
      resending,
    }),
    [
      onReply,
      onRetry,
      onEdit,
      openRewindDialog,
      onBranch,
      branching,
      resending,
    ],
  )

  const openRewind = useCallback(
    () => openRewindDialog(null),
    [openRewindDialog],
  )
  const rewindDialogNode = (
    <HerdrRewindDialog
      open={rewindDialog.open}
      terminalAddress={terminalAddress}
      initialMessageId={rewindDialog.messageId}
      onOpenChange={(next) => {
        if (!next) closeRewindDialog()
      }}
      onCompleted={handleRewindCompleted}
    />
  )

  return {
    editingResend: currentEdit !== null,
    cancelEdit,
    submitEditResend,
    openRewind,
    rewindDialogNode,
    callbacks,
  }
}

export function HerdrEditResendBanner({ onCancel }: { onCancel: () => void }) {
  const { t } = useI18n()
  return (
    <div
      className="mx-3 mt-2.5 flex items-center justify-between gap-2 rounded-[9px] bg-nav-selected px-2.5 py-1.5 text-[12px] font-medium text-on-nav-selected select-none"
      data-herdr-edit-banner="true"
      role="status"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Pencil size={12} className="flex-none" aria-hidden="true" />
        <span className="truncate">{t('herdr.message.editingBanner')}</span>
      </span>
      <button
        type="button"
        className="inline-flex flex-none items-center gap-1 rounded-[var(--vela-radius-sm)] border-0 bg-transparent px-1.5 py-0.5 text-[11.5px] font-medium text-on-nav-selected cursor-default transition-colors duration-micro ease-standard hover:bg-fill-quiet"
        aria-label={t('herdr.message.cancelEditingAria')}
        onClick={onCancel}
      >
        <span>{t('common.action.cancel')}</span>
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  )
}
