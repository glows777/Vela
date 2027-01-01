/**
 * Quiet centered muted hairline turn divider (`Worked for 1m 23s` / `已运行 1分23秒`)
 * rendered beneath completed multi-step assistant turns in Herdr Chat when the
 * turn duration is known and `>= 5s`.
 */

import type { DisplayMessage } from '../../shared/bridge.ts'
import {
  createTranslator,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'

export const WORKED_DIVIDER_MIN_MS = 5_000
const WORKED_DIVIDER_MAX_WALL_MS = 4 * 60 * 60 * 1000

function hasSettledAnswerText(message: DisplayMessage): boolean {
  if (message.blocks?.length) {
    return message.blocks.some(
      (block) =>
        block.type === 'image' ||
        (block.type === 'text' &&
          !block.commentary &&
          block.text.trim().length > 0),
    )
  }
  return message.text.trim().length > 0
}

/** True when `message` is a settled multi-step assistant turn eligible for a `Worked for` divider. */
export function isMultiStepAssistantTurn(message: DisplayMessage): boolean {
  if (message.role !== 'assistant') return false
  if (
    message.tools?.some(
      (tool) => tool.status === 'running' || tool.status === 'pending',
    )
  ) {
    return false
  }
  const toolCount = message.tools?.length ?? 0
  const mergedCount = message.mergedMessageIds?.length ?? 1
  if (mergedCount >= 2) return true
  if (toolCount >= 2) return true
  if (toolCount >= 1 && hasSettledAnswerText(message)) return true
  if (toolCount >= 1 && message.thinking?.trim()) return true
  return false
}

/**
 * Computes elapsed milliseconds for a completed multi-step assistant turn at `index`,
 * returning `null` when unknown or below `5s`.
 */
export function computeHerdrTurnDurationMs(
  messages: readonly DisplayMessage[],
  index: number,
): number | null {
  const message = messages[index]
  if (!message || !isMultiStepAssistantTurn(message)) return null

  if (
    message.durationMs !== undefined &&
    Number.isFinite(message.durationMs) &&
    message.durationMs >= WORKED_DIVIDER_MIN_MS
  ) {
    return Math.round(message.durationMs)
  }

  let toolDurationSum = 0
  let hasToolDuration = false
  for (const tool of message.tools ?? []) {
    if (
      tool.durationMs !== undefined &&
      Number.isFinite(tool.durationMs) &&
      tool.durationMs > 0
    ) {
      toolDurationSum += tool.durationMs
      hasToolDuration = true
    }
  }
  if (hasToolDuration && toolDurationSum >= WORKED_DIVIDER_MIN_MS) {
    return Math.round(toolDurationSum)
  }

  const endMs = Date.parse(message.createdAt)
  if (!Number.isFinite(endMs)) return null

  for (let i = index - 1; i >= 0; i--) {
    const prev = messages[i]!
    if (prev.role === 'user') {
      const startMs = Date.parse(prev.createdAt)
      if (!Number.isFinite(startMs)) return null
      const span = endMs - startMs
      if (span >= WORKED_DIVIDER_MIN_MS && span <= WORKED_DIVIDER_MAX_WALL_MS) {
        return Math.round(span)
      }
      return null
    }
    if (prev.role === 'assistant') return null
  }
  return null
}

/** Formats a worked duration into localized concise copy (`Worked for 1m 23s` / `已运行 1分23秒`). */
export function formatWorkedDividerLabel(
  durationMs: number,
  locale: SupportedLocale = getLocaleState().locale,
): string {
  const t = createTranslator(locale)
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000))
  let duration: string
  if (totalSeconds < 60) {
    duration = t('herdr.workedDivider.durSeconds', { seconds: totalSeconds })
  } else {
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    if (minutes < 60) {
      duration =
        seconds > 0
          ? t('herdr.workedDivider.durMinutesSeconds', { minutes, seconds })
          : t('herdr.workedDivider.durMinutes', { minutes })
    } else {
      const hours = Math.floor(minutes / 60)
      const remMinutes = minutes % 60
      duration =
        remMinutes > 0
          ? t('herdr.workedDivider.durHoursMinutes', {
              hours,
              minutes: remMinutes,
            })
          : t('herdr.workedDivider.durHours', { hours })
    }
  }
  return t('herdr.workedDivider.label', { duration })
}

/** Shared centered hairline divider for completed work durations (`Worked for ...`). */
export function ConversationWorkedDivider({
  label,
  className,
  labelClassName,
  dataAttrs,
}: {
  label: string
  className?: string
  labelClassName?: string
  dataAttrs?: Record<string, string | number | undefined>
}) {
  return (
    <div
      className={cn('flex items-center text-subtle select-none', className)}
      {...dataAttrs}
    >
      <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
      <span className={cn('tabular-nums', labelClassName)}>{label}</span>
      <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
    </div>
  )
}

export function HerdrWorkedDivider({ durationMs }: { durationMs: number }) {
  const { locale } = useI18n()
  if (!Number.isFinite(durationMs) || durationMs < WORKED_DIVIDER_MIN_MS) {
    return null
  }
  const label = formatWorkedDividerLabel(durationMs, locale)
  return (
    <ConversationWorkedDivider
      label={label}
      className="mt-3 gap-3 text-[11px]"
      labelClassName="flex-none font-mono tracking-[0.01em]"
      dataAttrs={{
        'data-worked-divider': 'true',
        'data-worked-ms': Math.round(durationMs),
      }}
    />
  )
}
