/**
 * Calm Paper & Ink recovery banner rendered when a live coding agent has
 * abnormally exited or disconnected back to a bare interactive shell.
 */

import { Loader2, RotateCw, Terminal, Unplug } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  type HerdrDisconnectedInfo,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { hasResumableHerdrSession } from '../../shared/herdr-resume.ts'
import { agentDisplayName } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { getHerdrBridge } from './herdr-store.ts'

const RESUMABLE_ENGINES = new Set(['claude', 'codex', 'agy', 'pi', 'vela'])

function canReconnectDisconnected(
  terminal: HerdrTerminal,
  disconnected: HerdrDisconnectedInfo,
): boolean {
  const norm = normalizeHerdrEngine(disconnected.agent)
  if (disconnected.sessionId && norm && RESUMABLE_ENGINES.has(norm)) {
    return true
  }
  return hasResumableHerdrSession(terminal)
}

export function HerdrDisconnectedBanner({
  terminal,
  disconnected,
  compact = false,
  onOpenTerminal,
  onReconnected,
}: {
  terminal: HerdrTerminal
  disconnected: HerdrDisconnectedInfo
  compact?: boolean
  onOpenTerminal?: () => void
  onReconnected?: (terminal: HerdrTerminal, reused: boolean) => void
}) {
  const { t } = useI18n()
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)
  const [reconnecting, setReconnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const latestAddressRef = useRef(terminal.address)
  latestAddressRef.current = terminal.address

  useEffect(() => {
    latestAddressRef.current = terminal.address
    return () => {
      latestAddressRef.current = ''
    }
  }, [terminal.address])

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setReconnecting(false)
    setError(null)
  }

  const agentLabel = agentDisplayName(disconnected.agent)
  const headline = t('herdr.disconnected.title', { agent: agentLabel })
  const showReconnect = canReconnectDisconnected(terminal, disconnected)

  const handleReconnect = async () => {
    const bridge = getHerdrBridge()
    if (!bridge?.reconnectDisconnected || reconnecting) return
    const targetAddress = terminal.address
    setReconnecting(true)
    setError(null)
    try {
      const res = await bridge.reconnectDisconnected(targetAddress)
      if (latestAddressRef.current !== targetAddress) return
      if (res.reconnected) {
        onReconnected?.(res.terminal, res.mode !== 'relaunch')
      } else if (res.reason === 'no_session') {
        setError(t('herdr.disconnected.noSession'))
      } else if (res.reason === 'reconnect_timeout') {
        setError(t('herdr.disconnected.reconnectTimeout'))
      } else {
        setError(t('herdr.disconnected.reconnectFailed'))
      }
    } catch (cause) {
      if (latestAddressRef.current === targetAddress) {
        setError(errorMessage(cause) || t('herdr.disconnected.reconnectFailed'))
      }
    } finally {
      if (latestAddressRef.current === targetAddress) setReconnecting(false)
    }
  }

  return (
    <div
      className={cn(
        'flex flex-col gap-1.5 rounded-paper border border-hairline bg-paper text-ink',
        compact ? 'px-3 py-2' : 'px-4 py-3',
      )}
      data-herdr-disconnected-banner={terminal.address}
      data-disconnected-agent={disconnected.agent}
      role="status"
      aria-label={t('herdr.disconnected.bannerAria')}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          {reconnecting ? (
            <Loader2
              size={14}
              className="mt-0.5 flex-none animate-spin text-muted"
              aria-hidden="true"
            />
          ) : (
            <Unplug
              size={14}
              className="mt-0.5 flex-none text-accent-ink"
              aria-hidden="true"
            />
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-[length:var(--vela-text-sm)] font-medium leading-[1.3] text-ink">
              {headline}
            </span>
            <span
              className="truncate text-[length:var(--vela-text-xs)] leading-[1.35] text-muted"
              title={disconnected.reason}
              data-disconnected-reason="true"
            >
              {disconnected.reason}
            </span>
            {!compact && disconnected.command ? (
              <code
                className="mt-0.5 max-w-full truncate font-mono text-[11px] leading-[1.3] text-subtle"
                title={disconnected.command}
                data-disconnected-command="true"
              >
                {disconnected.command}
              </code>
            ) : null}
          </div>
        </div>
        <div className="flex flex-none items-center gap-2">
          {showReconnect ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={reconnecting}
              disabled={reconnecting}
              data-herdr-reconnect-btn={terminal.address}
              onClick={() => void handleReconnect()}
            >
              <RotateCw size={12} aria-hidden="true" />
              <span>
                {reconnecting
                  ? t('herdr.disconnected.reconnecting')
                  : t('herdr.disconnected.reconnect')}
              </span>
            </Button>
          ) : null}
          {onOpenTerminal ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={reconnecting}
              data-herdr-disconnected-terminal-btn={terminal.address}
              onClick={onOpenTerminal}
            >
              <Terminal size={12} aria-hidden="true" />
              <span>{t('herdr.disconnected.openTerminal')}</span>
            </Button>
          ) : null}
        </div>
      </div>
      {error ? (
        <p
          className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
          role="alert"
          data-disconnected-error="true"
        >
          {error}
        </p>
      ) : null}
    </div>
  )
}

export function useHerdrReconnectHandler(
  address: string,
  isDisconnected: boolean,
  refreshTranscript: () => Promise<void>,
  onResumeTerminal?: (terminal: HerdrTerminal, reused: boolean) => void,
) {
  return useCallback(
    (next: HerdrTerminal, reused: boolean) => {
      if (isDisconnected && reused && next.address === address) {
        void refreshTranscript()
        return
      }
      onResumeTerminal?.(next, reused)
    },
    [address, isDisconnected, refreshTranscript, onResumeTerminal],
  )
}
