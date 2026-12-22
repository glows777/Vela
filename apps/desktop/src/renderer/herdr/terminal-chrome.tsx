/**
 * Status, link-error, and `Fit width` overlay chrome for `TerminalPane`.
 */

import { MoveHorizontal, X } from 'lucide-react'
import { cn } from '../ui/cn.ts'
import { terminalStyles as styles } from './herdr-chat-styles.ts'
import type { TerminalAttachStatus } from './terminal-attach-hook.ts'
import type { ResolvedTerminalSurface } from './terminal-theme.ts'
import type { TerminalOverflowInfo } from './terminal-viewport-helpers.ts'

export function TerminalPaneChrome({
  status,
  statusDetail,
  linkError,
  surface,
  showFitPill,
  overflow,
  onReconnect,
  onDismissLinkError,
  onFitWidth,
}: {
  status: TerminalAttachStatus
  statusDetail: string
  linkError: string
  surface: ResolvedTerminalSurface
  showFitPill: boolean
  overflow: TerminalOverflowInfo | null
  onReconnect: () => void
  onDismissLinkError: () => void
  onFitWidth: () => void
}) {
  return (
    <>
      {status !== 'attached' ? (
        <div
          className={cn(
            styles.statusBar,
            status === 'connecting' && styles.statusBarOverlay,
          )}
          role="status"
          style={{
            backgroundColor: surface.raisedBackground,
            borderBottomColor: surface.borderColor,
            color: surface.mutedForeground,
          }}
        >
          <span
            className={styles.statusText}
            style={{ color: surface.mutedForeground }}
          >
            {status === 'connecting'
              ? 'Connecting…'
              : statusDetail || 'Disconnected'}
          </span>
          {status === 'closed' || status === 'error' ? (
            <button
              type="button"
              className={styles.reconnectBtn}
              style={{
                borderColor: surface.borderColor,
                color: surface.foreground,
              }}
              onClick={onReconnect}
            >
              Reconnect
            </button>
          ) : null}
        </div>
      ) : null}
      {linkError ? (
        <div
          className={styles.statusBar}
          role="alert"
          data-terminal-link-error="true"
          style={{
            backgroundColor: surface.raisedBackground,
            borderBottomColor: surface.borderColor,
            color: surface.foreground,
          }}
        >
          <span
            className={styles.statusText}
            style={{ color: surface.foreground }}
          >
            {linkError}
          </span>
          <button
            type="button"
            className={styles.findBtn}
            style={{ color: surface.mutedForeground }}
            aria-label="Dismiss link error"
            onClick={onDismissLinkError}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {showFitPill && overflow !== null ? (
        <button
          type="button"
          className={styles.fitPill}
          style={{
            backgroundColor: surface.raisedBackground,
            borderColor: surface.borderColor,
            color: surface.mutedForeground,
          }}
          data-terminal-fit-pill="true"
          data-terminal-overflow-cols={String(overflow.cols)}
          data-terminal-overflow-rows={String(overflow.rows)}
          title={`Terminal is ${overflow.cols}×${overflow.rows} (${overflow.cols} columns) — click to fit this pane`}
          aria-label={`Fit width (${overflow.cols} columns)`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={onFitWidth}
        >
          <MoveHorizontal size={11} aria-hidden="true" />
          <span>Fit width</span>
        </button>
      ) : null}
    </>
  )
}
