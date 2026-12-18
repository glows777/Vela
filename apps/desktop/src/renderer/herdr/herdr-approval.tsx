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
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { styles as cardStyles } from '../components/approval-card-styles.ts'
import { errorMessage } from '../errors.ts'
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
  /** Opens the right `Terminal` escape-hatch drawer (only present in Tier 1 when drawer is closed). */
  onExpandTerminal?: () => void
  /** Set when another `TerminalPane` is already visible (Tier 2 or open Terminal drawer). */
  hideInlineTerminal?: boolean
  /** Describes where the active `TerminalPane` is shown when `hideInlineTerminal` is true. */
  inlineTerminalLocation?: 'above' | 'drawer'
}

function eyebrowForKind(kind: HerdrApprovalKind): string {
  if (kind === 'question') return 'Agent question'
  if (kind === 'auth') return 'Authentication required'
  return 'Permission required'
}

export function HerdrApprovalCard({
  terminal,
  onExpandTerminal,
  hideInlineTerminal = false,
  inlineTerminalLocation = 'above',
}: HerdrApprovalCardProps) {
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
          setStaleNotice('Screen changed — refreshed prompt.')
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
  const engineLabel = formatHerdrEngineLabel(terminal)
  const parsed = currentSnapshot?.parsed

  return (
    <section
      aria-label="Approval required"
      data-herdr-approval={address}
      data-herdr-approval-mode={parsed?.mode ?? 'loading'}
      className={cn(
        'flex flex-none flex-col gap-[var(--vela-space-3)] py-3.5 px-4 border border-hairline border-l-[3px] border-l-accent rounded-[14px] bg-paper',
      )}
    >
      <div className={cardStyles.header}>
        <p className={cardStyles.eyebrow}>
          {eyebrowForKind(parsed?.kind ?? 'permission')}
        </p>
        <div className={cardStyles.headerMeta}>
          <span
            className={cn(
              cardStyles.toolChip,
              'inline-flex items-center gap-1.5',
            )}
            title={engineLabel}
          >
            <AgentIcon engine={detectedEngine} size={12} />
            <span>{agentDisplayName(detectedEngine)}</span>
          </span>
          <button
            type="button"
            aria-label="Refresh prompt"
            className="inline-flex items-center gap-1 h-6 px-2 border border-hairline rounded-[var(--vela-radius-pill)] bg-canvas text-muted text-[11px] hover:bg-menu-hover hover:text-ink disabled:opacity-50"
            disabled={loading || submitting}
            onClick={refresh}
          >
            <RefreshCw size={11} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {loading && !parsed ? (
        <div className="flex items-center gap-2 text-muted text-[length:var(--vela-text-xs)]">
          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          <span>Reading terminal prompt…</span>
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
                        <span className={cardStyles.recommended}>Default</span>
                      ) : null}
                    </span>
                  </button>
                ))}
              </div>
              {onExpandTerminal ? (
                <div className={cardStyles.actions}>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={submitting}
                    onClick={onExpandTerminal}
                  >
                    <TerminalIcon size={13} aria-hidden="true" />
                    <span>Answer in Terminal</span>
                  </Button>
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
                  placeholder="Type your response or feedback…"
                  aria-label="Approval response"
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
                  Send
                </Button>
                {onExpandTerminal ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={submitting}
                    onClick={onExpandTerminal}
                  >
                    <TerminalIcon size={13} aria-hidden="true" />
                    <span>Answer in Terminal</span>
                  </Button>
                ) : null}
              </form>
            </>
          ) : hideInlineTerminal ? (
            <p className={cardStyles.reason}>
              {inlineTerminalLocation === 'drawer'
                ? 'Respond directly in the Terminal drawer.'
                : 'Respond directly in the live terminal above.'}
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
                    <span>Expand to drawer</span>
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
