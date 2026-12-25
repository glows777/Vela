/**
 * Sleek Claude Code dynamic follow-up suggestion chip rendered above an empty idle Composer:
 * - Left-click sends immediately
 * - Right-click (or the keyboard-accessible Edit button) inserts into Composer for editing
 */

import { ArrowUp, Pencil, Sparkles } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useI18n } from '../i18n.tsx'
import { velaMotion } from '../ui/motion.ts'

export function HerdrSuggestionChip({
  suggestion,
  disabled = false,
  onSend,
  onEdit,
}: {
  suggestion: string | null
  disabled?: boolean
  onSend: (text: string) => void
  onEdit: (text: string) => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false

  return (
    <AnimatePresence initial={false}>
      {suggestion ? (
        <motion.div
          key={suggestion}
          className="mb-2 flex items-center gap-1"
          data-claude-suggestion-wrap="true"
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
          <div className="flex min-w-0 flex-1 items-center gap-1 rounded-[12px] border border-hairline bg-paper pr-1 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors duration-micro ease-standard hover:border-line">
            <button
              type="button"
              disabled={disabled}
              data-claude-suggestion="true"
              title={t('herdr.composer.suggestionHint')}
              aria-label={t('herdr.composer.suggestionSendAria', {
                suggestion,
              })}
              className="flex min-w-0 flex-1 items-center gap-2 border-0 bg-transparent py-1.5 pr-1 pl-2.5 text-left text-[12.5px] leading-[1.4] text-ink cursor-default select-none transition-colors duration-micro ease-standard hover:text-ink disabled:opacity-45"
              onClick={() => {
                if (!disabled) onSend(suggestion)
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                onEdit(suggestion)
              }}
            >
              <Sparkles
                size={12}
                className="flex-none text-teal"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate">{suggestion}</span>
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
              data-claude-suggestion-edit="true"
              title={t('herdr.composer.suggestionEditTitle')}
              aria-label={t('herdr.composer.suggestionEditAria', {
                suggestion,
              })}
              className="grid size-[22px] flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent p-0 text-subtle cursor-default transition-colors duration-micro ease-standard hover:bg-menu-hover hover:text-ink disabled:opacity-45"
              onClick={() => onEdit(suggestion)}
            >
              <Pencil size={11.5} aria-hidden="true" />
            </button>
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  )
}
