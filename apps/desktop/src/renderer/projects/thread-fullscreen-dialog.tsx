/**
 * Fullscreen Thread Session Dialog (`⤢`):
 * `calc(100vw - 28px) x calc(100vh - 28px)` (`max-width: 1520px`, `16px` radius,
 * frosted backdrop, `Esc` closes back to Project) mounting REAL `<HerdrChatView />`
 * directly with ZERO duplicated Diff or Terminal UI.
 */

import { CheckCircle2, Loader2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import { HerdrChatView } from '../herdr/herdr-chat-view.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { projectStyles as styles } from './project-styles.ts'
import {
  resolveProjectThreadV2,
  wakeProjectThreadV2,
} from './projects-actions.ts'

export function ThreadFullscreenDialog({
  projectSlug,
  thread,
  terminal,
  herdrSnapshot,
  isMac,
  onClose,
}: {
  projectSlug: string
  thread: ProjectThreadRef | null
  terminal?: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  isMac: boolean
  onClose: () => void
}) {
  const { t } = useI18n()
  const [waking, setWaking] = useState(false)
  const [wakeError, setWakeError] = useState<string | null>(null)
  const open = thread !== null

  useOverlayLayer({
    id: 'project-thread-fullscreen-dialog',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    onDismiss: onClose,
  })

  useEffect(() => {
    if (!thread) {
      setWaking(false)
      setWakeError(null)
      return
    }
    if (terminal?.state === 'live') {
      setWaking(false)
      setWakeError(null)
      return
    }
    let cancelled = false
    setWaking(true)
    setWakeError(null)
    void wakeProjectThreadV2(projectSlug, thread.id)
      .catch((cause) => {
        if (!cancelled) setWakeError(errorMessage(cause))
      })
      .finally(() => {
        if (!cancelled) setWaking(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectSlug, thread, terminal?.state])

  if (!thread) return null

  const handleResolve = async () => {
    try {
      await resolveProjectThreadV2(projectSlug, thread.id)
      onClose()
    } catch (cause) {
      setWakeError(errorMessage(cause))
    }
  }

  const extraTopbarControls = (
    <>
      <span
        className="h-3.5 w-px flex-none bg-hairline mx-0.5"
        aria-hidden="true"
      />
      <button
        type="button"
        className={styles.iconBtn}
        disabled={thread.status === 'done'}
        aria-label={t('projects.v2.thread.resolve')}
        title={t('projects.v2.thread.resolve')}
        data-fullscreen-resolve-btn={thread.id}
        onClick={() => void handleResolve()}
      >
        <CheckCircle2 size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.iconBtn}
        aria-label={t('projects.v2.fullscreen.closeAria')}
        title={t('projects.v2.fullscreen.closeAria')}
        data-fullscreen-close-btn="true"
        onClick={onClose}
      >
        <X size={15} aria-hidden="true" />
      </button>
    </>
  )

  return (
    <div
      className={styles.fullscreenBackdrop}
      data-thread-fullscreen-backdrop="true"
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={t('projects.v2.fullscreen.closeAria')}
        className="fixed inset-0 border-0 bg-transparent p-0"
        onClick={onClose}
      />
      <div
        className={`relative z-10 ${styles.fullscreenDialog}`}
        role="dialog"
        aria-modal="true"
        aria-label={thread.title}
        data-overlay-layer="dialog"
        data-state="open"
        data-thread-fullscreen-dialog={thread.id}
      >
        {terminal ? (
          <HerdrChatView
            terminal={terminal}
            snapshot={herdrSnapshot}
            herdrAppAvailable={herdrSnapshot?.herdrAppAvailable}
            isMac={isMac}
            allowShortcutsInDialog
            topbarExtraRight={extraTopbarControls}
            onRemoved={onClose}
          />
        ) : (
          <div className="flex flex-1 flex-col min-h-0">
            <header className="flex flex-none items-center justify-between h-[52px] px-4 border-b border-b-hairline bg-canvas">
              <h2 className="m-0 text-[15px] font-semibold text-ink truncate">
                {thread.title}
              </h2>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={t('projects.v2.fullscreen.closeAria')}
                onClick={onClose}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </header>
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted text-[13px]">
              {waking ? (
                <>
                  <Loader2
                    size={16}
                    className="animate-spin"
                    aria-hidden="true"
                  />
                  <span>{t('projects.v2.fullscreen.waking')}</span>
                </>
              ) : wakeError ? (
                <>
                  <p className="m-0 text-accent-ink" role="alert">
                    {wakeError}
                  </p>
                  <Button variant="secondary" size="sm" onClick={onClose}>
                    {t('common.dialog.close')}
                  </Button>
                </>
              ) : (
                <p className="m-0">{t('projects.v2.fullscreen.unavailable')}</p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
