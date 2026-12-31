/** Manual transcript picker banner shown for unbound bindable Herdr agent terminals. */

import { ChevronDown, Link2, Loader2 } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { HerdrTranscriptCandidate } from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { hasUnmanagedOpenDialog, useOverlayLayer } from '../ui/overlay-stack.ts'

const BINDABLE_ENGINES = new Set(['claude', 'agy', 'pi', 'codex', 'vela'])

function shortSessionId(sessionId: string): string {
  return sessionId.length > 10 ? sessionId.slice(0, 8) : sessionId
}

function folderBasename(cwd?: string): string {
  if (!cwd) return ''
  const norm = cwd.trim().replaceAll('\\', '/')
  if (!norm) return ''
  const stripped = norm.length > 1 ? norm.replace(/\/+$/, '') : norm
  const idx = stripped.lastIndexOf('/')
  return idx >= 0 ? stripped.slice(idx + 1) : stripped
}

export function formatBindCandidateDisplay(item: HerdrTranscriptCandidate): {
  primary: string
  meta: string
  tooltip: string
} {
  const shortId = shortSessionId(item.sessionId)
  const folder = folderBasename(item.cwd)
  const title = item.title?.trim() ?? ''
  return {
    primary: title || shortId,
    meta: title ? [shortId, folder].filter(Boolean).join(' · ') : folder,
    tooltip: [title || undefined, item.sessionId, item.cwd, item.path]
      .filter(Boolean)
      .join('\n'),
  }
}

function formatCandidateTime(t: TranslateFn, updatedAtMs?: number): string {
  if (!updatedAtMs || !Number.isFinite(updatedAtMs)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - updatedAtMs) / 1000))
  if (diffSec < 60) return t('herdr.bind.time.justNow')
  if (diffSec < 3600)
    return t('herdr.bind.time.minutesAgo', { count: Math.floor(diffSec / 60) })
  if (diffSec < 86_400)
    return t('herdr.bind.time.hoursAgo', { count: Math.floor(diffSec / 3600) })
  return t('herdr.bind.time.daysAgo', { count: Math.floor(diffSec / 86_400) })
}

export function HerdrBindBanner({
  engine,
  reason,
  listCandidates,
  onBind,
}: {
  engine: string
  reason?: string
  listCandidates: () => Promise<HerdrTranscriptCandidate[]>
  onBind: (sessionId: string, path: string) => Promise<void>
}) {
  const { t } = useI18n()
  const bannerId = useId()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [candidates, setCandidates] = useState<HerdrTranscriptCandidate[]>([])
  const [error, setError] = useState<string | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)

  useOverlayLayer({
    id: `herdr-bind-banner-${bannerId}`,
    kind: 'popover',
    active: open,
    blocksAppShortcuts: false,
    canDismiss: () => !hasUnmanagedOpenDialog(),
    onDismiss: () => setOpen(false),
  })

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        event.target instanceof Node &&
        !wrapRef.current.contains(event.target)
      ) {
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('mousedown', onDown)
    }
  }, [open])

  if (!BINDABLE_ENGINES.has(engine)) return null

  const handleToggle = async () => {
    if (open) {
      setOpen(false)
      return
    }
    setOpen(true)
    setBusy(true)
    setError(null)
    try {
      setCandidates(await listCandidates())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleSelect = async (candidate: HerdrTranscriptCandidate) => {
    setBusy(true)
    setError(null)
    try {
      await onBind(candidate.sessionId, candidate.path)
      setOpen(false)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const isSessionNotSaved = reason === 'session_not_saved'

  return (
    <div
      ref={wrapRef}
      data-bind-reason={reason}
      className="relative flex items-center justify-between gap-3 px-3 py-2 rounded-inner border border-hairline bg-paper text-[12px] text-muted"
    >
      <div className="flex items-center gap-2 min-w-0">
        <Link2 size={13} className="flex-none text-subtle" aria-hidden="true" />
        <span className="truncate">
          {isSessionNotSaved
            ? t('herdr.bind.sessionNotSaved', { engine })
            : t('herdr.bind.bannerMessage', { engine })}
        </span>
      </div>
      {!isSessionNotSaved ? (
        <Button
          variant="secondary"
          size="sm"
          className="flex-none gap-1"
          aria-expanded={open}
          onClick={() => void handleToggle()}
        >
          <span>{t('herdr.bind.button')}</span>
          <ChevronDown size={12} aria-hidden="true" />
        </Button>
      ) : null}

      {open ? (
        <div
          className="absolute right-0 top-[calc(100%+6px)] z-20 w-[380px] max-h-[300px] overflow-y-auto p-1.5 rounded-inner border border-paper-edge bg-paper shadow-popover"
          role="dialog"
          data-overlay-layer="popover"
          aria-label={t('herdr.bind.button')}
        >
          {busy ? (
            <div className="flex items-center gap-2 px-2.5 py-3 text-muted text-[12px]">
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              <span>{t('herdr.bind.loadingSessions')}</span>
            </div>
          ) : error ? (
            <div className="px-2.5 py-2 text-accent-ink text-[12px]">
              {error}
            </div>
          ) : candidates.length === 0 ? (
            <div className="px-2.5 py-3 text-muted text-[12px]">
              {t('herdr.bind.noSessions', { engine })}
            </div>
          ) : (
            candidates.map((item) => {
              const display = formatBindCandidateDisplay(item)
              return (
                <button
                  key={`${item.sessionId}:${item.path}`}
                  type="button"
                  title={display.tooltip}
                  className="flex flex-col gap-0.5 w-full text-left px-2.5 py-2 rounded-[var(--vela-radius-sm)] hover:bg-menu-hover"
                  onClick={() => void handleSelect(item)}
                >
                  <div className="flex items-center justify-between gap-2 text-[12px] text-ink font-medium">
                    <span className="truncate">{display.primary}</span>
                    {item.updatedAtMs ? (
                      <span className="flex-none font-mono text-[10.5px] text-subtle">
                        {formatCandidateTime(t, item.updatedAtMs)}
                      </span>
                    ) : null}
                  </div>
                  {display.meta ? (
                    <span className="font-mono text-[10.5px] text-muted truncate">
                      {display.meta}
                    </span>
                  ) : null}
                </button>
              )
            })
          )}
        </div>
      ) : null}
    </div>
  )
}
