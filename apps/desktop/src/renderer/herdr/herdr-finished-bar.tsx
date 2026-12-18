/**
 * Read-only finished terminal lifecycle UI for `HerdrChatView`:
 * - `HerdrFinishedBar`: exit status summary, "New agent here" prefilled relaunch, and `terminal.rm` cleanup.
 * - `HerdrFinishedScreen`: read-only `terminal.read` snapshot for unbound finished terminals
 *   (avoiding a failing `terminal.attach` against non-live terminals).
 */

import { CheckCircle2, Loader2, Plus, Trash2, XCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import { errorMessage } from '../errors.ts'
import { formatApprovalAge } from '../format.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { getHerdrBridge } from './herdr-store.ts'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import { buildNewAgentPrefillForTerminal } from './use-herdr-shortcuts.ts'
import { detectHerdrTerminalEngine } from './view-helpers.ts'

const RELAUNCHABLE_ENGINES = new Set([
  'claude',
  'agy',
  'codex',
  'pi',
  'vela',
  'zsh',
])

export function formatFinishedSummary(terminal: HerdrTerminal): {
  label: string
  failed: boolean
} {
  const parts: string[] = []
  let failed = false
  if (terminal.exit_code !== null) {
    if (terminal.exit_code === 0) {
      parts.push('Finished · exit 0')
    } else {
      parts.push(`Exited · code ${terminal.exit_code}`)
      failed = true
    }
  } else if (terminal.signal !== null) {
    parts.push(`Stopped · signal ${terminal.signal}`)
    failed = true
  } else if (terminal.reason) {
    parts.push(`Finished · ${terminal.reason}`)
    failed = terminal.reason !== 'exited'
  } else {
    parts.push('Finished')
  }

  if (terminal.finished_ms) {
    const ago = formatApprovalAge(new Date(terminal.finished_ms).toISOString())
    if (ago) parts.push(ago)
  }

  return { label: parts.join(' · '), failed }
}

export function buildRelaunchPrefill(
  terminal: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): NewAgentPrefill {
  const base = buildNewAgentPrefillForTerminal(terminal, snapshot)
  const detected = detectHerdrTerminalEngine(terminal)
  return {
    ...base,
    ...(detected && RELAUNCHABLE_ENGINES.has(detected)
      ? { agent: detected }
      : {}),
  }
}

export function HerdrFinishedBar({
  terminal,
  snapshot,
  onNewAgent,
  onRemoved,
}: {
  terminal: HerdrTerminal
  snapshot?: HerdrSnapshot
  onNewAgent?: (prefill?: NewAgentPrefill) => void
  onRemoved?: () => void
}) {
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const summary = formatFinishedSummary(terminal)

  const handleRemove = async () => {
    const bridge = getHerdrBridge()
    if (!bridge || removing) return
    setRemoving(true)
    setError(null)
    try {
      await bridge.rm(terminal.address)
      onRemoved?.()
    } catch (cause) {
      setError(errorMessage(cause))
      setRemoving(false)
    }
  }

  return (
    <div
      className="flex flex-col gap-2 px-4 py-3 rounded-paper border border-hairline bg-paper text-ink"
      data-herdr-finished-bar={terminal.address}
      role="status"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2 min-w-0">
          {summary.failed ? (
            <XCircle
              size={15}
              className="flex-none text-accent-ink"
              aria-hidden="true"
            />
          ) : (
            <CheckCircle2
              size={15}
              className="flex-none text-teal"
              aria-hidden="true"
            />
          )}
          <div className="flex flex-col min-w-0">
            <span className="text-[length:var(--vela-text-sm)] font-medium text-ink truncate">
              {summary.label}
            </span>
            <span className="text-[length:var(--vela-text-xs)] text-muted">
              This terminal is no longer running. Transcript and output remain
              read-only.
            </span>
          </div>
        </div>
        <div className="flex flex-none items-center gap-2">
          {onNewAgent ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={removing}
              onClick={() =>
                onNewAgent(buildRelaunchPrefill(terminal, snapshot))
              }
            >
              <Plus size={13} aria-hidden="true" />
              <span>New agent here</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={removing}
            disabled={removing}
            onClick={() => void handleRemove()}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>Remove</span>
          </Button>
        </div>
      </div>
      {error ? (
        <p
          className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  )
}

export function HerdrFinishedScreen({ address }: { address: string }) {
  const [loading, setLoading] = useState(true)
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setText(null)
    setError(null)
    void vela.herdr
      .readScreen(address)
      .then(
        (res) => {
          if (cancelled) return
          setText(res.text)
        },
        (cause) => {
          if (cancelled) return
          setError(errorMessage(cause))
        },
      )
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [address])

  return (
    <div
      className="flex flex-1 flex-col min-h-0 px-4 py-3"
      data-herdr-finished-screen={address}
    >
      {loading ? (
        <div
          className="flex flex-1 items-center justify-center gap-2 text-muted text-[length:var(--vela-text-sm)]"
          role="status"
          aria-busy="true"
        >
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
          <span>Loading final terminal output…</span>
        </div>
      ) : error ? (
        <div
          className="p-3 rounded-inner border border-hairline bg-paper text-accent-ink text-[length:var(--vela-text-xs)]"
          role="alert"
        >
          {error}
        </div>
      ) : text && text.trim().length > 0 ? (
        <pre className="m-0 flex-1 min-h-0 overflow-auto p-3.5 rounded-inner border border-hairline bg-inverse text-on-inverse font-mono text-[12.5px] leading-[1.45] whitespace-pre-wrap break-words">
          {text}
        </pre>
      ) : (
        <div className="flex flex-1 items-center justify-center text-muted text-[length:var(--vela-text-sm)]">
          No terminal output recorded.
        </div>
      )}
    </div>
  )
}
