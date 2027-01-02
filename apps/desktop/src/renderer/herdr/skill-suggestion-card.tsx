/**
 * Calm Paper & Ink Mono inline card for Cross-5-Engine `afterturn` Skill
 * Auto-Extraction (never steals composer focus or overlaps the composer dock).
 */

import { Check, ChevronRight, Sparkles, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type {
  SkillSuggestionActionResult,
  SkillSuggestionRecord,
} from '../../shared/herdr-skill-extraction.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { vela } from '../vela.ts'

async function copySkillMarkdown(content: string): Promise<boolean> {
  if (typeof vela?.copyMessageCode === 'function') {
    await vela.copyMessageCode(content)
    return true
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(content)
    return true
  }
  return false
}

export function SkillSuggestionCard({
  suggestion,
  terminalAddress,
  onUpdated,
  onHideAccepted,
}: {
  suggestion: SkillSuggestionRecord
  terminalAddress: string
  onUpdated?: (record: SkillSuggestionRecord) => void
  onHideAccepted?: (id: string) => void
}) {
  const { t } = useI18n()
  const [previewOpen, setPreviewOpen] = useState(false)
  const [copiedAt, setCopiedAt] = useState(0)
  const [busyAction, setBusyAction] = useState<'accept' | 'dismiss' | null>(
    null,
  )
  const [localError, setLocalError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const busyRef = useRef(false)
  const terminalRef = useRef(terminalAddress)
  terminalRef.current = terminalAddress

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (copiedAt === 0) return
    const timer = setTimeout(() => setCopiedAt(0), 1500)
    return () => clearTimeout(timer)
  }, [copiedAt])

  const copied = copiedAt > 0

  const handleCopy = () => {
    setLocalError(null)
    void copySkillMarkdown(suggestion.content).then(
      (ok) => {
        if (mountedRef.current && ok) setCopiedAt(Date.now())
      },
      (cause) => {
        if (mountedRef.current) setLocalError(errorMessage(cause))
      },
    )
  }

  const runAction = async (
    kind: 'accept' | 'dismiss',
    rpc:
      | ((terminal: string, id: string) => Promise<SkillSuggestionActionResult>)
      | undefined,
    fallbackError: string,
  ) => {
    if (typeof rpc !== 'function' || busyRef.current) return
    const targetTerminal = terminalAddress
    busyRef.current = true
    setBusyAction(kind)
    setLocalError(null)
    try {
      const res = await rpc(targetTerminal, suggestion.id)
      if (!mountedRef.current || terminalRef.current !== targetTerminal) return
      if (res.suggestion) onUpdated?.(res.suggestion)
      if (!res.ok) {
        const trimmed = res.error?.trim() ?? ''
        setLocalError(trimmed || fallbackError)
      }
    } catch (cause) {
      if (mountedRef.current && terminalRef.current === targetTerminal) {
        setLocalError(errorMessage(cause))
      }
    } finally {
      busyRef.current = false
      if (mountedRef.current && terminalRef.current === targetTerminal) {
        setBusyAction(null)
      }
    }
  }

  if (suggestion.status === 'dismissed' || suggestion.status === 'analyzing') {
    return null
  }

  const isUpdate = suggestion.action === 'updated'

  if (suggestion.status === 'accepted') {
    const savedPath = `~/.agents/skills/${suggestion.skillName}`
    const engines = suggestion.syncedEngines ?? []
    return (
      <section
        data-skill-suggestion-card={suggestion.id}
        data-skill-suggestion-status="accepted"
        className="rounded-paper border-[0.5px] border-hairline bg-paper px-[14px] py-[10px] shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className="inline-flex size-[18px] flex-none items-center justify-center rounded-full bg-live-soft text-live-dot"
                aria-hidden="true"
              >
                <Check size={11} strokeWidth={2.4} />
              </span>
              <span className="text-[12.5px] font-medium text-ink">
                {isUpdate
                  ? t('herdr.skillSuggestion.acceptedUpdated')
                  : t('herdr.skillSuggestion.acceptedCreated')}
              </span>
              <code className="font-mono text-[12px] font-semibold text-ink selectable">
                {suggestion.skillName}
              </code>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-[24px] text-[11.5px] text-subtle">
              <span className="font-mono text-[11px] text-muted selectable">
                {t('herdr.skillSuggestion.savedAt', { path: savedPath })}
              </span>
              {engines.length > 0 ? (
                <ul
                  className="m-0 flex list-none flex-wrap items-center gap-1 p-0"
                  aria-label={t('herdr.skillSuggestion.syncedTo')}
                >
                  {engines.map((engine) => (
                    <li
                      key={engine}
                      data-skill-synced-engine={engine}
                      className="inline-flex items-center gap-1 rounded-[var(--vela-radius-pill)] border-[0.5px] border-hairline bg-surface-subtle px-[6px] py-[1px] font-mono text-[10.5px] text-muted"
                    >
                      <AgentIcon engine={engine} size={11} inactiveMuted />
                      <span>{engine}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
          {onHideAccepted ? (
            <button
              type="button"
              data-skill-suggestion-close="true"
              aria-label={t('herdr.skillSuggestion.closeAria')}
              className="grid size-[22px] flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent p-0 text-subtle cursor-default transition-colors duration-micro ease-standard hover:bg-fill-quiet hover:text-ink"
              onClick={() => onHideAccepted(suggestion.id)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </section>
    )
  }

  const displayError = localError || suggestion.error || null
  const isBusy = busyAction !== null

  return (
    <section
      data-skill-suggestion-card={suggestion.id}
      data-skill-suggestion-status="pending"
      data-skill-suggestion-action={suggestion.action}
      className="rounded-paper border-[0.5px] border-hairline bg-paper px-[14px] py-[12px] shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            data-skill-suggestion-pill="true"
            className={cn(
              'inline-flex items-center gap-1 rounded-[var(--vela-radius-pill)] px-[8px] py-[2px] text-[11px] font-medium',
              isUpdate
                ? 'bg-surface-subtle text-muted'
                : 'bg-live-soft text-live-dot',
            )}
          >
            <Sparkles size={11} aria-hidden="true" />
            <span>
              {isUpdate
                ? t('herdr.skillSuggestion.actionUpdate')
                : t('herdr.skillSuggestion.actionCreate')}
            </span>
          </span>
          <code className="truncate font-mono text-[12.5px] font-semibold text-ink selectable">
            {suggestion.skillName}
          </code>
        </div>
        <button
          type="button"
          data-skill-suggestion-preview-toggle="true"
          aria-expanded={previewOpen}
          className="inline-flex items-center gap-1 rounded-[var(--vela-radius-sm)] border-0 bg-transparent px-1.5 py-0.5 text-[11.5px] font-medium text-muted cursor-default select-none transition-colors duration-micro ease-standard hover:bg-fill-quiet hover:text-ink"
          onClick={() => setPreviewOpen((open) => !open)}
        >
          <span>
            {previewOpen
              ? t('herdr.skillSuggestion.previewHide')
              : t('herdr.skillSuggestion.previewShow')}
          </span>
          <span
            className="inline-flex text-subtle transition-transform duration-[180ms] ease-spring data-[open=true]:rotate-90"
            data-open={previewOpen ? 'true' : 'false'}
            aria-hidden="true"
          >
            <ChevronRight size={13} />
          </span>
        </button>
      </div>

      <p
        className="mt-1.5 mb-0 truncate text-[13px] leading-[1.42] text-ink"
        title={suggestion.skillDescription}
      >
        {suggestion.skillDescription}
      </p>
      {suggestion.reasoning ? (
        <p className="mt-1 mb-0 text-[12px] leading-[1.45] text-muted">
          {suggestion.reasoning}
        </p>
      ) : null}

      <Collapsible open={previewOpen}>
        <div
          data-skill-suggestion-preview="true"
          className="mt-2.5 overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-canvas"
        >
          <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-hairline px-2.5 py-1.5">
            <span className="font-mono text-[11px] font-medium text-muted">
              SKILL.md
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-skill-suggestion-copy="true"
              aria-label={t('herdr.skillSuggestion.copyAria')}
              onClick={handleCopy}
            >
              <CopyIcon copied={copied} size={12} />
              <span>
                {copied ? t('common.action.copied') : t('common.action.copy')}
              </span>
            </Button>
          </div>
          <pre className="m-0 max-h-[220px] overflow-auto px-3 py-2.5 font-mono text-[11px] leading-[1.5] text-ink whitespace-pre-wrap break-words selectable">
            {suggestion.content}
          </pre>
        </div>
      </Collapsible>

      {displayError ? (
        <div
          role="alert"
          data-skill-suggestion-error="true"
          className="mt-2.5 rounded-[8px] bg-accent-soft px-2.5 py-1.5 text-[12px] leading-[1.4] text-accent-ink"
        >
          {displayError}
        </div>
      ) : null}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] leading-[1.35] text-subtle">
          {t('herdr.skillSuggestion.dismissHint')}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-skill-suggestion-dismiss="true"
            disabled={isBusy}
            loading={busyAction === 'dismiss'}
            onClick={() =>
              void runAction(
                'dismiss',
                vela?.herdr?.dismissSkillSuggestion,
                t('herdr.skillSuggestion.dismissFailed'),
              )
            }
          >
            {t('herdr.skillSuggestion.dismissButton')}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-skill-suggestion-accept="true"
            disabled={isBusy}
            loading={busyAction === 'accept'}
            onClick={() =>
              void runAction(
                'accept',
                vela?.herdr?.acceptSkillSuggestion,
                t('herdr.skillSuggestion.saveFailed'),
              )
            }
          >
            {isUpdate
              ? t('herdr.skillSuggestion.updateButton')
              : t('herdr.skillSuggestion.saveButton')}
          </Button>
        </div>
      </div>
    </section>
  )
}
