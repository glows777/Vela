/**
 * Native Paper & Ink GUI Rewind dialog for Herdr Chat (`herdr-rewind-dialog.tsx`):
 * - Triggerable per-message (`Rewind to here`) or via `/rewind` in Composer.
 * - Checkpoint selector (newest first, keyboard ↑/↓/↵).
 * - 3 explicit mode cards (`both`, `conversation`, `code`).
 * - Live collapsible per-file LCS code diff preview via `shared/line-diff.ts`.
 * - Explicit `MacCheckboxTile` safety confirmation when workspace files will be modified.
 */

import { Info, RotateCcw } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type {
  HerdrRewindInfo,
  HerdrRewindMode,
  HerdrRewindPoint,
  HerdrRewindPreview,
  HerdrRewindResult,
} from '../../shared/herdr.ts'
import { errorMessage } from '../errors.ts'
import { formatClock } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { MacCheckboxTile } from '../ui/mac-checkbox-tile.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { parseHerdrMessageAttachments } from './herdr-attachment-chips.tsx'
import {
  localizedRewindSourceLabel,
  localizedRewindUnsupportedReason,
  RewindFileDiffCard,
  RewindModeCard,
  summarizeRewindPrompt,
} from './herdr-rewind-diff.tsx'
import { getHerdrBridge } from './herdr-store.ts'

export type HerdrRewindDialogAdapter = {
  scopeKey: string
  isProjectDialog?: boolean
  listPoints: () => Promise<HerdrRewindInfo & { notice?: string }>
  preview: (pointId: string) => Promise<HerdrRewindPreview>
  execute: (
    pointId: string,
    mode: HerdrRewindMode,
  ) => Promise<{ ok: true } | { ok: false; message: string }>
  localizeReason?: (reason: string | undefined) => string
  missingInitialMessageError?: string
}

export type HerdrRewindDialogProps = {
  open: boolean
  terminalAddress: string
  /** When set, jumps straight to this user message's mode & diff step; otherwise shows checkpoint picker. */
  initialMessageId?: string | null
  adapter?: HerdrRewindDialogAdapter
  onOpenChange: (open: boolean) => void
  onCompleted?: (result: Extract<HerdrRewindResult, { ok: true }>) => void
}

const ALL_MODES: readonly HerdrRewindMode[] = ['both', 'conversation', 'code']

export function HerdrRewindDialog({
  open,
  terminalAddress,
  initialMessageId = null,
  adapter,
  onOpenChange,
  onCompleted,
}: HerdrRewindDialogProps) {
  const { t } = useI18n()
  const [loading, setLoading] = useState(false)
  const [info, setInfo] = useState<
    (HerdrRewindInfo & { notice?: string }) | null
  >(null)
  const [infoError, setInfoError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(initialMessageId)
  const [cursor, setCursor] = useState(0)
  const [mode, setMode] = useState<HerdrRewindMode | null>(null)
  const [preview, setPreview] = useState<HerdrRewindPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [confirmCodeChanges, setConfirmCodeChanges] = useState(false)
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  const openSeqRef = useRef(0)
  const previewSeqRef = useRef(0)
  const adapterRef = useRef(adapter)
  adapterRef.current = adapter
  const effectiveScopeKey = adapter?.scopeKey ?? terminalAddress

  const newestFirstPoints = useMemo<HerdrRewindPoint[]>(() => {
    const pts = info?.points ?? []
    return [...pts].reverse()
  }, [info?.points])

  const selectedPoint = useMemo(
    () => info?.points.find((pt) => pt.id === selectedId) ?? null,
    [info?.points, selectedId],
  )

  const loadPreviewForPoint = useCallback(
    (point: HerdrRewindPoint, address: string) => {
      const seq = ++previewSeqRef.current
      if (!point.canRestoreCode) {
        setPreview(null)
        setPreviewLoading(false)
        return
      }
      const activeAdapter = adapterRef.current
      const previewPromise = activeAdapter
        ? activeAdapter.preview(point.id)
        : (() => {
            const bridge = getHerdrBridge()
            if (typeof bridge?.previewRewind !== 'function') return null
            return bridge.previewRewind(address, point.id)
          })()
      if (!previewPromise) {
        setPreview(null)
        setPreviewLoading(false)
        return
      }
      setPreview(null)
      setPreviewLoading(true)
      void previewPromise
        .then((res) => {
          if (previewSeqRef.current !== seq) return
          setPreview(res)
          setPreviewLoading(false)
        })
        .catch((cause) => {
          if (previewSeqRef.current !== seq) return
          setPreview({
            available: false,
            filesChanged: 0,
            insertions: 0,
            deletions: 0,
            files: [],
            error: errorMessage(cause),
          })
          setPreviewLoading(false)
        })
    },
    [],
  )

  const choosePoint = useCallback(
    (point: HerdrRewindPoint, address: string) => {
      setSelectedId(point.id)
      setMode(point.modes[0] ?? null)
      setConfirmCodeChanges(false)
      setSubmitError(null)
      loadPreviewForPoint(point, address)
    },
    [loadPreviewForPoint],
  )

  useEffect(() => {
    void effectiveScopeKey
    if (!open) return
    const seq = ++openSeqRef.current
    previewSeqRef.current += 1
    setLoading(true)
    setInfo(null)
    setInfoError(null)
    setSelectedId(initialMessageId ?? null)
    setCursor(0)
    setMode(null)
    setPreview(null)
    setPreviewLoading(false)
    setConfirmCodeChanges(false)
    setBusy(false)
    setSubmitError(null)

    const activeAdapter = adapterRef.current
    const listPromise = activeAdapter
      ? activeAdapter.listPoints()
      : (() => {
          const bridge = getHerdrBridge()
          if (typeof bridge?.listRewindPoints !== 'function') return null
          return bridge.listRewindPoints(terminalAddress)
        })()
    if (!listPromise) {
      setLoading(false)
      setInfoError(t('herdr.rewind.unavailable'))
      return
    }

    void listPromise
      .then((res) => {
        if (openSeqRef.current !== seq) return
        setLoading(false)
        setInfo(res)
        if (!res.supported) {
          setInfoError(
            activeAdapter?.localizeReason
              ? activeAdapter.localizeReason(res.reason)
              : localizedRewindUnsupportedReason(res.reason, t),
          )
          return
        }
        if (initialMessageId) {
          const hit = res.points.find((pt) => pt.id === initialMessageId)
          if (hit) {
            choosePoint(hit, terminalAddress)
          } else if (activeAdapter?.missingInitialMessageError) {
            setInfoError(activeAdapter.missingInitialMessageError)
          } else {
            setSelectedId(null)
          }
        }
      })
      .catch((cause) => {
        if (openSeqRef.current !== seq) return
        setLoading(false)
        setInfoError(errorMessage(cause))
      })
  }, [
    open,
    effectiveScopeKey,
    terminalAddress,
    initialMessageId,
    choosePoint,
    t,
  ])

  const choosingCheckpoint = selectedPoint === null
  const touchesCode = mode === 'both' || mode === 'code'
  const expectsCodePreview =
    touchesCode && Boolean(selectedPoint?.canRestoreCode)
  const isNativeEngineCodeRewind =
    mode === 'both' && selectedPoint !== null && !selectedPoint.canRestoreCode
  const codeFilesChanged = expectsCodePreview ? (preview?.filesChanged ?? 0) : 0
  const needsCodeConfirm = expectsCodePreview && codeFilesChanged > 0
  const previewBlocked =
    expectsCodePreview &&
    (previewLoading || !preview || !preview.available || Boolean(preview.error))

  const canSubmit = Boolean(
    !busy &&
      !loading &&
      !infoError &&
      selectedPoint &&
      mode &&
      selectedPoint.modes.includes(mode) &&
      !previewBlocked &&
      (!needsCodeConfirm || confirmCodeChanges),
  )

  const handleSubmit = useCallback(() => {
    if (!canSubmit || !selectedPoint || !mode) return
    const activeAdapter = adapterRef.current
    const seq = openSeqRef.current
    setBusy(true)
    setSubmitError(null)
    if (activeAdapter) {
      void activeAdapter
        .execute(selectedPoint.id, mode)
        .then((res) => {
          if (openSeqRef.current !== seq) return
          setBusy(false)
          if (!res.ok) {
            setSubmitError(res.message)
            return
          }
          onOpenChange(false)
        })
        .catch((cause) => {
          if (openSeqRef.current !== seq) return
          setBusy(false)
          setSubmitError(errorMessage(cause))
        })
      return
    }
    const bridge = getHerdrBridge()
    if (typeof bridge?.executeRewind !== 'function') {
      setBusy(false)
      setSubmitError(t('herdr.rewind.unavailable'))
      return
    }
    void bridge
      .executeRewind({
        terminal: terminalAddress,
        messageId: selectedPoint.id,
        mode,
      })
      .then((res) => {
        if (openSeqRef.current !== seq) return
        setBusy(false)
        if (!res.ok) {
          setSubmitError(res.message)
          return
        }
        onOpenChange(false)
        onCompleted?.(res)
      })
      .catch((cause) => {
        if (openSeqRef.current !== seq) return
        setBusy(false)
        setSubmitError(errorMessage(cause))
      })
  }, [
    canSubmit,
    selectedPoint,
    mode,
    terminalAddress,
    onOpenChange,
    onCompleted,
    t,
  ])

  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (busy || loading || infoError) return
    if (choosingCheckpoint && newestFirstPoints.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setCursor((c) => Math.min(newestFirstPoints.length - 1, c + 1))
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        setCursor((c) => Math.max(0, c - 1))
      } else if (event.key === 'Enter') {
        if (
          event.target instanceof HTMLButtonElement &&
          !event.target.dataset.rewindPoint
        ) {
          return
        }
        const picked = newestFirstPoints[cursor]
        if (picked) {
          event.preventDefault()
          choosePoint(picked, terminalAddress)
        }
      }
      return
    }
    if (
      !choosingCheckpoint &&
      selectedPoint &&
      selectedPoint.modes.length > 0
    ) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const idx = mode ? selectedPoint.modes.indexOf(mode) : 0
        const nextIdx =
          event.key === 'ArrowDown'
            ? Math.min(selectedPoint.modes.length - 1, idx + 1)
            : Math.max(0, idx - 1)
        const nextMode = selectedPoint.modes[nextIdx]
        if (nextMode && nextMode !== mode) {
          setMode(nextMode)
          setConfirmCodeChanges(false)
          setSubmitError(null)
        }
      }
    }
  }

  const primaryLabel = busy
    ? t('herdr.rewind.busy')
    : needsCodeConfirm
      ? mode === 'code'
        ? t('herdr.rewind.actionConfirmCodeOnly', { count: codeFilesChanged })
        : t('herdr.rewind.actionConfirmFiles', { count: codeFilesChanged })
      : t('herdr.rewind.action')

  const sourceLabel = localizedRewindSourceLabel(
    preview?.source ?? selectedPoint?.checkpointSource,
    t,
  )

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next)
      }}
    >
      <DialogContent
        title={t('herdr.rewind.title')}
        description={
          choosingCheckpoint
            ? t('herdr.rewind.chooseDescription')
            : t('herdr.rewind.description')
        }
        className="w-[min(600px,calc(100vw-32px))]"
        data-herdr-rewind-dialog={adapter?.isProjectDialog ? undefined : 'true'}
        data-project-rewind-dialog={
          adapter?.isProjectDialog ? 'true' : undefined
        }
        onKeyDown={handleKeyDown}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault()
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault()
        }}
      >
        {loading ? (
          <div
            className="flex items-center gap-2 py-4 text-[13px] text-muted"
            role="status"
            aria-busy="true"
          >
            <StatusMark state="loading" size={14} />
            <span>{t('herdr.rewind.loading')}</span>
          </div>
        ) : infoError ? (
          <p className="m-0 text-[13px] leading-[1.45] text-muted">
            {infoError}
          </p>
        ) : choosingCheckpoint ? (
          newestFirstPoints.length === 0 ? (
            <p className="m-0 text-[13px] leading-[1.45] text-muted">
              {t('herdr.rewind.noCheckpoints')}
            </p>
          ) : (
            <div
              className="flex max-h-[340px] flex-col gap-1 overflow-y-auto pr-0.5"
              role="listbox"
              aria-label={t('herdr.rewind.pointsAria')}
            >
              {newestFirstPoints.map((pt, idx) => {
                const active = idx === cursor
                const clock = formatClock(pt.time ?? '')
                return (
                  <button
                    key={pt.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    data-rewind-point={pt.id}
                    className={cn(
                      'flex w-full items-center gap-2.5 rounded-[var(--vela-radius-md)] border border-transparent px-3 py-2 text-left cursor-default select-none transition-colors duration-micro ease-standard',
                      active
                        ? 'bg-nav-selected text-on-nav-selected'
                        : 'bg-transparent text-ink hover:bg-fill-quiet',
                    )}
                    onMouseEnter={() => setCursor(idx)}
                    onClick={() => choosePoint(pt, terminalAddress)}
                  >
                    <RotateCcw
                      size={13}
                      className={cn(
                        'flex-none',
                        active ? 'text-on-nav-selected' : 'text-muted',
                      )}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate text-[13px]">
                      {summarizeRewindPrompt(pt.text)}
                    </span>
                    <span
                      className={cn(
                        'flex-none rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                        pt.modes.includes('both') || pt.modes.includes('code')
                          ? 'bg-fill-quiet text-ink'
                          : 'bg-group-bg text-muted',
                      )}
                    >
                      {pt.modes.includes('both')
                        ? t('herdr.rewind.badgeCodeAndChat')
                        : pt.modes.includes('conversation')
                          ? t('herdr.rewind.badgeChatOnly')
                          : t('herdr.rewind.badgeCodeOnly')}
                    </span>
                    {clock ? (
                      <span className="flex-none text-[11px] text-subtle tabular-nums">
                        {clock}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          )
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1 rounded-[var(--vela-radius-md)] bg-group-bg px-3 py-2">
              <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted">
                <span>{t('herdr.rewind.targetPromptLabel')}</span>
                {selectedPoint.time ? (
                  <span className="tabular-nums">
                    {formatClock(selectedPoint.time)}
                  </span>
                ) : null}
              </div>
              <p className="m-0 line-clamp-3 text-[13px] leading-[1.45] text-ink">
                {parseHerdrMessageAttachments(selectedPoint.text).text.trim() ||
                  selectedPoint.text}
              </p>
            </div>

            {info?.notice ? (
              <div
                className="flex items-start gap-2 rounded-[var(--vela-radius-md)] border border-hairline bg-surface-subtle px-3 py-2 text-[12px] leading-[1.45] text-muted"
                data-project-rewind-threads-note="true"
              >
                <Info
                  size={13.5}
                  className="mt-0.5 flex-none text-subtle"
                  aria-hidden="true"
                />
                <span>{info.notice}</span>
              </div>
            ) : null}

            <div
              className="flex flex-col gap-1.5"
              role="radiogroup"
              aria-label={t('herdr.rewind.modesAria')}
            >
              {ALL_MODES.map((m) => {
                const available = selectedPoint.modes.includes(m)
                const disabledReason =
                  m === 'conversation'
                    ? t('herdr.rewind.noConversationSupport')
                    : !selectedPoint.canRestoreCode
                      ? t('herdr.rewind.noCodeSnapshot')
                      : t('herdr.rewind.noConversationSupport')
                return (
                  <RewindModeCard
                    key={m}
                    mode={m}
                    selected={mode === m}
                    available={available}
                    disabledReason={disabledReason}
                    disabled={busy}
                    onSelect={() => {
                      if (!available || busy) return
                      setMode(m)
                      setConfirmCodeChanges(false)
                      setSubmitError(null)
                    }}
                  />
                )
              })}
            </div>

            {touchesCode ? (
              <div
                className="flex flex-col gap-2 rounded-[var(--vela-radius-md)] border border-line bg-group-bg/50 p-2.5"
                data-rewind-preview="true"
              >
                {isNativeEngineCodeRewind ? (
                  <p className="m-0 text-[12px] leading-[1.45] text-muted">
                    {t('herdr.rewind.agyNativeCodeNotice')}
                  </p>
                ) : previewLoading ? (
                  <div
                    className="flex items-center gap-2 text-[12px] text-muted"
                    role="status"
                  >
                    <StatusMark state="loading" size={13} />
                    <span>{t('herdr.rewind.checkingDiff')}</span>
                  </div>
                ) : !preview?.available || preview.error ? (
                  <p
                    className="m-0 text-[12px] leading-[1.45] text-accent-ink"
                    role="alert"
                  >
                    {preview?.error || t('herdr.rewind.noCodeSnapshot')}
                  </p>
                ) : preview.filesChanged === 0 ? (
                  <p className="m-0 text-[12px] text-muted">
                    {t('herdr.rewind.noChanges')}
                  </p>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                      <span className="font-semibold text-ink">
                        {t('herdr.rewind.diffSummary', {
                          count: preview.filesChanged,
                        })}
                      </span>
                      <div className="flex items-center gap-2 font-mono text-[11.5px] tabular-nums">
                        {preview.insertions > 0 ? (
                          <span className="text-done">
                            +{preview.insertions}
                          </span>
                        ) : null}
                        {preview.deletions > 0 ? (
                          <span className="text-accent-ink">
                            −{preview.deletions}
                          </span>
                        ) : null}
                        {sourceLabel ? (
                          <span className="rounded-full bg-fill-quiet px-2 py-0.5 font-sans text-[10.5px] text-muted">
                            {sourceLabel}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex max-h-[240px] flex-col gap-1.5 overflow-y-auto">
                      {preview.files.map((file, idx) => (
                        <RewindFileDiffCard
                          key={file.path}
                          file={file}
                          defaultExpanded={idx === 0}
                        />
                      ))}
                    </div>

                    {preview.truncatedFiles ? (
                      <p className="m-0 text-[11px] text-muted">
                        {t('herdr.rewind.filesTruncated', {
                          shown: preview.files.length,
                          total: preview.filesChanged,
                        })}
                      </p>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}

            {needsCodeConfirm ? (
              <MacCheckboxTile
                title={t('herdr.rewind.confirmCodeTitle', {
                  count: codeFilesChanged,
                })}
                description={t('herdr.rewind.confirmCodeDesc')}
                checked={confirmCodeChanges}
                onChange={setConfirmCodeChanges}
                disabled={busy}
                className="border-accent/35 bg-accent-soft/45"
              />
            ) : null}
          </div>
        )}

        {submitError ? (
          <p
            className="m-0 rounded-[var(--vela-radius-md)] bg-accent-soft px-3 py-2 text-[12px] leading-[1.45] text-accent-ink"
            role="alert"
          >
            {submitError}
          </p>
        ) : null}

        <footer className="flex items-center justify-between gap-2 pt-1">
          <div>
            {!choosingCheckpoint && (info?.points.length ?? 0) > 1 ? (
              <Button
                variant="ghost"
                size="md"
                disabled={busy}
                onClick={() => {
                  setSelectedId(null)
                  setConfirmCodeChanges(false)
                  setSubmitError(null)
                }}
              >
                {t('herdr.rewind.back')}
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="md"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {t('common.action.cancel')}
            </Button>
            {!choosingCheckpoint ? (
              <Button
                variant="primary"
                size="md"
                loading={busy}
                disabled={!canSubmit}
                data-project-rewind-confirm={
                  adapter?.isProjectDialog ? 'true' : undefined
                }
                onClick={handleSubmit}
              >
                {primaryLabel}
              </Button>
            ) : null}
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  )
}
