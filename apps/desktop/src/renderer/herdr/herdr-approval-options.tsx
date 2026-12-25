/**
 * Interactive options renderer for `HerdrApprovalCard`, supporting all 4 rich modes:
 * (a) multi-select checkboxes with optimistic tick + Submit button,
 * (b) inline `"Type something"` editable option row,
 * (c) scrollable long menus (~8.5 visible rows + clickable `… +N more` pagination),
 * (d) cycleable field rows (`< Value >`, incl. Agy Effort).
 */

import { CheckSquare, ChevronLeft, ChevronRight, Square } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type {
  HerdrApprovalOption,
  HerdrParsedApproval,
} from '../../shared/herdr-interactions.ts'
import { styles as cardStyles } from '../components/approval-card-styles.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'

export type HerdrApprovalOptionsProps = {
  parsed: HerdrParsedApproval
  submitting: boolean
  highlightedIndex: number
  kbScrollSeq: number
  pendingChecks: Readonly<Record<string, boolean>>
  editingOptionKey: string | null
  editingDraft: string
  onEditingDraftChange: (text: string) => void
  onCancelInlineEdit: () => void
  onSubmitInlineEdit: (index: number, text: string) => void
  onChooseOption: (index: number, option: HerdrApprovalOption) => void
  onCycleField: (index: number, direction: 'left' | 'right') => void
  onScrollMore: (delta: number) => void
  onSubmitMultiSelect: () => void
}

export function optionStableKey(
  option: HerdrApprovalOption,
  index: number,
): string {
  return option.number
    ? `${option.number}:${option.label}`
    : `${index}:${option.label}`
}

export function HerdrApprovalOptions({
  parsed,
  submitting,
  highlightedIndex,
  kbScrollSeq,
  pendingChecks,
  editingOptionKey,
  editingDraft,
  onEditingDraftChange,
  onCancelInlineEdit,
  onSubmitInlineEdit,
  onChooseOption,
  onCycleField,
  onScrollMore,
  onSubmitMultiSelect,
}: HerdrApprovalOptionsProps) {
  const { t } = useI18n()
  const rowRefs = useRef<Map<number, HTMLElement>>(new Map())
  const inlineInputRef = useRef<HTMLInputElement>(null)
  const composingRef = useRef(false)

  useEffect(() => {
    if (kbScrollSeq <= 0 || highlightedIndex < 0) return
    const node = rowRefs.current.get(highlightedIndex)
    node?.scrollIntoView({ block: 'nearest' })
  }, [kbScrollSeq, highlightedIndex])

  useEffect(() => {
    if (editingOptionKey !== null) {
      inlineInputRef.current?.focus()
    }
  }, [editingOptionKey])

  const options = parsed.options ?? []
  const moreAbove = parsed.moreAbove ?? 0
  const moreBelow = parsed.moreBelow ?? 0

  const effectiveChecked = (option: HerdrApprovalOption, index: number) => {
    const key = option.number ?? String(index + 1)
    if (Object.hasOwn(pendingChecks, key)) return pendingChecks[key]!
    return option.checked === true
  }

  const hasCheckboxes = options.some((opt) => opt.checked !== undefined)
  const anyChecked = options.some(
    (opt, idx) => opt.checked !== undefined && effectiveChecked(opt, idx),
  )
  const showSubmit =
    hasCheckboxes &&
    ((Boolean(parsed.submit) && (parsed.cursor ?? -1) >= 0) ||
      (Boolean(parsed.spaceToggles) && !parsed.submit))

  return (
    <div className="flex flex-col gap-2">
      <div
        className="flex flex-col gap-1.5 max-h-[289px] overflow-y-auto pr-0.5"
        data-herdr-approval-options="true"
      >
        {moreAbove > 0 ? (
          <button
            type="button"
            disabled={submitting}
            data-herdr-approval-more="above"
            className="flex items-center gap-2 w-full min-h-[34px] py-1.5 px-3 border border-dashed border-rule-soft rounded-inner bg-canvas text-muted text-[length:var(--vela-text-xs)] font-medium hover:not-disabled:border-accent hover:not-disabled:bg-menu-hover disabled:opacity-50"
            onClick={() => onScrollMore(-moreAbove)}
          >
            <span className="tabular-nums text-subtle">…</span>
            <span>{t('herdr.approval.moreOptions', { count: moreAbove })}</span>
          </button>
        ) : null}

        {options.map((option, index) => {
          const key = optionStableKey(option, index)
          const isHighlighted = highlightedIndex === index
          const isEditing = editingOptionKey === key

          if (option.value !== undefined) {
            return (
              <div
                key={key}
                ref={(el) => {
                  if (el) rowRefs.current.set(index, el)
                  else rowRefs.current.delete(index)
                }}
                data-herdr-approval-option={index}
                data-herdr-approval-field="true"
                data-kb-selected={isHighlighted ? 'true' : undefined}
                className={cn(
                  'flex items-center justify-between gap-2 w-full min-h-[34px] py-1.5 px-3 border rounded-inner bg-canvas text-ink transition-colors duration-quick ease-out',
                  isHighlighted
                    ? 'border-accent bg-menu-hover'
                    : 'border-rule-soft hover:border-accent/60',
                )}
              >
                <button
                  type="button"
                  disabled={submitting}
                  className="flex-1 min-w-0 border-0 bg-transparent p-0 text-start text-[length:var(--vela-text-sm)] font-semibold text-ink truncate"
                  onClick={() => onCycleField(index, 'right')}
                >
                  {option.label}
                </button>
                <div className="flex flex-none items-center gap-1">
                  {option.cycles ? (
                    <button
                      type="button"
                      disabled={submitting}
                      aria-label={t('herdr.approval.cyclePrevAria', {
                        label: option.label,
                      })}
                      data-herdr-approval-cycle="left"
                      className="grid size-6 place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink disabled:opacity-45"
                      onClick={() => onCycleField(index, 'left')}
                    >
                      <ChevronLeft size={13} aria-hidden="true" />
                    </button>
                  ) : null}
                  <span
                    className="px-1.5 text-[length:var(--vela-text-xs)] font-medium text-muted tabular-nums"
                    data-herdr-approval-field-value={option.value}
                  >
                    {option.value}
                  </span>
                  {option.cycles ? (
                    <button
                      type="button"
                      disabled={submitting}
                      aria-label={t('herdr.approval.cycleNextAria', {
                        label: option.label,
                      })}
                      data-herdr-approval-cycle="right"
                      className="grid size-6 place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink disabled:opacity-45"
                      onClick={() => onCycleField(index, 'right')}
                    >
                      <ChevronRight size={13} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              </div>
            )
          }

          if (isEditing) {
            return (
              <div
                key={key}
                ref={(el) => {
                  if (el) rowRefs.current.set(index, el)
                  else rowRefs.current.delete(index)
                }}
                data-herdr-approval-option={index}
                data-herdr-approval-inline-edit="true"
                className="flex items-center gap-2 w-full min-h-[38px] py-1.5 px-3 border border-accent rounded-inner bg-canvas"
              >
                {!parsed.bare && option.number ? (
                  <span className="w-5 flex-none text-[11.5px] tabular-nums text-subtle">
                    {option.number}
                  </span>
                ) : null}
                <input
                  ref={inlineInputRef}
                  type="text"
                  className="flex-1 min-w-0 border-0 bg-transparent text-[length:var(--vela-text-sm)] text-ink outline-none placeholder:text-subtle"
                  placeholder={t('herdr.approval.typeSomethingPlaceholder')}
                  aria-label={t('herdr.approval.typeSomethingAria')}
                  value={editingDraft}
                  disabled={submitting}
                  onCompositionStart={() => {
                    composingRef.current = true
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false
                  }}
                  onChange={(event) => onEditingDraftChange(event.target.value)}
                  onBlur={() => onCancelInlineEdit()}
                  onKeyDown={(event) => {
                    if (
                      composingRef.current ||
                      event.nativeEvent.isComposing ||
                      event.key === 'Process'
                    ) {
                      return
                    }
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      event.stopPropagation()
                      onCancelInlineEdit()
                      return
                    }
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      event.stopPropagation()
                      if (editingDraft.trim()) {
                        onSubmitInlineEdit(index, editingDraft.trim())
                      }
                    }
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={!editingDraft.trim() || submitting}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (editingDraft.trim()) {
                      onSubmitInlineEdit(index, editingDraft.trim())
                    }
                  }}
                >
                  {t('herdr.approval.send')}
                </Button>
              </div>
            )
          }

          const checked =
            option.checked !== undefined
              ? effectiveChecked(option, index)
              : undefined

          return (
            <button
              key={key}
              ref={(el) => {
                if (el) rowRefs.current.set(index, el)
                else rowRefs.current.delete(index)
              }}
              type="button"
              disabled={submitting}
              data-herdr-approval-option={index}
              data-herdr-approval-number={option.number}
              data-herdr-approval-checked={
                checked !== undefined ? String(checked) : undefined
              }
              data-herdr-approval-freetext={
                option.freeText ? 'true' : undefined
              }
              data-kb-selected={isHighlighted ? 'true' : undefined}
              className={cn(
                cardStyles.optionButton,
                'min-h-[34px] py-2',
                isHighlighted && 'border-accent bg-menu-hover',
              )}
              onClick={() => onChooseOption(index, option)}
            >
              <span className="flex items-start gap-2 w-full">
                {!parsed.bare && option.number ? (
                  <span
                    aria-hidden="true"
                    className="w-5 flex-none pt-0.5 text-[11.5px] font-medium tabular-nums text-subtle"
                  >
                    {option.number}
                  </span>
                ) : null}
                {checked !== undefined ? (
                  <span
                    className="flex-none pt-0.5 text-teal"
                    aria-hidden="true"
                  >
                    {checked ? <CheckSquare size={14} /> : <Square size={14} />}
                  </span>
                ) : null}
                <span className="flex flex-1 min-w-0 flex-col gap-0.5">
                  <span className={cardStyles.optionHead}>
                    <span className={cardStyles.optionLabel}>
                      {option.label}
                    </span>
                    {option.primary ? (
                      <span className={cardStyles.recommended}>
                        {t('herdr.approval.defaultBadge')}
                      </span>
                    ) : null}
                  </span>
                  {option.detail ? (
                    <span className={cardStyles.optionDesc}>
                      {option.detail}
                    </span>
                  ) : null}
                </span>
              </span>
            </button>
          )
        })}

        {moreBelow > 0 ? (
          <button
            type="button"
            disabled={submitting}
            data-herdr-approval-more="below"
            className="flex items-center gap-2 w-full min-h-[34px] py-1.5 px-3 border border-dashed border-rule-soft rounded-inner bg-canvas text-muted text-[length:var(--vela-text-xs)] font-medium hover:not-disabled:border-accent hover:not-disabled:bg-menu-hover disabled:opacity-50"
            onClick={() => onScrollMore(moreBelow)}
          >
            <span className="tabular-nums text-subtle">…</span>
            <span>{t('herdr.approval.moreOptions', { count: moreBelow })}</span>
          </button>
        ) : null}
      </div>

      {showSubmit ? (
        <div className={cardStyles.actions}>
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-herdr-approval-submit="true"
            loading={submitting}
            disabled={!anyChecked || submitting}
            onClick={onSubmitMultiSelect}
          >
            {parsed.submit?.label ?? t('herdr.approval.submit')}
          </Button>
        </div>
      ) : null}

      {parsed.hints ? (
        <p className="m-0 text-[11px] text-subtle leading-[1.4]">
          {parsed.hints}
        </p>
      ) : null}
    </div>
  )
}
