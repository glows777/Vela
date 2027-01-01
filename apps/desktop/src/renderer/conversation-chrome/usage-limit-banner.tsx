/**
 * Usage/rate-limit stop detection and compact one-click `Switch model & Continue`
 * banner rendered above the Herdr composer when a session stops on a quota/limit.
 */

import { AlertCircle, ArrowRightLeft, X } from 'lucide-react'
import type { ReactNode } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type { HerdrTerminal, HerdrTranscriptState } from '../../shared/herdr.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'

const MAX_ASSISTANT_LIMIT_CHARS = 420
const USAGE_LIMIT_RE =
  /(?:\busage limit\b|\brate limit(?:ed|ing)?\b|\bquota (?:exceeded|reached)\b|\btoo many requests\b|\b(?:hit|reached) your (?:(?:usage |rate |daily |weekly |monthly |plan )?|(?:[a-z0-9][a-z0-9.-]*\s+){1,4}(?:usage|quota|rate)\s+)limit\b|\blimit reached\b|\bout of credits\b|\bcredit balance is too low\b|\bcapacity limit\b|\bhttp\s*429\b|\berror\s*429\b)/i

export type HerdrUsageLimitStop = {
  signature: string
  detail: string
}

export type HerdrStatusErrorStop = {
  signature: string
  detail: string
}

function normalizeLimitDetail(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function isUsageLimitMessage(text: string): boolean {
  return USAGE_LIMIT_RE.test(text)
}

/**
 * Detects whether a stopped live Herdr session is blocked by a usage or rate limit
 * based on terminal status, transcript error, or a short trailing limit message.
 */
export function detectHerdrUsageLimit(
  terminal: Pick<HerdrTerminal, 'state' | 'turn' | 'status'>,
  transcript: Pick<HerdrTranscriptState<Message>, 'error' | 'messages'> | null,
): HerdrUsageLimitStop | null {
  if (terminal.state !== 'live') return null
  if (
    terminal.status?.state === 'working' ||
    terminal.status?.state === 'blocked'
  ) {
    return null
  }

  const statusText = [terminal.status?.msg, terminal.status?.title]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(' — ')
  if (
    statusText &&
    (terminal.status?.state === 'error' || terminal.status?.state === 'idle') &&
    isUsageLimitMessage(statusText)
  ) {
    const detail = normalizeLimitDetail(statusText)
    return {
      signature: `${terminal.turn}:status:${detail.slice(0, 120)}`,
      detail,
    }
  }

  if (transcript?.error && isUsageLimitMessage(transcript.error)) {
    const detail = normalizeLimitDetail(transcript.error)
    return {
      signature: `${terminal.turn}:error:${detail.slice(0, 120)}`,
      detail,
    }
  }

  const trailing = transcript?.messages.at(-1)
  if (!trailing) return null
  const text = trailing.text.trim()
  if (!text || !isUsageLimitMessage(text)) return null

  if (trailing.role === 'system') {
    const detail = normalizeLimitDetail(text)
    return {
      signature: `${terminal.turn}:msg:${trailing.id}`,
      detail,
    }
  }

  // Only match concise, non-code assistant stop notices to avoid false positives
  // on normal technical discussions about HTTP 429 or rate limiting.
  if (
    trailing.role === 'assistant' &&
    text.length <= MAX_ASSISTANT_LIMIT_CHARS &&
    !text.includes('```') &&
    !(trailing.tools && trailing.tools.length > 0)
  ) {
    const detail = normalizeLimitDetail(text)
    return {
      signature: `${terminal.turn}:msg:${trailing.id}`,
      detail,
    }
  }

  return null
}

/**
 * Extracts a live Herdr terminal's OSC 7501 `state=error` notice for display in
 * the chat view when the error is neither snoozed nor handled as a usage limit.
 */
export function detectHerdrStatusError(
  terminal: Pick<HerdrTerminal, 'state' | 'turn' | 'status'>,
): HerdrStatusErrorStop | null {
  if (terminal.state !== 'live' || terminal.status?.state !== 'error') {
    return null
  }
  const raw = [terminal.status.msg, terminal.status.title]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(' — ')
  const detail = raw ? normalizeLimitDetail(raw) : ''
  if (detail && isUsageLimitMessage(detail)) {
    return null
  }
  return {
    signature: `${terminal.turn}:${detail.slice(0, 120)}`,
    detail,
  }
}

/** Shared vermilion-soft alert card chrome for usage-limit, status-error, and turn-error banners. */
export function ConversationAlertBanner({
  role = 'alert',
  ariaLabel,
  title,
  detail,
  detailTitle,
  truncateDetail = false,
  actions,
  dismissLabel,
  dismissDataAttr,
  onDismiss,
  className,
  dataAttrs,
}: {
  role?: 'alert' | 'status'
  ariaLabel?: string
  title: string
  detail: string
  detailTitle?: string
  truncateDetail?: boolean
  actions?: ReactNode
  dismissLabel: string
  dismissDataAttr?: Record<string, string | undefined>
  onDismiss: () => void
  className?: string
  dataAttrs?: Record<string, string | undefined>
}) {
  const inner = (
    <>
      <div
        className={cn(
          'flex min-w-0 flex-1 gap-2',
          truncateDetail ? 'items-center' : 'items-start',
        )}
      >
        <AlertCircle
          size={14}
          className={cn('flex-none', !truncateDetail && 'mt-[2px]')}
          aria-hidden="true"
        />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-semibold leading-[1.3]">{title}</span>
          <span
            className={cn(
              'text-[11.5px] opacity-90',
              truncateDetail ? 'truncate' : 'line-clamp-2 break-words',
            )}
            title={detailTitle ?? detail}
          >
            {detail}
          </span>
        </div>
      </div>
      <div className="flex flex-none items-center gap-1.5">
        {actions}
        <button
          type="button"
          className="grid size-6 flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent p-0 text-accent-ink/80 cursor-default hover:bg-paper/60 hover:text-accent-ink"
          aria-label={dismissLabel}
          {...dismissDataAttr}
          onClick={onDismiss}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
    </>
  )
  const rootClass = cn(
    'flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-accent/30 bg-accent-soft px-3 py-2 text-[length:var(--vela-text-xs)] text-accent-ink',
    className,
  )
  if (role === 'status') {
    return (
      <div
        role="status"
        aria-label={ariaLabel}
        className={rootClass}
        {...dataAttrs}
      >
        {inner}
      </div>
    )
  }
  return (
    <div
      role="alert"
      aria-label={ariaLabel}
      className={rootClass}
      {...dataAttrs}
    >
      {inner}
    </div>
  )
}

export function HerdrUsageLimitBanner({
  detail,
  disabled = false,
  onSwitchAndContinue,
  onDismiss,
}: {
  detail: string
  disabled?: boolean
  onSwitchAndContinue: () => void
  onDismiss: () => void
}) {
  const { t } = useI18n()
  return (
    <ConversationAlertBanner
      role="status"
      ariaLabel={t('herdr.usageLimit.aria')}
      className="mb-2"
      dataAttrs={{ 'data-herdr-usage-limit': 'true' }}
      title={t('herdr.usageLimit.title')}
      detail={detail}
      truncateDetail
      dismissLabel={t('herdr.usageLimit.dismissAria')}
      onDismiss={onDismiss}
      actions={
        <Button
          size="sm"
          variant="primary"
          disabled={disabled}
          data-herdr-usage-limit-switch="true"
          onClick={onSwitchAndContinue}
        >
          <ArrowRightLeft size={12} aria-hidden="true" />
          <span>{t('herdr.model.switchAndContinue')}</span>
        </Button>
      }
    />
  )
}

export function HerdrErrorBanner({
  detail,
  onOpenTerminal,
  onDismiss,
}: {
  detail: string
  onOpenTerminal?: () => void
  onDismiss: () => void
}) {
  const { t } = useI18n()
  const body = detail || t('herdr.errorBanner.fallback')
  return (
    <ConversationAlertBanner
      role="alert"
      ariaLabel={t('herdr.errorBanner.aria')}
      className="mb-2"
      dataAttrs={{ 'data-herdr-error-banner': 'true' }}
      title={t('herdr.errorBanner.title')}
      detail={body}
      dismissLabel={t('herdr.errorBanner.dismissAria')}
      dismissDataAttr={{ 'data-herdr-error-dismiss': 'true' }}
      onDismiss={onDismiss}
      actions={
        onOpenTerminal ? (
          <Button
            size="sm"
            variant="ghost"
            data-herdr-error-open-terminal="true"
            onClick={onOpenTerminal}
          >
            <span>{t('herdr.disconnected.openTerminal')}</span>
          </Button>
        ) : null
      }
    />
  )
}
