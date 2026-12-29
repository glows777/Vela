/**
 * Paper & Ink / Mono structured Q&A transcript result card for `AskUserQuestion`,
 * `ask_user_question`, `ask_question`, and `ask` tool calls across Claude, Agy, Pi, and Vela.
 */

import { Check, MessageCircleQuestion } from 'lucide-react'
import type {
  AskCardQuestionRow,
  ParsedAskCard,
} from '../../shared/herdr-ask-card.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'

const styles = {
  card: 'flex flex-col gap-2.5 py-2.5 px-3 border border-paper-edge rounded-inner bg-paper',
  header: 'flex items-center justify-between gap-2',
  titleRow:
    'flex min-w-0 items-center gap-1.5 text-ink text-[length:var(--vela-text-xs)] font-[650]',
  icon: 'flex-none text-teal',
  headerChip:
    'rounded-[5px] bg-fill-quiet px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-muted',
  stateBadge:
    'inline-flex flex-none items-center gap-1 font-mono text-[11px] tabular-nums',
  stateAnswered: 'text-done',
  stateWaiting: 'text-ink',
  stateMuted: 'text-muted',
  liveDot:
    'size-[6px] rounded-[var(--vela-radius-round)] bg-live-dot shadow-[0_0_0_2.5px_var(--vela-live-soft)] animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none',
  questionList: 'flex flex-col gap-2.5',
  questionBlock:
    'flex flex-col gap-1.5 [&:not(:first-child)]:pt-2.5 [&:not(:first-child)]:border-t [&:not(:first-child)]:border-hairline',
  questionMeta: 'flex items-center gap-1.5',
  questionIndex: 'font-mono text-[10.5px] text-subtle tabular-nums',
  questionText:
    'm-0 text-ink text-[length:var(--vela-text-sm)] font-[560] leading-[1.42]',
  optionList: 'flex flex-col gap-1 m-0 p-0 list-none',
  optionRow:
    'flex items-start gap-2 rounded-[8px] border px-2.5 py-1.5 text-[length:var(--vela-text-xs)] leading-[1.4]',
  optionSelected: 'border-teal/35 bg-teal/8 text-ink',
  optionIdleWaiting: 'border-hairline bg-surface-subtle/65 text-ink',
  optionIdleSettled: 'border-transparent bg-fill-quiet/45 text-muted',
  optionMark:
    'grid flex-none place-items-center w-4 h-[17px] font-mono text-[10.5px] tabular-nums',
  optionBody: 'flex min-w-0 flex-1 flex-col gap-0.5',
  optionLabelRow: 'flex flex-wrap items-center gap-1.5',
  optionLabelSelected: 'font-[600] text-ink',
  recommendedBadge:
    'rounded-[4px] border border-hairline bg-paper px-1 py-px font-mono text-[10px] font-normal text-muted',
  optionDesc: 'text-[11px] text-muted leading-[1.35]',
  customRow:
    'flex items-start gap-2 rounded-[8px] border border-teal/35 bg-teal/8 px-2.5 py-1.5 text-[length:var(--vela-text-xs)] text-ink leading-[1.4]',
  customBadge:
    'rounded-[4px] border border-teal/30 bg-paper px-1 py-px font-mono text-[10px] font-medium text-teal',
  errorNote: 'm-0 text-[11.5px] text-muted leading-[1.4]',
} as const

function AskQuestionBlock({
  row,
  index,
  total,
  showSubHeader,
  isWaiting,
}: {
  row: AskCardQuestionRow
  index: number
  total: number
  showSubHeader: boolean
  isWaiting: boolean
}) {
  const { t } = useI18n()
  const selectedSet = new Set(row.selected)

  return (
    <div className={styles.questionBlock} data-ask-question-index={index}>
      {total > 1 || showSubHeader || row.question.multiSelect ? (
        <div className={styles.questionMeta}>
          {total > 1 ? (
            <span className={styles.questionIndex}>
              {index + 1}/{total}
            </span>
          ) : null}
          {showSubHeader && row.question.header ? (
            <span className={styles.headerChip}>{row.question.header}</span>
          ) : null}
          {row.question.multiSelect ? (
            <span className={styles.headerChip}>
              {t('chat.askCard.multiSelect')}
            </span>
          ) : null}
        </div>
      ) : null}

      <p className={styles.questionText}>{row.question.question}</p>

      {row.question.options.length > 0 ? (
        <ul className={styles.optionList}>
          {(() => {
            const seenOptions = new Map<string, number>()
            return row.question.options.map((opt, optIdx) => {
              const baseKey = `${opt.label}:${opt.description ?? ''}`
              const dup = (seenOptions.get(baseKey) ?? 0) + 1
              seenOptions.set(baseKey, dup)
              const isSelected = selectedSet.has(opt.label)
              return (
                <li
                  key={`${baseKey}#${dup}`}
                  data-ask-option-selected={isSelected ? 'true' : undefined}
                  className={cn(
                    styles.optionRow,
                    isSelected
                      ? styles.optionSelected
                      : isWaiting
                        ? styles.optionIdleWaiting
                        : styles.optionIdleSettled,
                  )}
                >
                  <span className={styles.optionMark} aria-hidden="true">
                    {isSelected ? (
                      <Check size={12} className="text-done" />
                    ) : (
                      <span className="text-subtle">{optIdx + 1}</span>
                    )}
                  </span>
                  <div className={styles.optionBody}>
                    <div className={styles.optionLabelRow}>
                      <span
                        className={cn(
                          isSelected && styles.optionLabelSelected,
                          'break-words',
                        )}
                      >
                        {opt.displayLabel}
                      </span>
                      {opt.recommended ? (
                        <span className={styles.recommendedBadge}>
                          {t('chat.askCard.recommended')}
                        </span>
                      ) : null}
                    </div>
                    {opt.description ? (
                      <span className={styles.optionDesc}>
                        {opt.description}
                      </span>
                    ) : null}
                  </div>
                </li>
              )
            })
          })()}
        </ul>
      ) : null}

      {row.custom ? (
        <div className={styles.customRow} data-ask-custom-answer="true">
          <span className={styles.optionMark} aria-hidden="true">
            <Check size={12} className="text-done" />
          </span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <span className={styles.customBadge}>
              {t('chat.askCard.customBadge')}
            </span>
            <span className="font-[560] break-words">{row.custom}</span>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function AskQuestionCard({
  data,
  toolName,
}: {
  data: ParsedAskCard
  toolName: string
}) {
  const { t } = useI18n()
  const singleHeader =
    data.rows.length === 1 ? data.rows[0]?.question.header : undefined
  const isWaiting = data.state === 'waiting'

  const stateLabel =
    data.state === 'answered'
      ? t('chat.askCard.answered')
      : data.state === 'waiting'
        ? t('chat.askCard.waiting')
        : data.state === 'dismissed'
          ? t('chat.askCard.dismissed')
          : t('chat.askCard.unanswered')

  return (
    <section
      className={styles.card}
      data-ask-question-card="true"
      data-ask-state={data.state}
      data-tool-name={toolName}
      aria-label={t('chat.askCard.aria')}
    >
      <div className={styles.header}>
        <span className={styles.titleRow}>
          <MessageCircleQuestion
            size={13}
            className={styles.icon}
            aria-hidden="true"
          />
          <span className="truncate">
            {data.rows.length > 1
              ? t('chat.askCard.titleMultiple', { count: data.rows.length })
              : t('chat.askCard.title')}
          </span>
          {singleHeader ? (
            <span className={styles.headerChip}>{singleHeader}</span>
          ) : null}
        </span>

        <span
          className={cn(
            styles.stateBadge,
            data.state === 'answered'
              ? styles.stateAnswered
              : isWaiting
                ? styles.stateWaiting
                : styles.stateMuted,
          )}
        >
          {data.state === 'answered' ? (
            <Check size={11} aria-hidden="true" />
          ) : isWaiting ? (
            <span className={styles.liveDot} aria-hidden="true" />
          ) : null}
          <span>{stateLabel}</span>
        </span>
      </div>

      <div className={styles.questionList}>
        {(() => {
          const seenQuestions = new Map<string, number>()
          return data.rows.map((row, index) => {
            const baseKey = `${row.question.header ?? ''}:${row.question.question}`
            const dup = (seenQuestions.get(baseKey) ?? 0) + 1
            seenQuestions.set(baseKey, dup)
            return (
              <AskQuestionBlock
                key={`${baseKey}#${dup}`}
                row={row}
                index={index}
                total={data.rows.length}
                showSubHeader={data.rows.length > 1}
                isWaiting={isWaiting}
              />
            )
          })
        })()}
      </div>

      {data.errorText ? (
        <p className={styles.errorNote}>{data.errorText}</p>
      ) : null}
    </section>
  )
}
