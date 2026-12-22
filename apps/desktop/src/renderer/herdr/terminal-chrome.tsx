/**
 * Status, link-error, and `Fit width` overlay chrome for `TerminalPane`.
 */

import { MoveHorizontal, X } from 'lucide-react'
import { useI18n } from '../i18n.tsx'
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
  const { t } = useI18n()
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
              ? t('herdr.terminal.connecting')
              : statusDetail || t('herdr.terminal.disconnected')}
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
              {t('herdr.terminal.reconnect')}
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
            aria-label={t('herdr.terminal.dismissLinkErrorAria')}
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
          title={t('herdr.terminal.fitWidthTitle', {
            cols: overflow.cols,
            rows: overflow.rows,
          })}
          aria-label={t('herdr.terminal.fitWidthAria', { cols: overflow.cols })}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={onFitWidth}
        >
          <MoveHorizontal size={11} aria-hidden="true" />
          <span>{t('herdr.terminal.fitWidth')}</span>
        </button>
      ) : null}
    </>
  )
}
