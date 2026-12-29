/**
 * Compact hairline-bordered Queue Dock rendered above `<Composer />` in `HerdrChatView`
 * when a live Herdr terminal holds queued follow-up messages.
 */

import { Image, ListOrdered, Paperclip, Pause, Pencil, X } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import type {
  HerdrQueueAttachmentMeta,
  HerdrTerminalQueueState,
} from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'

export type HerdrQueueDockProps = {
  queue: HerdrTerminalQueueState | undefined
  isWorking: boolean
  isBlocked?: boolean
  isMac?: boolean
  busy?: boolean
  onSendNow: (id?: string) => void
  onEdit: (id: string) => void
  onRemove: (id: string) => void
  onClear: () => void
}

const dockStyles = {
  root: 'mb-2 overflow-hidden rounded-[14px] border border-hairline bg-paper shadow-[0_1px_2px_rgba(0,0,0,0.03)] hc:border-border-strong select-none',
  header:
    'flex items-center justify-between gap-2 px-3 py-1.5 border-b border-b-hairline bg-surface-subtle',
  status:
    'inline-flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-muted tabular-nums',
  statusAlert: 'text-accent-ink',
  headerActions: 'flex flex-none items-center gap-1',
  resumeBtn:
    'inline-flex flex-none items-center h-[22px] px-2 border-0 rounded-[var(--vela-radius-pill)] bg-button text-on-button text-[11px] font-medium leading-none cursor-default transition-opacity duration-micro ease-standard hover:not-disabled:opacity-90 disabled:opacity-45',
  clearBtn:
    'inline-flex flex-none items-center h-[22px] px-2 border-0 rounded-[var(--vela-radius-pill)] bg-transparent text-muted text-[11px] font-medium leading-none cursor-default transition-colors duration-micro ease-standard hover:bg-menu-hover hover:text-ink',
  list: 'm-0 max-h-[168px] list-none divide-y divide-hairline overflow-y-auto p-0',
  row: 'flex items-center gap-2 px-3 py-1.5 transition-colors duration-micro ease-standard hover:bg-menu-hover/60',
  ordinal: 'flex-none font-mono text-[10.5px] text-subtle tabular-nums',
  preview: 'min-w-0 flex-1 truncate text-[12.5px] leading-[1.35] text-ink',
  attachBadge:
    'inline-flex flex-none items-center gap-1 rounded-[var(--vela-radius-pill)] bg-fill-quiet px-1.5 py-0.5 font-mono text-[10.5px] text-muted tabular-nums',
  rowActions: 'flex flex-none items-center gap-1',
  rowPrimaryBtn:
    'inline-flex flex-none items-center h-[22px] px-2 border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-ink text-[11px] font-medium leading-none cursor-default transition-colors duration-micro ease-standard hover:not-disabled:bg-sidebar-selected active:not-disabled:bg-surface-active disabled:opacity-45',
  rowIconBtn:
    'grid flex-none place-items-center size-[22px] p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted cursor-default transition-colors duration-micro ease-standard hover:not-disabled:bg-menu-hover hover:not-disabled:text-ink disabled:opacity-40',
} as const

function formatAttachmentBadge(
  attachments: readonly HerdrQueueAttachmentMeta[],
  t: TranslateFn,
): { label: string; allImages: boolean } {
  const count = attachments.length
  const allImages = count > 0 && attachments.every((att) => att.isImage)
  if (allImages) {
    return {
      label: t('herdr.queue.images', { count }),
      allImages: true,
    }
  }
  return {
    label: t('herdr.queue.files', { count }),
    allImages: false,
  }
}

function queueHeaderLabel(
  queue: HerdrTerminalQueueState,
  isBlocked: boolean,
  t: TranslateFn,
): string {
  const count = queue.items.length
  if (!queue.paused) return t('herdr.queue.headerQueued', { count })
  switch (queue.pausedReason) {
    case 'blocked':
      return isBlocked
        ? t('herdr.queue.headerPausedBlocked', { count })
        : t('herdr.queue.headerPaused', { count })
    case 'error':
      return queue.lastError
        ? t('herdr.queue.headerPausedSendFailed', { count })
        : t('herdr.queue.headerPausedError', { count })
    case 'interrupted':
      return t('herdr.queue.headerPausedStopped', { count })
    default:
      return t('herdr.queue.headerPaused', { count })
  }
}

export function HerdrQueueDock({
  queue,
  isWorking,
  isBlocked = false,
  isMac = false,
  busy = false,
  onSendNow,
  onEdit,
  onRemove,
  onClear,
}: HerdrQueueDockProps) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  if (!queue || queue.items.length === 0) return null

  const steerFirstShortcut = isMac ? '⇧⌘↩' : 'Ctrl+Shift+Enter'
  const editLastShortcut = isMac ? '⌥↑' : 'Alt+↑'

  const headerText = queueHeaderLabel(queue, isBlocked, t)
  const isAlert =
    queue.paused &&
    ((queue.pausedReason === 'blocked' && isBlocked) ||
      queue.pausedReason === 'error')
  const showOrdinal = queue.items.length > 1
  const appItemCount = queue.items.filter((item) => !item.native).length
  const showClear = appItemCount > 1 || (queue.paused && appItemCount > 0)

  return (
    <motion.section
      className={dockStyles.root}
      aria-label={t('herdr.queue.dockAria')}
      data-herdr-queue-dock="true"
      data-queue-paused={queue.paused ? 'true' : undefined}
      data-queue-paused-reason={queue.pausedReason}
      initial={reduced ? false : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={
        reduced
          ? velaMotion.instant
          : {
              duration: velaMotion.duration.fast,
              ease: [...velaMotion.ease.out],
            }
      }
    >
      <div className={dockStyles.header}>
        <span
          className={cn(dockStyles.status, isAlert && dockStyles.statusAlert)}
          title={
            queue.pausedReason === 'error' && queue.lastError
              ? queue.lastError
              : undefined
          }
          data-queue-header="true"
        >
          {queue.paused ? (
            <Pause size={11} className="flex-none" aria-hidden="true" />
          ) : (
            <ListOrdered size={12} className="flex-none" aria-hidden="true" />
          )}
          <span className="truncate">{headerText}</span>
        </span>
        <div className={dockStyles.headerActions}>
          {queue.paused ? (
            <button
              type="button"
              className={dockStyles.resumeBtn}
              disabled={busy || isBlocked}
              title={
                isBlocked
                  ? t('herdr.queue.resolveApprovalBeforeSend')
                  : t('herdr.queue.sendNextTitle')
              }
              data-queue-action="header-send-now"
              onClick={() => onSendNow()}
            >
              {t('herdr.queue.sendNow')}
            </button>
          ) : null}
          {showClear ? (
            <button
              type="button"
              className={dockStyles.clearBtn}
              data-queue-action="clear"
              onClick={onClear}
            >
              {t('herdr.queue.clear')}
            </button>
          ) : null}
        </div>
      </div>

      <ul className={dockStyles.list} aria-label={t('herdr.queue.listAria')}>
        {queue.items.map((item, index) => {
          const badge =
            item.attachments.length > 0
              ? formatAttachmentBadge(item.attachments, t)
              : null
          const previewText =
            item.text ||
            item.attachments[0]?.name ||
            badge?.label ||
            t('herdr.queue.fallbackItem')
          const isNative = item.native === true
          const actionLabel = isNative
            ? t('herdr.queue.sendNow')
            : isWorking
              ? t('herdr.queue.steer')
              : t('herdr.queue.sendNow')
          const blockedSend = isNative ? isBlocked : !isWorking && isBlocked
          const disableSend =
            busy || blockedSend || (isNative && item.canSendNow === false)
          const disableEdit =
            busy || (isNative && (isBlocked || item.editable === false))
          const sendTitle = isBlocked
            ? t('herdr.queue.resolveApprovalFirst')
            : isNative && item.canSendNow === false
              ? t('herdr.queue.cliDraftBlocksSendNow')
              : isWorking
                ? index === 0
                  ? `${t('herdr.queue.steerTitle')} (${steerFirstShortcut})`
                  : t('herdr.queue.steerTitle')
                : t('herdr.queue.sendNow')
          const editTitle =
            isNative && isBlocked
              ? t('herdr.queue.resolveApprovalFirst')
              : isNative && item.editable === false
                ? t('herdr.queue.cannotEditNativeTitle')
                : index === queue.items.length - 1
                  ? `${t('herdr.queue.editTitle')} (${editLastShortcut})`
                  : t('herdr.queue.editTitle')
          return (
            <li
              key={item.id}
              className={dockStyles.row}
              data-herdr-queue-item={item.id}
              data-queue-native={isNative ? 'true' : undefined}
            >
              {showOrdinal ? (
                <span className={dockStyles.ordinal}>{index + 1}</span>
              ) : null}
              <span className={dockStyles.preview} title={previewText}>
                {previewText}
              </span>
              {badge ? (
                <span className={dockStyles.attachBadge}>
                  {badge.allImages ? (
                    <Image size={10} aria-hidden="true" />
                  ) : (
                    <Paperclip size={10} aria-hidden="true" />
                  )}
                  <span>{badge.label}</span>
                </span>
              ) : null}
              <div className={dockStyles.rowActions}>
                <button
                  type="button"
                  className={dockStyles.rowPrimaryBtn}
                  disabled={disableSend}
                  aria-label={t('herdr.queue.actionAria', {
                    action: actionLabel,
                    preview: previewText,
                  })}
                  title={sendTitle}
                  data-queue-action={
                    !isNative && isWorking ? 'steer' : 'send-now'
                  }
                  onClick={() => onSendNow(item.id)}
                >
                  {actionLabel}
                </button>
                <button
                  type="button"
                  className={dockStyles.rowIconBtn}
                  disabled={disableEdit}
                  aria-label={t('herdr.queue.editAria', {
                    preview: previewText,
                  })}
                  title={editTitle}
                  data-queue-action="edit"
                  onClick={() => onEdit(item.id)}
                >
                  <Pencil size={12} aria-hidden="true" />
                </button>
                {!isNative ? (
                  <button
                    type="button"
                    className={dockStyles.rowIconBtn}
                    disabled={busy}
                    aria-label={t('herdr.queue.removeAria', {
                      preview: previewText,
                    })}
                    title={t('herdr.queue.removeTitle')}
                    data-queue-action="remove"
                    onClick={() => onRemove(item.id)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            </li>
          )
        })}
      </ul>
    </motion.section>
  )
}
