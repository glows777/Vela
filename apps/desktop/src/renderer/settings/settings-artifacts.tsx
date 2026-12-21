/**
 * `Settings › Artifacts` section: calm connection overview and manual reconnect /
 * start controls for the optional local shared artifact service (`window.vela.openArtifacts`).
 * Never exposes internal transport or protocol plumbing terms in primary UI copy.
 */

import { Play, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { OpenArtifactsStatus } from '../../shared/open-artifacts.ts'
import {
  reconnectOpenArtifacts,
  useOpenArtifactsStatus,
} from '../artifacts/open-artifacts-store.ts'
import { errorMessage } from '../errors.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

function describeStatus(status: OpenArtifactsStatus): {
  label: string
  detail: string
  connected: boolean
} {
  if (status.state === 'connected') {
    const version = status.version ? ` · v${status.version}` : ''
    if (status.error) {
      return {
        label: `Connected${version} · Sync issue`,
        detail: status.error,
        connected: false,
      }
    }
    return {
      label: `Connected${version}`,
      detail:
        'Synced with active sessions. Shared interactive documents open right beside chat.',
      connected: true,
    }
  }
  if (status.state === 'disabled') {
    return {
      label: 'Disabled',
      detail:
        'Disabled in this environment. Built-in diagrams, web previews, and file previews remain available.',
      connected: false,
    }
  }
  if (status.state === 'error') {
    return {
      label: 'Connection error',
      detail:
        status.error ||
        'Could not reach the local artifact service. Try reconnecting or starting it again.',
      connected: false,
    }
  }
  if (status.canStart === false) {
    return {
      label: 'Not installed',
      detail:
        'No local artifact service runtime was found on this computer. Built-in diagrams, web previews, and workspace file previews continue to work normally.',
      connected: false,
    }
  }
  return {
    label: 'Not running',
    detail:
      'Built-in artifact service is ready to start. Diagrams, web previews, and workspace file previews already work offline.',
    connected: false,
  }
}

export function SettingsArtifacts() {
  const { status, cards } = useOpenArtifactsStatus()
  const [busyAction, setBusyAction] = useState<'reconnect' | 'start' | null>(
    null,
  )
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const summary = describeStatus(status)
  const bridge = vela?.openArtifacts
  const canReconnect =
    status.state !== 'disabled' && typeof bridge?.reconnect === 'function'
  const showStart =
    canReconnect &&
    status.canStart !== false &&
    (status.state === 'offline' || status.state === 'error')

  const runReconnect = async (start: boolean) => {
    if (!bridge || typeof bridge.reconnect !== 'function') return
    setBusyAction(start ? 'start' : 'reconnect')
    setError(null)
    try {
      await reconnectOpenArtifacts(start)
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setBusyAction(null)
    }
  }

  return (
    <div data-settings-artifacts="true" className="flex flex-col gap-[10px]">
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>Artifacts</h2>
          <p className={styles.note}>
            Preview diagrams, interactive apps, and shared documents alongside
            your conversations.
          </p>
        </div>
        <div className="flex flex-none items-center gap-2">
          {showStart ? (
            <Button
              variant="primary"
              size="sm"
              loading={busyAction === 'start'}
              disabled={busyAction !== null}
              onClick={() => void runReconnect(true)}
            >
              <Play size={12.5} aria-hidden="true" />
              <span>Start service</span>
            </Button>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            loading={busyAction === 'reconnect'}
            disabled={!canReconnect || busyAction !== null}
            onClick={() => void runReconnect(false)}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>Reconnect</span>
          </Button>
        </div>
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      <p className={styles.groupLabel}>Shared artifact service</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>Status</span>
              <span
                data-artifacts-service-status={status.state}
                className={cn(
                  styles.badge,
                  summary.connected && styles.badgeDefault,
                )}
              >
                {summary.label}
              </span>
            </div>
            <span className={styles.cardSub}>{summary.detail}</span>
          </div>
        </div>
        {status.state === 'connected' ? (
          <div className={styles.cardRow}>
            <div className={styles.cardMain}>
              <span className={styles.cardTitle}>Synced artifacts</span>
              <span className={styles.cardSub}>
                {cards.length === 0
                  ? 'No shared artifacts in active sessions yet.'
                  : cards.length === 1
                    ? '1 shared artifact available.'
                    : `${cards.length} shared artifacts available.`}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      <p className={styles.groupLabel}>Built-in previews</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <span className={styles.cardTitle}>
              Diagrams, interactive web apps &amp; workspace files
            </span>
            <span className={styles.cardSub}>
              Always available offline with strict isolation. External network
              access for interactive previews is blocked by default and can be
              toggled per artifact from its overflow menu.
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
