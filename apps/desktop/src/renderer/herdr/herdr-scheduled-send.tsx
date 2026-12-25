/**
 * Per-Herdr-pane Scheduled Send controls:
 * - `HerdrScheduledSendButton`: compact clock button mounted in `HerdrChatComposerDock`'s
 *   toolbar slot (without touching `composer.tsx`) opening a warm scheduling dialog.
 * - `HerdrScheduledSendBanner`: quiet Paper & Ink banner pill above `<Composer />`
 *   displaying `Sends "…" at HH:MM · Send now · Cancel`.
 */

import { AlertCircle, Clock, Send, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HerdrScheduledSend } from '../../shared/herdr.ts'
import { composerDraft } from '../components/composer-drafts.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { getHerdrBridge } from './herdr-store.ts'

const QUICK_OFFSETS_MIN = [15, 30, 60, 120, 300] as const

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatScheduledDateInput(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function formatScheduledTimeInput(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** Formats `sendAt` as `HH:MM` when today, or `MM-DD HH:MM` on another day. */
export function formatScheduledWhen(
  sendAtMs: number,
  nowMs = Date.now(),
): string {
  const target = new Date(sendAtMs)
  const now = new Date(nowMs)
  const hhmm = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`
  if (
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate()
  ) {
    return hhmm
  }
  return `${pad2(target.getMonth() + 1)}-${pad2(target.getDate())} ${hhmm}`
}

export function parseScheduledDateTime(
  dateStr: string,
  timeStr: string,
): number | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim())
  const tm = /^(\d{2}):(\d{2})$/.exec(timeStr.trim())
  if (!dm || !tm) return null
  const year = Number(dm[1])
  const month = Number(dm[2]) - 1
  const day = Number(dm[3])
  const hour = Number(tm[1])
  const minute = Number(tm[2])
  const d = new Date(year, month, day, hour, minute, 0, 0)
  if (
    Number.isNaN(d.getTime()) ||
    d.getFullYear() !== year ||
    d.getMonth() !== month ||
    d.getDate() !== day
  ) {
    return null
  }
  return d.getTime()
}

function summarizeOneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

const bannerStyles = {
  root: 'mb-2 flex items-center gap-2 rounded-[12px] border border-hairline bg-paper px-3 py-1.5 text-[12px] text-ink shadow-[0_1px_2px_rgba(0,0,0,0.03)] hc:border-border-strong select-none',
  icon: 'flex-none text-teal',
  iconError: 'flex-none text-accent-ink',
  editBtn:
    'min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left text-[12px] font-medium text-ink cursor-default hover:underline',
  actionBtn:
    'inline-flex flex-none items-center gap-1 h-[22px] px-2 border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-ink text-[11px] font-medium leading-none cursor-default transition-colors duration-micro ease-standard hover:not-disabled:bg-sidebar-selected disabled:opacity-45',
  cancelBtn:
    'grid flex-none place-items-center size-[22px] p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted cursor-default transition-colors duration-micro ease-standard hover:bg-menu-hover hover:text-ink disabled:opacity-45',
  fieldLabel: 'block text-[12px] font-medium text-muted mb-1',
  textarea:
    'w-full min-h-[76px] resize-y rounded-[10px] border border-hairline bg-canvas px-3 py-2 text-[13px] text-ink outline-none focus-visible:border-teal focus-visible:shadow-[0_0_0_3px_var(--vela-focus-ring)]',
  input:
    'h-[30px] rounded-[8px] border border-hairline bg-canvas px-2.5 font-mono text-[12.5px] text-ink outline-none focus-visible:border-teal focus-visible:shadow-[0_0_0_3px_var(--vela-focus-ring)]',
  chipRow: 'flex flex-wrap items-center gap-1.5',
  chip: 'h-[24px] px-2.5 rounded-[var(--vela-radius-pill)] border border-hairline bg-fill-quiet text-[11.5px] font-medium text-muted cursor-default transition-colors duration-micro ease-standard hover:bg-sidebar-selected hover:text-ink',
} as const

export function HerdrScheduledSendDialog({
  open,
  terminalAddress,
  existing,
  seedFromDraft,
  onOpenChange,
  onScheduled,
}: {
  open: boolean
  terminalAddress: string
  existing?: HerdrScheduledSend
  seedFromDraft: boolean
  onOpenChange: (open: boolean) => void
  onScheduled?: () => void
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const [dateStr, setDateStr] = useState('')
  const [timeStr, setTimeStr] = useState('')
  const [sourceDraft, setSourceDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const latestExistingRef = useRef(existing)
  latestExistingRef.current = existing
  const latestSeedRef = useRef(seedFromDraft)
  latestSeedRef.current = seedFromDraft
  const latestTRef = useRef(t)
  latestTRef.current = t

  useEffect(() => {
    if (!open) return
    const currentExisting = latestExistingRef.current
    const draft = composerDraft(`herdr:${terminalAddress}`)
    const draftText = draft.text.trim()
    let initialText = currentExisting?.text ?? ''
    let capturedDraft: string | null = null
    if (latestSeedRef.current && draftText) {
      initialText = draftText
      capturedDraft = draft.text
    }
    if (!initialText) {
      initialText = latestTRef.current('herdr.scheduledSend.defaultPrompt')
    }
    const target = currentExisting
      ? new Date(Math.max(currentExisting.sendAt, Date.now() + 60_000))
      : new Date(Date.now() + 60 * 60_000)
    setText(initialText)
    setDateStr(formatScheduledDateInput(target))
    setTimeStr(formatScheduledTimeInput(target))
    setSourceDraft(capturedDraft)
    setError(null)
    setBusy(false)
  }, [open, terminalAddress])

  const applyOffsetMinutes = (minutes: number) => {
    const target = new Date(Date.now() + minutes * 60_000)
    setDateStr(formatScheduledDateInput(target))
    setTimeStr(formatScheduledTimeInput(target))
    setError(null)
  }

  const handleSubmit = async () => {
    const bridge = getHerdrBridge()
    if (!bridge?.setScheduledSend || busy) return
    const trimmed = text.trim()
    if (!trimmed) {
      setError(t('herdr.scheduledSend.errorEmpty'))
      return
    }
    const sendAt = parseScheduledDateTime(dateStr, timeStr)
    if (sendAt === null) {
      setError(t('herdr.scheduledSend.errorInvalidTime'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await bridge.setScheduledSend({
        terminal: terminalAddress,
        text: trimmed,
        sendAt,
      })
      if (sourceDraft !== null) {
        const draft = composerDraft(`herdr:${terminalAddress}`)
        if (draft.text === sourceDraft) {
          draft.write('')
        }
      }
      onOpenChange(false)
      onScheduled?.()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('herdr.scheduledSend.dialogTitle')}
        description={t('herdr.scheduledSend.dialogDesc')}
        data-herdr-schedule-dialog="true"
      >
        <div className="flex flex-col gap-3">
          <div>
            <label
              className={bannerStyles.fieldLabel}
              htmlFor="herdr-sched-text"
            >
              {t('herdr.scheduledSend.promptLabel')}
            </label>
            <textarea
              id="herdr-sched-text"
              className={bannerStyles.textarea}
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={t('herdr.scheduledSend.defaultPrompt')}
              data-scheduled-input="text"
            />
          </div>

          <div className="flex flex-col gap-2">
            <span className={bannerStyles.fieldLabel}>
              {t('herdr.scheduledSend.whenLabel')}
            </span>
            <div className={bannerStyles.chipRow}>
              {QUICK_OFFSETS_MIN.map((mins) => (
                <button
                  key={mins}
                  type="button"
                  className={bannerStyles.chip}
                  data-scheduled-offset={mins}
                  onClick={() => applyOffsetMinutes(mins)}
                >
                  {mins < 60
                    ? t('herdr.scheduledSend.offsetMin', { count: mins })
                    : t('herdr.scheduledSend.offsetHours', {
                        count: mins / 60,
                      })}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <input
                type="date"
                aria-label={t('herdr.scheduledSend.dateAria')}
                className={bannerStyles.input}
                value={dateStr}
                onChange={(event) => setDateStr(event.target.value)}
                data-scheduled-input="date"
              />
              <input
                type="time"
                aria-label={t('herdr.scheduledSend.timeAria')}
                className={bannerStyles.input}
                value={timeStr}
                onChange={(event) => setTimeStr(event.target.value)}
                data-scheduled-input="time"
              />
            </div>
          </div>

          {error ? (
            <p className="m-0 text-[12px] text-accent-ink" role="alert">
              {error}
            </p>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            {t('common.action.cancel')}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={busy}
            data-scheduled-submit="true"
            onClick={() => void handleSubmit()}
          >
            <Clock size={13} aria-hidden="true" />
            <span>{t('herdr.scheduledSend.scheduleAction')}</span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function HerdrScheduledSendButton({
  active,
  className,
  onClick,
}: {
  active: boolean
  className?: string
  onClick: () => void
}) {
  const { t } = useI18n()
  return (
    <button
      type="button"
      className={cn(className, active && 'text-teal')}
      aria-label={t('herdr.scheduledSend.buttonAria')}
      title={t('herdr.scheduledSend.buttonTitle')}
      data-herdr-schedule-trigger="true"
      onClick={onClick}
    >
      <Clock size={14} aria-hidden="true" />
    </button>
  )
}

export function HerdrScheduledSendBanner({
  scheduled,
  onEdit,
  onError,
}: {
  scheduled: HerdrScheduledSend | undefined
  onEdit: () => void
  onError?: (message: string) => void
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)

  const handleSendNow = useCallback(async () => {
    if (!scheduled || busy) return
    const bridge = getHerdrBridge()
    if (!bridge?.sendScheduledNow) return
    setBusy(true)
    try {
      await bridge.sendScheduledNow(scheduled.terminal)
    } catch (cause) {
      onError?.(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }, [scheduled, busy, onError])

  const handleCancel = useCallback(async () => {
    if (!scheduled || busy) return
    const bridge = getHerdrBridge()
    if (!bridge?.cancelScheduledSend) return
    setBusy(true)
    try {
      await bridge.cancelScheduledSend(scheduled.terminal)
    } catch (cause) {
      onError?.(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }, [scheduled, busy, onError])

  if (!scheduled) return null

  const when = formatScheduledWhen(scheduled.sendAt)
  const summary = t('herdr.scheduledSend.banner', {
    text: summarizeOneLine(scheduled.text),
    when,
  })

  return (
    <div
      className={bannerStyles.root}
      data-herdr-scheduled-banner="true"
      data-scheduled-send-at={scheduled.sendAt}
      role="status"
    >
      {scheduled.lastError ? (
        <AlertCircle
          size={13}
          className={bannerStyles.iconError}
          aria-hidden="true"
        />
      ) : (
        <Clock size={13} className={bannerStyles.icon} aria-hidden="true" />
      )}
      <button
        type="button"
        className={bannerStyles.editBtn}
        title={
          scheduled.lastError ? `${summary} — ${scheduled.lastError}` : summary
        }
        data-scheduled-action="edit"
        onClick={onEdit}
      >
        {summary}
      </button>
      <button
        type="button"
        className={bannerStyles.actionBtn}
        disabled={busy}
        data-scheduled-action="send-now"
        onClick={() => void handleSendNow()}
      >
        <Send size={10} aria-hidden="true" />
        <span>{t('herdr.scheduledSend.sendNow')}</span>
      </button>
      <button
        type="button"
        className={bannerStyles.cancelBtn}
        disabled={busy}
        aria-label={t('herdr.scheduledSend.cancelAria')}
        title={t('herdr.scheduledSend.cancelAria')}
        data-scheduled-action="cancel"
        onClick={() => void handleCancel()}
      >
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  )
}
