/**
 * Truth-driven `blocked` approval card for `HerdrChatView`.
 * Captures the live terminal screen (`lines: 0`) whenever `status.state === 'blocked'`
 * and renders only verbatim options (`numbered` / `confirm`), an inline reply box
 * (`text-input`, e.g. `agy` plan review), or a compact interactive `TerminalPane`
 * (`inline-terminal`) — never fabricating options or guessing keys.
 */

import {
  ExternalLink,
  Loader2,
  RefreshCw,
  Terminal as TerminalIcon,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type {
  HerdrApprovalAction,
  HerdrApprovalKind,
  HerdrApprovalSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { styles as cardStyles } from '../components/approval-card-styles.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import { TerminalPane } from './terminal-pane.tsx'
import {
  detectHerdrTerminalEngine,
  formatHerdrEngineLabel,
} from './view-helpers.ts'

export type HerdrApprovalCardProps = {
  terminal: HerdrTerminal
  /** Switches the main stage to interactive `Terminal` mode (present in Tier 1 Chat mode). */
  onExpandTerminal?: () => void
  /** Set when another `TerminalPane` is already visible (Tier 2). */
  hideInlineTerminal?: boolean
  /** Describes where the active `TerminalPane` is shown when `hideInlineTerminal` is true. */
  inlineTerminalLocation?: 'above' | 'drawer'
}

function eyebrowForKind(kind: HerdrApprovalKind, t: TranslateFn): string {
  if (kind === 'question') return t('herdr.approval.eyebrow.question')
  if (kind === 'auth') return t('herdr.approval.eyebrow.auth')
  return t('herdr.approval.eyebrow.permission')
}

export function HerdrApprovalCard({
  terminal,
  onExpandTerminal,
  hideInlineTerminal = false,
  inlineTerminalLocation = 'above',
}: HerdrApprovalCardProps) {
  const { t } = useI18n()
  const blocked = terminal.status?.state === 'blocked'
  const address = terminal.address
  const fgPid = terminal.foreground?.pid ?? null
  const turn = terminal.turn
  const statusMs = terminal.status_ms ?? 0
  const statusKind = terminal.status?.kind ?? null

  const [trackedAddress, setTrackedAddress] = useState(address)
  const [snapshot, setSnapshot] = useState<HerdrApprovalSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [replyText, setReplyText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [staleNotice, setStaleNotice] = useState<string | null>(null)
  const [refreshSeq, setRefreshSeq] = useState(0)

  if (trackedAddress !== address) {
    setTrackedAddress(address)
    setSnapshot(null)
    setLoading(blocked)
    setSubmitting(false)
    setReplyText('')
    setError(null)
    setStaleNotice(null)
  }

  const currentSnapshot = snapshot?.address === address ? snapshot : null

  const refresh = useCallback(() => {
    setRefreshSeq((n) => n + 1)
  }, [])

  const fetchKey = `${address}:${fgPid ?? ''}:${turn}:${statusMs}:${statusKind ?? ''}:${refreshSeq}`

  useEffect(() => {
    if (!blocked) {
      setSnapshot(null)
      setLoading(false)
      setSubmitting(false)
      setError(null)
      setStaleNotice(null)
      return
    }
    let cancelled = false
    const activeKey = fetchKey
    setLoading(true)
    setError(null)
    void vela.herdr
      .getApproval(address)
      .then(
        (next) => {
          if (cancelled || activeKey !== fetchKey) return
          setSnapshot(next)
          setSubmitting(false)
        },
        (cause) => {
          if (cancelled || activeKey !== fetchKey) return
          setError(errorMessage(cause))
          setSubmitting(false)
        },
      )
      .finally(() => {
        if (!cancelled && activeKey === fetchKey) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [blocked, address, fetchKey])

  const submitAction = async (action: HerdrApprovalAction) => {
    if (!currentSnapshot || submitting) return
    setSubmitting(true)
    setError(null)
    setStaleNotice(null)
    try {
      const result = await vela.herdr.resolveApproval({
        terminal: currentSnapshot.address,
        expectedForegroundPid: currentSnapshot.foregroundPid,
        expectedTurn: currentSnapshot.turn,
        action,
      })
      if (!result.ok) {
        if (result.stale) {
          setStaleNotice(t('herdr.approval.staleNotice'))
          setSubmitting(false)
          refresh()
          return
        }
        setError(result.reason)
        setSubmitting(false)
        return
      }
      if (action.kind === 'text') setReplyText('')
      setSubmitting(false)
    } catch (cause) {
      setError(errorMessage(cause))
      setSubmitting(false)
    }
  }

  if (!blocked) return null

  const detectedEngine = detectHerdrTerminalEngine(terminal)
  const engineLabel = formatHerdrEngineLabel(terminal, t)
  const parsed = currentSnapshot?.parsed
  const answerInTerminalButton = onExpandTerminal ? (
    <Button
      variant="secondary"
      size="sm"
      disabled={submitting}
      onClick={onExpandTerminal}
    >
      <TerminalIcon size={13} aria-hidden="true" />
      <span>{t('herdr.approval.answerInTerminal')}</span>
    </Button>
  ) : null

  return (
    <section
      aria-label={t('herdr.approval.sectionAria')}
      data-herdr-approval={address}
      data-herdr-approval-mode={parsed?.mode ?? 'loading'}
      className="flex flex-none flex-col gap-[var(--vela-space-3)] py-3.5 px-4 border-[1.5px] border-accent rounded-[14px] bg-paper"
    >
      <div className={cardStyles.header}>
        <p className={cardStyles.eyebrow}>
          {eyebrowForKind(parsed?.kind ?? 'permission', t)}
        </p>
        <div className={cardStyles.headerMeta}>
          <span
            className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-subtle select-none"
            title={engineLabel}
          >
            <AgentIcon engine={detectedEngine} size={12} />
            <span>{agentDisplayName(detectedEngine)}</span>
          </span>
          <Button
            variant="secondary"
            size="sm"
            aria-label={t('herdr.approval.refreshAria')}
            disabled={loading || submitting}
            onClick={refresh}
          >
            <RefreshCw size={11} aria-hidden="true" />
            <span>{t('common.action.refresh')}</span>
          </Button>
        </div>
      </div>

      {loading && !parsed ? (
        <div className="flex items-center gap-2 text-muted text-[length:var(--vela-text-xs)]">
          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          <span>{t('herdr.approval.readingPrompt')}</span>
        </div>
      ) : null}

      {parsed ? (
        <>
          <h2 className={cardStyles.title}>{parsed.title}</h2>

          {parsed.mode === 'numbered' || parsed.mode === 'confirm' ? (
            <>
              {parsed.screen ? (
                <pre
                  className={cn(
                    cardStyles.payload,
                    'max-h-[200px] overflow-y-auto',
                  )}
                >
                  {parsed.screen}
                </pre>
              ) : null}
              <div className={cardStyles.options}>
                {(parsed.options ?? []).map((option) => (
                  <button
                    key={`${option.label}:${option.keys.join(',')}`}
                    type="button"
                    className={cardStyles.optionButton}
                    disabled={submitting}
                    onClick={() =>
                      void submitAction({ kind: 'keys', keys: option.keys })
                    }
                  >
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
                  </button>
                ))}
              </div>
              {answerInTerminalButton ? (
                <div className={cardStyles.actions}>
                  {answerInTerminalButton}
                </div>
              ) : null}
            </>
          ) : parsed.mode === 'text-input' ? (
            <>
              {parsed.screen ? (
                <pre
                  className={cn(
                    cardStyles.payload,
                    'max-h-[200px] overflow-y-auto',
                  )}
                >
                  {parsed.screen}
                </pre>
              ) : null}
              <form
                className={cardStyles.formRow}
                onSubmit={(event) => {
                  event.preventDefault()
                  const trimmed = replyText.trim()
                  if (!trimmed) return
                  void submitAction({ kind: 'text', text: trimmed })
                }}
              >
                <input
                  type="text"
                  className={cardStyles.textInput}
                  placeholder={t('herdr.approval.responsePlaceholder')}
                  aria-label={t('herdr.approval.responseAria')}
                  value={replyText}
                  disabled={submitting}
                  onChange={(event) => setReplyText(event.target.value)}
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={submitting}
                  disabled={!replyText.trim() || submitting}
                >
                  {t('herdr.approval.send')}
                </Button>
                {answerInTerminalButton}
              </form>
            </>
          ) : hideInlineTerminal ? (
            <p className={cardStyles.reason}>
              {inlineTerminalLocation === 'drawer'
                ? t('herdr.approval.respondInDrawer')
                : t('herdr.approval.respondAbove')}
            </p>
          ) : (
            <>
              <TerminalPane address={address} compact />
              {onExpandTerminal ? (
                <div className={cardStyles.actions}>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={onExpandTerminal}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>{t('herdr.approval.openInTerminal')}</span>
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </>
      ) : null}

      {staleNotice ? (
        <p className={cardStyles.reason} role="status">
          {staleNotice}
        </p>
      ) : null}
      {error ? (
        <p className={cardStyles.error} role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}
