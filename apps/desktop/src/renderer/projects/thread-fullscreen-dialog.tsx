/**
 * Fullscreen Thread Session Dialog (`⤢`):
 * `calc(100vw - 28px) x calc(100vh - 28px)` (`max-width: 1520px`, `16px` radius,
 * frosted backdrop, `Esc` closes back to Project) mounting REAL `<HerdrChatView />`
 * directly with ZERO duplicated Diff or Terminal UI.
 */

import { CheckCircle2, Loader2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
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

/**
 * Determines whether opening a Project thread (in-place drill-down or Fullscreen `⤢`)
 * should automatically invoke `wakeThread`. Closed (`done` / `finished`), sleeping,
 * or 0-PTY reclaimed threads auto-resume when clicked; live non-sleeping threads stay as-is.
 */
export function shouldAutoWakeProjectThread({
  thread,
  terminal,
  sleeping,
}: {
  thread: Pick<ProjectThreadRef, 'id' | 'status'> | null
  terminal?: Pick<HerdrTerminal, 'state'>
  sleeping?: boolean
}): boolean {
  if (!thread) return false
  if (sleeping) return true
  if (!terminal) return true
  return terminal.state !== 'live'
}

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
  const attemptedWakeKeyRef = useRef<string | null>(null)
  const currentKeyRef = useRef<string | null>(null)
  const resolvedLocallyRef = useRef(false)
  const mountedRef = useRef(true)
  const open = thread !== null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useOverlayLayer({
    id: 'project-thread-fullscreen-dialog',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    onDismiss: onClose,
  })

  const threadId = thread?.id ?? null
  const threadStatus = thread?.status ?? null
  const terminalState = terminal?.state
  const isSleeping = Boolean(
    thread && herdrSnapshot?.sleeping?.[thread.terminalAddress],
  )

  useEffect(() => {
    if (!threadId || !threadStatus) {
      attemptedWakeKeyRef.current = null
      currentKeyRef.current = null
      resolvedLocallyRef.current = false
      setWaking(false)
      setWakeError(null)
      return
    }
    const attemptKey = `${projectSlug}:${threadId}`
    if (currentKeyRef.current !== attemptKey) {
      currentKeyRef.current = attemptKey
      resolvedLocallyRef.current = false
    }
    if (resolvedLocallyRef.current) return
    if (attemptedWakeKeyRef.current === attemptKey) return
    const shouldWake = shouldAutoWakeProjectThread({
      thread: { id: threadId, status: threadStatus },
      terminal: terminalState ? { state: terminalState } : undefined,
      sleeping: isSleeping,
    })
    attemptedWakeKeyRef.current = attemptKey
    if (!shouldWake) {
      setWaking(false)
      setWakeError(null)
      return
    }

    setWaking(true)
    setWakeError(null)
    void wakeProjectThreadV2(projectSlug, threadId)
      .catch((cause) => {
        if (mountedRef.current && currentKeyRef.current === attemptKey) {
          setWakeError(errorMessage(cause))
        }
      })
      .finally(() => {
        if (mountedRef.current && currentKeyRef.current === attemptKey) {
          setWaking(false)
        }
      })
  }, [projectSlug, threadId, threadStatus, terminalState, isSleeping])

  if (!thread) return null

  const handleResolve = async () => {
    resolvedLocallyRef.current = true
    try {
      await resolveProjectThreadV2(projectSlug, thread.id)
      onClose()
    } catch (cause) {
      resolvedLocallyRef.current = false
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
            foldLeadingForwardedPrompt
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
                  <p
                    className="m-0 text-accent-ink"
                    role="alert"
                    data-fullscreen-wake-error={thread.id}
                  >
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
