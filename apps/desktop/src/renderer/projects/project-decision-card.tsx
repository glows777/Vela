/**
 * Paper & Ink Mono interactive 80/20 decision card rendered below channel
 * messages carrying `message.decisions` and inline inside `Overview -> Pending
 * Decisions`.
 *
 * - Never auto-submits on render or single option click.
 * - Guards submissions synchronously with a ref + inline error feedback.
 * - Once `resolution` is present, collapses into compact settled read-only badges.
 */

import { Check, ListChecks } from 'lucide-react'
import { useCallback, useMemo, useRef, useState } from 'react'
import type {
  ProjectDecisionPrompt,
  ProjectDecisionResolution,
  ProjectDecisionSelection,
} from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { ProjectErrorAlert } from './project-dialog-footer.tsx'
import { projectStyles as styles } from './project-styles.ts'

export type ProjectDecisionCardProps = {
  messageId: string
  decisions: readonly ProjectDecisionPrompt[]
  resolution?: ProjectDecisionResolution
  compact?: boolean
  disabled?: boolean
  submitting?: boolean
  onSubmit?: (
    messageId: string,
    selections: ProjectDecisionSelection[],
  ) => Promise<void>
}

export function ProjectDecisionCard({
  messageId,
  decisions,
  resolution,
  compact = false,
  disabled = false,
  submitting = false,
  onSubmit,
}: ProjectDecisionCardProps) {
  const { t } = useI18n()
  const [trackedMessageId, setTrackedMessageId] = useState(messageId)
  const [selectedById, setSelectedById] = useState<Record<string, string[]>>({})
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const busyRef = useRef(false)
  if (trackedMessageId !== messageId) {
    setTrackedMessageId(messageId)
    setSelectedById({})
    setSubmitError(null)
  }
  const effectiveBusy = busy || submitting

  const handleToggleOption = useCallback(
    (prompt: ProjectDecisionPrompt, optionKey: string) => {
      if (busyRef.current || submitting || disabled || resolution) return
      setSubmitError(null)
      setSelectedById((prev) => {
        const current = prev[prompt.id] ?? []
        if (prompt.multiSelect) {
          const exists = current.includes(optionKey)
          const next = exists
            ? current.filter((k) => k !== optionKey)
            : [...current, optionKey]
          return { ...prev, [prompt.id]: next }
        }
        return { ...prev, [prompt.id]: [optionKey] }
      })
    },
    [disabled, resolution, submitting],
  )

  const answeredCount = useMemo(
    () =>
      decisions.reduce(
        (count, prompt) =>
          count + ((selectedById[prompt.id]?.length ?? 0) > 0 ? 1 : 0),
        0,
      ),
    [decisions, selectedById],
  )
  const allAnswered = decisions.length > 0 && answeredCount === decisions.length

  const selectedKeysSummary = useMemo(() => {
    const keys: string[] = []
    for (const prompt of decisions) {
      const chosen = selectedById[prompt.id]
      if (chosen?.length) keys.push(...chosen)
    }
    return keys.join(' · ')
  }, [decisions, selectedById])

  const handleConfirm = useCallback(async () => {
    if (
      !onSubmit ||
      !allAnswered ||
      disabled ||
      resolution ||
      busyRef.current ||
      submitting
    ) {
      return
    }
    const selections: ProjectDecisionSelection[] = decisions.map((prompt) => ({
      decisionId: prompt.id,
      optionKeys: selectedById[prompt.id] ?? [],
    }))
    busyRef.current = true
    setBusy(true)
    setSubmitError(null)
    try {
      await onSubmit(messageId, selections)
    } catch (cause) {
      const msg = errorMessage(cause).trim()
      setSubmitError(msg || t('projects.v3.decisions.submitError'))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [
    allAnswered,
    decisions,
    disabled,
    messageId,
    onSubmit,
    resolution,
    selectedById,
    submitting,
    t,
  ])

  if (decisions.length === 0) return null

  if (resolution) {
    const settledBadges = decisions.flatMap((prompt) => {
      const chosenKeys = resolution.selections[prompt.id] ?? []
      const byKey = new Map(prompt.options.map((opt) => [opt.key, opt]))
      return chosenKeys.map((key) => {
        const opt = byKey.get(key)
        return {
          id: `${prompt.id}:${key}`,
          key,
          label: opt?.label ?? key,
        }
      })
    })
    return (
      <div
        className={cn(
          'rounded-[12px] bg-surface-subtle border border-hairline flex flex-wrap items-center gap-2',
          compact ? 'px-2.5 py-2' : 'px-3.5 py-2.5 my-2',
        )}
        data-project-decision-card={messageId}
        data-decision-state="resolved"
      >
        <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-done flex-none">
          <Check size={13} aria-hidden="true" />
          <span>{t('projects.v3.decisions.decided')}</span>
        </span>
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {settledBadges.map((item) => (
            <span
              key={item.id}
              className="inline-flex items-center gap-1.5 max-w-full px-2 py-0.5 rounded-[7px] bg-paper border border-hairline text-[12px] text-ink"
              data-decision-settled-choice={item.key}
            >
              <span className="font-mono text-[11px] font-semibold text-muted flex-none">
                {item.key}
              </span>
              {item.label !== item.key ? (
                <span className="truncate">{item.label}</span>
              ) : null}
            </span>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div
      className={cn(
        compact
          ? 'flex flex-col gap-2.5'
          : 'rounded-[14px] bg-paper border border-hairline shadow-paper overflow-hidden my-2',
      )}
      data-project-decision-card={messageId}
      data-decision-state="pending"
    >
      {!compact ? (
        <div className="px-3.5 py-2 border-b border-b-hairline flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-ink">
            <ListChecks
              size={13}
              className="text-muted flex-none"
              aria-hidden="true"
            />
            <span>{t('projects.v3.decisions.cardHeading')}</span>
          </span>
          {decisions.length > 1 ? (
            <span className="text-[11px] font-mono tabular-nums text-subtle">
              {answeredCount}/{decisions.length}
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        className={cn(
          'flex flex-col',
          compact ? 'gap-2.5' : 'divide-y divide-hairline',
        )}
      >
        {decisions.map((prompt) => {
          const chosen = selectedById[prompt.id] ?? []
          return (
            <div
              key={prompt.id}
              className={cn(
                'flex flex-col gap-2',
                compact ? '' : 'px-3.5 py-2.5',
              )}
              data-decision-prompt={prompt.id}
            >
              <div className="flex items-baseline justify-between gap-2">
                <p
                  className={cn(
                    'm-0 font-medium text-ink leading-[1.4]',
                    compact ? 'text-[12.5px]' : 'text-[13px]',
                  )}
                >
                  {prompt.question}
                </p>
                {prompt.multiSelect ? (
                  <span className="flex-none text-[10.5px] font-medium text-subtle">
                    {t('projects.v3.decisions.multiSelectHint')}
                  </span>
                ) : null}
              </div>

              <fieldset
                className="m-0 p-0 border-0 flex flex-col gap-1.5 min-w-0"
                aria-label={prompt.question}
              >
                {prompt.options.map((option) => {
                  const isSelected = chosen.includes(option.key)
                  return (
                    <button
                      key={option.key}
                      type="button"
                      disabled={effectiveBusy || disabled || !onSubmit}
                      aria-pressed={isSelected}
                      data-decision-option={`${prompt.id}:${option.key}`}
                      data-selected={isSelected ? 'true' : undefined}
                      className={cn(
                        'vela-tactile w-full flex items-center gap-2 text-left rounded-[9px] border cursor-default select-none [transition:background-color_110ms_var(--vela-ease-standard),border-color_110ms_var(--vela-ease-standard)] disabled:opacity-50',
                        compact ? 'px-2 py-1.5' : 'px-2.5 py-2',
                        isSelected
                          ? 'border-border-strong bg-surface-subtle'
                          : 'border-hairline bg-paper hover:bg-surface-subtle hover:border-paper-edge',
                      )}
                      onClick={() => handleToggleOption(prompt, option.key)}
                    >
                      <span
                        className={cn(
                          'inline-flex items-center justify-center min-w-[28px] h-[20px] px-1.5 rounded-[6px] font-mono text-[11px] font-semibold flex-none',
                          isSelected
                            ? 'bg-button text-on-button'
                            : 'bg-fill-quiet text-muted',
                        )}
                      >
                        {option.key}
                      </span>
                      <span
                        className={cn(
                          'flex-1 min-w-0 break-words text-ink leading-[1.35]',
                          compact ? 'text-[12px]' : 'text-[12.5px]',
                        )}
                      >
                        {option.label}
                      </span>
                      {option.recommended ? (
                        <span
                          className="flex-none px-1.5 py-0.5 rounded-[5px] bg-fill-quiet text-[10.5px] font-medium text-muted"
                          data-decision-recommended="true"
                        >
                          {t('projects.v3.decisions.recommended')}
                        </span>
                      ) : null}
                      {isSelected ? (
                        <Check
                          size={13}
                          className="flex-none text-ink"
                          aria-hidden="true"
                        />
                      ) : null}
                    </button>
                  )
                })}
              </fieldset>
            </div>
          )
        })}
      </div>

      {submitError ? (
        <div className={compact ? '' : 'px-3.5 pb-2'}>
          <ProjectErrorAlert
            message={submitError}
            className="px-2.5 py-1.5 rounded-[8px] text-[11.5px]"
          />
        </div>
      ) : null}

      <div
        className={cn(
          'flex items-center justify-between gap-2',
          compact
            ? 'pt-1.5 border-t border-t-hairline'
            : 'px-3.5 py-2 border-t border-t-hairline bg-surface-subtle',
        )}
      >
        <span className="text-[11.5px] text-subtle truncate font-mono">
          {selectedKeysSummary
            ? compact && decisions.length > 1 && !allAnswered
              ? `${selectedKeysSummary} · ${answeredCount}/${decisions.length}`
              : selectedKeysSummary
            : decisions.length > 1
              ? t('projects.v3.decisions.progress', {
                  answered: answeredCount,
                  total: decisions.length,
                })
              : t('projects.v3.decisions.selectPrompt')}
        </span>
        <button
          type="button"
          className={compact ? styles.decisionSmallPrimary : styles.btnPrimary}
          disabled={!allAnswered || effectiveBusy || disabled || !onSubmit}
          data-decision-confirm={messageId}
          onClick={() => void handleConfirm()}
        >
          {effectiveBusy ? <StatusMark state="loading" size={12} /> : null}
          <span>{t('projects.v3.decisions.confirm')}</span>
        </button>
      </div>
    </div>
  )
}
