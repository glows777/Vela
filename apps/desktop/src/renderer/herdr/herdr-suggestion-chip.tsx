/**
 * Compact tactile quick-reply suggestion chips rendered above an empty idle Composer
 * (all engines: Claude dim suggestion #1 + up to 3 unique background/regex chips):
 * - Left-click sends immediately
 * - Right-click (or the keyboard-accessible Edit button) inserts into Composer for editing
 */

import { ArrowUp, Pencil, Sparkles } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  MAX_REPLY_CHIPS,
  mergeReplyChips,
} from '../../shared/herdr-reply-offers.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'

export function HerdrSuggestionChip({
  suggestion = null,
  suggestions,
  primaryIsClaude = false,
  disabled = false,
  onSend,
  onEdit,
}: {
  suggestion?: string | null
  suggestions?: readonly string[]
  primaryIsClaude?: boolean
  disabled?: boolean
  onSend: (text: string) => void
  onEdit: (text: string) => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const chips = mergeReplyChips(suggestion, suggestions, MAX_REPLY_CHIPS)
  const isSingle = chips.length === 1

  return (
    <AnimatePresence initial={false}>
      {chips.length > 0 ? (
        <motion.div
          key={chips.join('\0')}
          className="mb-2 flex flex-wrap items-center gap-1.5"
          data-claude-suggestion-wrap="true"
          data-reply-chips-wrap="true"
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 5 }}
          animate={{ opacity: 1, y: 0 }}
          exit={
            reduced
              ? { opacity: 0, transition: velaMotion.instant }
              : {
                  opacity: 0,
                  y: 3,
                  transition: { duration: 0.12 },
                }
          }
          transition={
            reduced
              ? velaMotion.instant
              : {
                  duration: velaMotion.duration.fast,
                  ease: [...velaMotion.ease.out],
                }
          }
        >
          {chips.map((chip, index) => {
            const isPrimary = index === 0
            return (
              <div
                key={chip}
                className={cn(
                  'flex min-w-0 items-center gap-1 rounded-[12px] border border-hairline bg-paper pr-1 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors duration-micro ease-standard hover:border-line',
                  isSingle ? 'flex-1' : 'max-w-full',
                )}
                data-reply-chip-item="true"
              >
                <button
                  type="button"
                  disabled={disabled}
                  data-claude-suggestion={
                    isPrimary && (primaryIsClaude || Boolean(suggestion))
                      ? 'true'
                      : undefined
                  }
                  data-reply-chip="true"
                  title={t('herdr.composer.suggestionHint')}
                  aria-label={t('herdr.composer.suggestionSendAria', {
                    suggestion: chip,
                  })}
                  className="flex min-w-0 flex-1 items-center gap-2 border-0 bg-transparent py-1.5 pr-1 pl-2.5 text-left text-[12.5px] leading-[1.4] text-ink cursor-default select-none transition-colors duration-micro ease-standard hover:text-ink disabled:opacity-45"
                  onClick={() => {
                    if (!disabled) onSend(chip)
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    onEdit(chip)
                  }}
                >
                  {isPrimary ? (
                    <Sparkles
                      size={12}
                      className="flex-none text-teal"
                      aria-hidden="true"
                    />
                  ) : null}
                  <span
                    className={cn(
                      'min-w-0 truncate',
                      isSingle ? 'flex-1' : 'max-w-[280px]',
                    )}
                  >
                    {chip}
                  </span>
                  <span
                    className="grid size-[18px] flex-none place-items-center rounded-[var(--vela-radius-round)] bg-fill-quiet text-muted"
                    aria-hidden="true"
                  >
                    <ArrowUp size={11} strokeWidth={2.3} />
                  </span>
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  data-claude-suggestion-edit={isPrimary ? 'true' : undefined}
                  data-reply-chip-edit="true"
                  title={t('herdr.composer.suggestionEditTitle')}
                  aria-label={t('herdr.composer.suggestionEditAria', {
                    suggestion: chip,
                  })}
                  className="grid size-[22px] flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent p-0 text-subtle cursor-default transition-colors duration-micro ease-standard hover:bg-menu-hover hover:text-ink disabled:opacity-45"
                  onClick={() => onEdit(chip)}
                >
                  <Pencil size={11.5} aria-hidden="true" />
                </button>
              </div>
            )
          })}
        </motion.div>
      ) : null}
    </AnimatePresence>
  )
}
