/**
 * Honest 5-engine capability matrix and action wiring for Herdr Chat messages
 * (`claude`, `codex`, `pi`, `agy`, `vela`): Copy MD/Plain, Reply quote chip,
 * Retry (resend), Edit & resend banner, and native Terminal Rewind escape hatch.
 */

import { Pencil, X } from 'lucide-react'
import { type MutableRefObject, useCallback, useMemo, useState } from 'react'
import { type HerdrTerminal, normalizeHerdrEngine } from '../../shared/herdr.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import {
  composerDraft,
  type ReplyQuote,
} from '../components/composer-drafts.ts'
import type { MessageActionHandlers } from '../components/message-actions.tsx'
import { errorMessage } from '../errors.ts'
import { formatClock } from '../format.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import type { DisplayMessage } from '../session/native-replies.ts'
import { vela } from '../vela.ts'
import { parseHerdrMessageAttachments } from './herdr-attachment-chips.tsx'
import { extractHcReports } from './herdr-hc-reports.ts'

export type HerdrRewindSpec =
  | { kind: 'send'; command: string; hint: string }
  | { kind: 'keys'; keys: string[]; hint: string }

/**
 * Returns the native interactive CLI rewind trigger for each Herdr engine,
 * or `null` when an engine has no native CLI rewind command (e.g. `agy`).
 */
export function herdrRewindSpecForEngine(
  engine: string | null | undefined,
): HerdrRewindSpec | null {
  const normalized =
    normalizeHerdrEngine(engine) ?? engine?.trim().toLowerCase()
  switch (normalized) {
    case 'claude':
      return { kind: 'send', command: '/rewind', hint: '/rewind' }
    case 'codex':
      return { kind: 'keys', keys: ['esc', 'esc'], hint: 'Esc Esc' }
    case 'pi':
    case 'vela':
      return { kind: 'send', command: '/tree', hint: '/tree' }
    default:
      return null
  }
}

async function triggerHerdrTerminalRewind(
  address: string,
  spec: HerdrRewindSpec,
): Promise<void> {
  if (spec.kind === 'send') {
    await vela.herdr.send(address, spec.command)
    return
  }
  await vela.herdr.keys(address, spec.keys)
}

/** Maps each Herdr transcript message to its clean user prompt for Retry. */
export function collectHerdrRetryPrompts(
  messages: readonly DisplayMessage[],
): Map<string, string> {
  const map = new Map<string, string>()
  let lastUserPrompt: string | undefined
  for (const message of messages) {
    if (message.role === 'user') {
      if (extractHcReports(message.text).length > 0) continue
      const cleaned = parseHerdrMessageAttachments(message.text).text.trim()
      if (cleaned) {
        lastUserPrompt = cleaned
        map.set(message.id, cleaned)
      } else {
        lastUserPrompt = undefined
      }
    } else if (message.role === 'assistant' && lastUserPrompt) {
      map.set(message.id, lastUserPrompt)
    }
  }
  return map
}

export type HerdrMessageActionCallbacks = {
  onReply?: (quote: ReplyQuote) => void
  onRetry?: (prompt: string) => void
  onEdit?: (text: string) => void
  onRewind?: (spec: HerdrRewindSpec) => void
}

/** Builds honest per-message actions gated by engine, terminal state, and role. */
export function buildHerdrMessageActions({
  message,
  cleanText,
  timestamp,
  retryPrompt,
  assistantLabel,
  engine,
  terminalState,
  isWorking,
  isBlocked = false,
  callbacks,
  t = createTranslator(getLocaleState().locale),
}: {
  message: Pick<DisplayMessage, 'id' | 'role'>
  cleanText: string
  timestamp?: string
  retryPrompt?: string
  assistantLabel: string
  engine: string | null | undefined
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
  const rewindSpec = canAct ? herdrRewindSpecForEngine(engine) : null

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
    canAct && retryPrompt && callbacks?.onRetry
      ? () => callbacks.onRetry?.(retryPrompt)
      : undefined
  const onEdit =
    canAct && message.role === 'user' && copyMarkdown && callbacks?.onEdit
      ? () => callbacks.onEdit?.(copyMarkdown)
      : undefined
  const onRewind =
    rewindSpec && callbacks?.onRewind
      ? () => callbacks.onRewind?.(rewindSpec)
      : undefined

  if (!copyMarkdown && !onReply && !onRetry && !onEdit && !onRewind) {
    return undefined
  }
  return {
    copyMarkdown,
    onReply,
    onRetry,
    retryHint: onRetry ? t('herdr.message.retryHint') : undefined,
    onEdit,
    editLabel: onEdit ? t('herdr.message.editLabel') : undefined,
    editHint: onEdit ? t('herdr.message.editHint') : undefined,
    onRewind,
    rewindLabel: onRewind ? t('herdr.message.rewindLabel') : undefined,
    rewindHint: rewindSpec?.hint,
  }
}

/** Builds a memoizable per-message action map for all display messages in a Herdr transcript. */
export function buildHerdrTranscriptActionsMap({
  messages,
  assistantLabel,
  bindingEngine,
  terminal,
  callbacks,
  t = createTranslator(getLocaleState().locale),
}: {
  messages: readonly DisplayMessage[]
  assistantLabel: string
  bindingEngine: string
  terminal: HerdrTerminal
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
  const retryPrompts = collectHerdrRetryPrompts(messages)
  const map = new Map<string, MessageActionHandlers>()
  for (const message of messages) {
    if (message.role === 'system') continue
    const cleanText =
      message.role === 'user'
        ? parseHerdrMessageAttachments(message.text).text
        : message.text
    const handlers = buildHerdrMessageActions({
      message,
      cleanText,
      timestamp: formatClock(message.createdAt) || undefined,
      retryPrompt: retryPrompts.get(message.id),
      assistantLabel,
      engine: resolvedEngine,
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
  priorText: string
  priorQuotes: ReplyQuote[]
}

/** Manages Herdr Reply quote, Retry resend, per-terminal Edit & resend banner, and Terminal Rewind. */
export function useHerdrMessageActions({
  terminalAddress,
  activeAddressRef,
  onFocusComposer,
  onOpenTerminal,
  onSendPrompt,
  setNotice,
}: {
  terminalAddress: string
  activeAddressRef: MutableRefObject<string>
  onFocusComposer: () => void
  onOpenTerminal: () => void
  onSendPrompt: (
    text: string,
    attachments: undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  setNotice: (notice: string | null) => void
}) {
  const [editByAddress, setEditByAddress] = useState<
    ReadonlyMap<string, EditResendState>
  >(() => new Map())
  const currentEdit = editByAddress.get(terminalAddress) ?? null
  const draftKey = `herdr:${terminalAddress}`

  const onReply = useCallback(
    (quote: ReplyQuote) => {
      composerDraft(draftKey).addReplyQuote(quote)
      onFocusComposer()
    },
    [draftKey, onFocusComposer],
  )

  const onRetry = useCallback(
    (prompt: string) => {
      const targetAddress = terminalAddress
      void onSendPrompt(
        prompt,
        undefined,
        () => activeAddressRef.current === targetAddress,
      )
    },
    [activeAddressRef, onSendPrompt, terminalAddress],
  )

  const onEdit = useCallback(
    (text: string) => {
      const draft = composerDraft(draftKey)
      if (!currentEdit) {
        const saved: EditResendState = {
          priorText: draft.text,
          priorQuotes: [...draft.replyQuotes],
        }
        setEditByAddress((prev) => {
          const next = new Map(prev)
          next.set(terminalAddress, saved)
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
    setEditByAddress((prev) => {
      if (!prev.has(terminalAddress)) return prev
      const next = new Map(prev)
      next.delete(terminalAddress)
      return next
    })
    const draft = composerDraft(draftKey)
    draft.write(currentEdit.priorText)
    draft.setReplyQuotes(currentEdit.priorQuotes)
    onFocusComposer()
  }, [currentEdit, draftKey, onFocusComposer, terminalAddress])

  const clearEditBanner = useCallback(() => {
    setEditByAddress((prev) => {
      if (!prev.has(terminalAddress)) return prev
      const next = new Map(prev)
      next.delete(terminalAddress)
      return next
    })
  }, [terminalAddress])

  const onRewind = useCallback(
    (spec: HerdrRewindSpec) => {
      const targetAddress = terminalAddress
      setNotice(null)
      onOpenTerminal()
      void triggerHerdrTerminalRewind(targetAddress, spec).catch((cause) => {
        if (activeAddressRef.current === targetAddress) {
          setNotice(errorMessage(cause))
        }
      })
    },
    [activeAddressRef, onOpenTerminal, setNotice, terminalAddress],
  )

  const callbacks = useMemo<HerdrMessageActionCallbacks>(
    () => ({ onReply, onRetry, onEdit, onRewind }),
    [onReply, onRetry, onEdit, onRewind],
  )

  return {
    editingResend: currentEdit !== null,
    cancelEdit,
    clearEditBanner,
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
