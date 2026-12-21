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
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'

export type HerdrQueueDockProps = {
  queue: HerdrTerminalQueueState | undefined
  isWorking: boolean
  isBlocked?: boolean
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
    'grid flex-none place-items-center size-[22px] p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted cursor-default transition-colors duration-micro ease-standard hover:bg-menu-hover hover:text-ink',
} as const

function formatAttachmentBadge(
  attachments: readonly HerdrQueueAttachmentMeta[],
): { label: string; allImages: boolean } {
  const count = attachments.length
  const allImages = count > 0 && attachments.every((att) => att.isImage)
  if (allImages) {
    return {
      label: count === 1 ? '1 image' : `${count} images`,
      allImages: true,
    }
  }
  return {
    label: count === 1 ? '1 file' : `${count} files`,
    allImages: false,
  }
}

function queueHeaderLabel(
  queue: HerdrTerminalQueueState,
  isBlocked: boolean,
): string {
  const count = queue.items.length
  if (!queue.paused) return `Queued · ${count}`
  switch (queue.pausedReason) {
    case 'blocked':
      return isBlocked
        ? `Paused (needs approval) · ${count} queued`
        : `Paused · ${count} queued`
    case 'error':
      return queue.lastError
        ? `Paused (send failed) · ${count} queued`
        : `Paused (error) · ${count} queued`
    case 'interrupted':
      return `Paused after stop · ${count} queued`
    default:
      return `Paused · ${count} queued`
  }
}

export function HerdrQueueDock({
  queue,
  isWorking,
  isBlocked = false,
  busy = false,
  onSendNow,
  onEdit,
  onRemove,
  onClear,
}: HerdrQueueDockProps) {
  const reduced = useReducedMotion() ?? false
  if (!queue || queue.items.length === 0) return null

  const headerText = queueHeaderLabel(queue, isBlocked)
  const isAlert =
    queue.paused &&
    ((queue.pausedReason === 'blocked' && isBlocked) ||
      queue.pausedReason === 'error')
  const showOrdinal = queue.items.length > 1

  return (
    <motion.section
      className={dockStyles.root}
      aria-label="Queued follow-up messages"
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
                  ? 'Resolve pending approval before sending'
                  : 'Send next queued message now'
              }
              data-queue-action="header-send-now"
              onClick={() => onSendNow()}
            >
              Send now
            </button>
          ) : null}
          {queue.paused || queue.items.length > 1 ? (
            <button
              type="button"
              className={dockStyles.clearBtn}
              data-queue-action="clear"
              onClick={onClear}
            >
              Clear
            </button>
          ) : null}
        </div>
      </div>

      <ul className={dockStyles.list} aria-label="Queued messages">
        {queue.items.map((item, index) => {
          const badge =
            item.attachments.length > 0
              ? formatAttachmentBadge(item.attachments)
              : null
          const previewText =
            item.text ||
            item.attachments[0]?.name ||
            badge?.label ||
            'Queued message'
          const actionLabel = isWorking ? 'Steer' : 'Send now'
          const disableSend = busy || (!isWorking && isBlocked)
          return (
            <li
              key={item.id}
              className={dockStyles.row}
              data-herdr-queue-item={item.id}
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
                  aria-label={`${actionLabel}: ${previewText}`}
                  title={
                    isWorking
                      ? 'Send immediately to steer the running turn'
                      : isBlocked
                        ? 'Resolve pending approval first'
                        : 'Send now'
                  }
                  data-queue-action={isWorking ? 'steer' : 'send-now'}
                  onClick={() => onSendNow(item.id)}
                >
                  {actionLabel}
                </button>
                <button
                  type="button"
                  className={dockStyles.rowIconBtn}
                  aria-label={`Edit queued message: ${previewText}`}
                  title="Edit in composer"
                  data-queue-action="edit"
                  onClick={() => onEdit(item.id)}
                >
                  <Pencil size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={dockStyles.rowIconBtn}
                  aria-label={`Remove queued message: ${previewText}`}
                  title="Remove from queue"
                  data-queue-action="remove"
                  onClick={() => onRemove(item.id)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            </li>
          )
        })}
      </ul>
    </motion.section>
  )
}
