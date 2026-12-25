/**
 * Usage/rate-limit stop detection and compact one-click `Switch model & Continue`
 * banner rendered above the Herdr composer when a session stops on a quota/limit.
 */

import { AlertCircle, ArrowRightLeft, X } from 'lucide-react'
import type { Message } from '../../shared/bridge.ts'
import type { HerdrTerminal, HerdrTranscriptState } from '../../shared/herdr.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'

const MAX_ASSISTANT_LIMIT_CHARS = 420
const USAGE_LIMIT_RE =
  /(?:\busage limit\b|\brate limit(?:ed|ing)?\b|\bquota exceeded\b|\btoo many requests\b|\bhit your limit\b|\breached your (?:usage |rate |daily |weekly |monthly |plan )?limit\b|\blimit reached\b|\bout of credits\b|\bcredit balance is too low\b|\bcapacity limit\b|\bhttp\s*429\b|\berror\s*429\b)/i

export type HerdrUsageLimitStop = {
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
    <div
      role="status"
      aria-label={t('herdr.usageLimit.aria')}
      data-herdr-usage-limit="true"
      className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-accent/30 bg-accent-soft px-3 py-2 text-[length:var(--vela-text-xs)] text-accent-ink"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <AlertCircle size={14} className="flex-none" aria-hidden="true" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-semibold leading-[1.3]">
            {t('herdr.usageLimit.title')}
          </span>
          <span className="truncate text-[11.5px] opacity-90" title={detail}>
            {detail}
          </span>
        </div>
      </div>
      <div className="flex flex-none items-center gap-1.5">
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
        <button
          type="button"
          className="grid size-6 flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent p-0 text-accent-ink/80 cursor-default hover:bg-paper/60 hover:text-accent-ink"
          aria-label={t('herdr.usageLimit.dismissAria')}
          onClick={onDismiss}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
