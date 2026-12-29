/**
 * Shared Projects v3 (`1A`) conversation controls:
 * - Quiet `[ Messages | Session ]` segmented toggle (`MacSegmented`)
 * - Active PR / URL Subscriptions badge strip
 * - Verbatim Quoted Root Message banner
 * - Clean Message Composer wired to `sendMessage` with draft presence hook
 */

import {
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  GitPullRequest,
  Globe,
  Quote,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type { ProjectSubscriptionSummary } from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import { formatClock, formatFullTime } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import {
  buildSafePrUrl,
  formatSubscriptionUrlLabel,
  getDesktopBridge,
  parseSafeHttpUrl,
} from './project-message-helpers.ts'
import {
  getProjectMessageDraft,
  type QuotedRootSnapshot,
  setProjectMessageDraft,
  useProjectMessageDraft,
} from './project-messages-store.ts'
import { projectStyles as styles } from './project-styles.ts'

export type ProjectConversationViewMode = 'messages' | 'session'

export function ProjectMessageModeSwitch({
  value,
  onChange,
  sessionDisabled = false,
  compact = false,
  dataAttr,
}: {
  value: ProjectConversationViewMode
  onChange: (next: ProjectConversationViewMode) => void
  sessionDisabled?: boolean
  compact?: boolean
  dataAttr: string
}) {
  const { t } = useI18n()
  return (
    <div data-project-mode-switch={dataAttr} className="flex-none">
      <MacSegmented<ProjectConversationViewMode>
        label={t('projects.v3.mode.aria')}
        value={value}
        onChange={onChange}
        className={
          compact ? '[&_label]:h-[22px] [&_label]:px-[8px]' : undefined
        }
        options={[
          {
            value: 'messages',
            label: t('projects.v3.mode.messages'),
          },
          {
            value: 'session',
            label: t('projects.v3.mode.session'),
            disabled: sessionDisabled,
            title: sessionDisabled
              ? t('projects.v3.mode.sessionUnavailable')
              : undefined,
          },
        ]}
      />
    </div>
  )
}

export function ProjectSubscriptionBadges({
  threadId,
  subscriptions,
}: {
  threadId: string
  subscriptions: readonly ProjectSubscriptionSummary[]
}) {
  const { t } = useI18n()
  if (subscriptions.length === 0) return null

  const handleOpen = (rawUrl: string) => {
    const parsed = parseSafeHttpUrl(rawUrl)
    const bridge = getDesktopBridge()
    if (!parsed || !bridge?.openMessageLink) return
    void bridge.openMessageLink(parsed.href).catch(() => {})
  }

  return (
    <section
      className={styles.subscriptionBar}
      aria-label={t('projects.v3.subscriptions.aria')}
      data-thread-subscriptions={threadId}
    >
      {subscriptions.map((sub) => {
        if (sub.kind === 'pr') {
          const ci = sub.ciStatus?.toLowerCase() ?? ''
          const prUrl = buildSafePrUrl(sub.repo, sub.prNumber)
          const dotClass =
            ci === 'failing' || ci === 'failure' || ci === 'error'
              ? 'bg-accent'
              : sub.merged || ci === 'passing' || ci === 'success'
                ? 'bg-done'
                : 'bg-subtle'
          return (
            <button
              key={sub.id}
              type="button"
              className={styles.subscriptionBadge}
              disabled={!prUrl}
              data-thread-sub-pr={`${sub.repo}#${sub.prNumber}`}
              title={t('projects.v3.subscriptions.prTitle', {
                repo: sub.repo,
                number: sub.prNumber,
                state: sub.merged ? 'merged' : sub.state,
              })}
              onClick={() => {
                if (prUrl) handleOpen(prUrl)
              }}
            >
              <GitPullRequest size={11} aria-hidden="true" />
              <span>#{sub.prNumber}</span>
              <span
                className={cn('size-[6px] rounded-full flex-none', dotClass)}
                aria-hidden="true"
              />
            </button>
          )
        }
        return (
          <button
            key={sub.id}
            type="button"
            className={styles.subscriptionBadge}
            data-thread-sub-url={sub.id}
            title={t('projects.v3.subscriptions.urlTitle', { url: sub.url })}
            onClick={() => handleOpen(sub.url)}
          >
            <Globe size={11} aria-hidden="true" />
            <span className="truncate max-w-[160px]">
              {formatSubscriptionUrlLabel(sub.url)}
            </span>
            {sub.lastStatus > 0 ? (
              <span className="text-subtle tabular-nums">{sub.lastStatus}</span>
            ) : null}
          </button>
        )
      })}
    </section>
  )
}

export function ProjectQuotedRootBanner({
  quoted,
}: {
  quoted: QuotedRootSnapshot
}) {
  const { t, locale } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const iso = new Date(quoted.timestamp).toISOString()
  const clock = formatClock(iso, locale)
  const fullTime = formatFullTime(iso, locale)
  const isLong =
    quoted.content.length > 220 || quoted.content.split('\n').length > 3

  return (
    <section
      className={styles.quotedRootBanner}
      aria-label={t('projects.v3.thread.quotedRootLabel')}
      data-thread-quoted-root={quoted.id}
    >
      <div className={styles.quotedRootHead}>
        <span className="inline-flex items-center gap-1.5">
          <Quote size={11} aria-hidden="true" />
          <span>{t('projects.v3.thread.quotedRootLabel')}</span>
        </span>
        {clock ? (
          <span className={styles.msgTimestamp} title={fullTime}>
            {clock}
          </span>
        ) : null}
      </div>
      <p
        className={cn(
          styles.quotedRootText,
          isLong && !expanded && 'line-clamp-3',
        )}
      >
        {quoted.content}
      </p>
      {isLong ? (
        <button
          type="button"
          className={styles.quotedRootToggle}
          aria-expanded={expanded}
          data-thread-quoted-root-toggle="true"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? (
            <>
              <ChevronUp size={11} aria-hidden="true" />
              <span>{t('projects.v3.thread.showLess')}</span>
            </>
          ) : (
            <>
              <ChevronDown size={11} aria-hidden="true" />
              <span>{t('projects.v3.thread.showMore')}</span>
            </>
          )}
        </button>
      ) : null}
    </section>
  )
}

export function ProjectMessageComposer({
  draftKey,
  placeholder,
  sendAria,
  disabled = false,
  compact = false,
  inputDataAttr,
  sendDataAttr,
  statusSlot,
  footerLeft,
  footerRight,
  onSend,
  onDraftChange,
}: {
  draftKey?: string
  placeholder: string
  sendAria: string
  disabled?: boolean
  compact?: boolean
  inputDataAttr: string
  sendDataAttr: string
  statusSlot?: ReactNode
  footerLeft?: ReactNode
  footerRight?: ReactNode
  onSend: (text: string) => Promise<void>
  onDraftChange?: (hasDraft: boolean) => void
}) {
  const sharedDraft = useProjectMessageDraft(draftKey)
  const [localText, setLocalText] = useState('')
  const text = draftKey ? sharedDraft : localText
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const onDraftChangeRef = useRef(onDraftChange)
  onDraftChangeRef.current = onDraftChange

  const updateText = useCallback(
    (next: string) => {
      if (draftKey) setProjectMessageDraft(draftKey, next)
      else setLocalText(next)
    },
    [draftKey],
  )

  const hasDraft = text.trim().length > 0
  useEffect(() => {
    onDraftChangeRef.current?.(hasDraft)
  }, [hasDraft])

  useEffect(
    () => () => {
      onDraftChangeRef.current?.(false)
    },
    [],
  )

  const submit = useCallback(async () => {
    const trimmed = text.trim()
    if (!trimmed || sending || disabled) return
    setSending(true)
    setSendError(null)
    updateText('')
    try {
      await onSend(trimmed)
    } catch (cause) {
      if (!draftKey || getProjectMessageDraft(draftKey) === '') {
        updateText(trimmed)
      }
      setSendError(errorMessage(cause))
    } finally {
      setSending(false)
    }
  }, [draftKey, text, sending, disabled, onSend, updateText])

  return (
    <div
      className={
        compact
          ? styles.threadComposerWrap
          : 'flex-none px-6 pb-4 pt-2 bg-canvas'
      }
    >
      <div
        className={cn(
          'flex flex-col gap-1.5',
          !compact && 'max-w-[720px] mx-auto w-full',
        )}
      >
        {statusSlot}
        {sendError ? (
          <p className="m-0 px-1 text-[11.5px] text-accent-ink" role="alert">
            {sendError}
          </p>
        ) : null}
        <div
          className={
            compact
              ? styles.threadComposerBox
              : 'flex items-end gap-2 py-2.5 pr-3 pl-4 rounded-[16px] bg-paper border border-paper-edge shadow-paper focus-within:border-border-strong focus-within:shadow-[0_0_0_3px_var(--vela-focus-ring)]'
          }
        >
          <textarea
            rows={1}
            className={
              compact
                ? styles.threadComposerInput
                : 'flex-1 min-w-0 border-0 outline-none bg-transparent text-ink text-[14px] leading-[1.45] resize-none max-h-[120px] py-px placeholder:text-subtle'
            }
            aria-label={placeholder}
            placeholder={placeholder}
            value={text}
            disabled={sending || disabled}
            data-project-msg-input={inputDataAttr}
            onChange={(e) => updateText(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault()
                void submit()
              }
            }}
          />
          <button
            type="button"
            className={styles.sendBtn}
            data-ready={hasDraft ? 'true' : undefined}
            disabled={sending || disabled || !hasDraft}
            aria-label={sendAria}
            title={sendAria}
            data-project-msg-send={sendDataAttr}
            onClick={() => void submit()}
          >
            {sending ? (
              <StatusMark state="loading" size={14} className="text-current" />
            ) : (
              <CornerDownLeft size={14} aria-hidden="true" />
            )}
          </button>
        </div>
        {footerLeft || footerRight ? (
          <div className="flex items-center justify-between gap-2 px-1 text-[11.5px] text-subtle">
            <div className="min-w-0 flex items-center gap-1.5">
              {footerLeft}
            </div>
            <div className="flex-none flex items-center gap-1.5">
              {footerRight}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
