/**
 * Unified Paper & Ink Message Action Bar (Direction 1A):
 * compact hover/focus icon-only row + frosted viewport-clamped `⋯` overflow popover
 * shared across Vela Projects and Herdr Chat (all 5 engines).
 */

import {
  ChevronLeft,
  ChevronRight,
  Copy,
  FileText,
  GitBranch,
  type LucideIcon,
  MoreHorizontal,
  Pencil,
  Reply,
  RotateCcw,
  RotateCw,
} from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { formatFullTime } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { useDialogPresence } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { markdownToPlainText } from './markdown-plain.ts'
import { styles } from './message-styles.ts'

type MessageBranchNav = {
  index: number
  count: number
  disabled?: boolean
  onPrev: () => void
  onNext: () => void
}

export type MessageActionHandlers = {
  copyMarkdown?: string
  onReply?: () => void
  onRetry?: () => void
  retryLabel?: string
  retryHint?: string
  retryDisabled?: boolean
  onEdit?: () => void
  editLabel?: string
  editHint?: string
  editDisabled?: boolean
  onFork?: () => void
  forkLabel?: string
  forkDisabled?: boolean
  onRewind?: () => void
  rewindLabel?: string
  rewindHint?: string
  rewindDisabled?: boolean
  branches?: MessageBranchNav
}

const EDGE_MARGIN = 12
const MENU_GAP = 6
const EST_MENU_WIDTH = 228
const EST_MENU_HEIGHT = 240
const COPY_RESET_MS = 1800
const COPY_ERROR_RESET_MS = 2200

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(value, max))

type MenuPlacement = { left: number; top: number; flipUp: boolean }

function computeMenuPlacement(
  anchor: HTMLElement,
  align: 'start' | 'end',
  panel: HTMLElement | null,
): MenuPlacement {
  const rect = anchor.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(
    panel?.offsetWidth || EST_MENU_WIDTH,
    Math.max(180, vw - EDGE_MARGIN * 2),
  )
  const height = panel?.offsetHeight || EST_MENU_HEIGHT
  const maxLeft = Math.max(EDGE_MARGIN, vw - width - EDGE_MARGIN)
  const maxTop = Math.max(EDGE_MARGIN, vh - height - EDGE_MARGIN)
  const left = clamp(
    align === 'end' ? rect.right - width : rect.left,
    EDGE_MARGIN,
    maxLeft,
  )
  const spaceBelow = vh - rect.bottom - EDGE_MARGIN
  const spaceAbove = rect.top - EDGE_MARGIN
  const flipUp = spaceBelow < height + MENU_GAP && spaceAbove > spaceBelow
  const top = flipUp
    ? clamp(rect.top - height - MENU_GAP, EDGE_MARGIN, maxTop)
    : clamp(rect.bottom + MENU_GAP, EDGE_MARGIN, maxTop)
  return { left, top, flipUp }
}

function handleMenuArrowKeys(
  panel: HTMLElement | null,
  event: ReactKeyboardEvent,
) {
  const { key } = event
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return
  const items = [
    ...(panel?.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    ) ?? []),
  ]
  if (items.length === 0) return
  event.preventDefault()
  const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement)
  const last = items.length - 1
  if (key === 'Home') items[0]?.focus()
  else if (key === 'End') items[last]?.focus()
  else if (key === 'ArrowDown')
    items[activeIdx < 0 ? 0 : (activeIdx + 1) % items.length]?.focus()
  else
    items[
      activeIdx < 0 ? last : (activeIdx - 1 + items.length) % items.length
    ]?.focus()
}

function mergeDefined(
  target: MessageActionHandlers,
  source?: Partial<MessageActionHandlers>,
) {
  if (!source) return
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) {
      ;(target as Record<string, unknown>)[key] = value
    }
  }
}

export function resolveActionHandlers(
  base: MessageActionHandlers | undefined,
  override: MessageActionHandlers | undefined,
  defaults: Pick<MessageActionHandlers, 'copyMarkdown' | 'onReply' | 'onRetry'>,
): MessageActionHandlers | undefined {
  const merged: MessageActionHandlers = {}
  mergeDefined(merged, defaults)
  mergeDefined(merged, base)
  mergeDefined(merged, override)
  return hasAnyMessageAction(merged) ? merged : undefined
}

export function hasAnyMessageAction(
  actions: MessageActionHandlers | undefined,
  timestamp?: string,
  extra?: ReactNode,
): boolean {
  if (timestamp || extra) return true
  if (!actions) return false
  return Boolean(
    actions.copyMarkdown ||
      actions.onReply ||
      actions.onRetry ||
      actions.onEdit ||
      actions.onFork ||
      actions.onRewind ||
      (actions.branches && actions.branches.count > 1),
  )
}

function ActionIconButton({
  icon: Icon,
  label,
  title,
  disabled,
  onClick,
}: {
  icon: LucideIcon
  label: string
  title?: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className={styles.iconBtn}
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon size={13.5} aria-hidden="true" />
    </button>
  )
}

function ActionMenuItem({
  icon: Icon,
  label,
  hint,
  disabled,
  onClick,
}: {
  icon: LucideIcon
  label: string
  hint?: string
  disabled?: boolean
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={styles.menuItem}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon size={13.5} className={styles.menuItemIcon} aria-hidden="true" />
      <span>{label}</span>
      {hint ? <span className={styles.menuItemHint}>{hint}</span> : null}
    </button>
  )
}

export function MessageActionBar({
  messageRole,
  timestamp,
  timestampIso,
  actions,
  extra,
  persistentLeading,
}: {
  messageRole: 'user' | 'assistant'
  timestamp?: string
  timestampIso?: string
  actions?: MessageActionHandlers
  extra?: ReactNode
  /** Calm persistent control (e.g. turn `+N −M` changed-files pill) that stays visible at rest beside hover actions. */
  persistentLeading?: ReactNode
}) {
  const { locale, t } = useI18n()
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>(
    'idle',
  )
  const [menuOpen, setMenuOpen] = useState(false)
  const [placement, setPlacement] = useState<MenuPlacement>({
    left: EDGE_MARGIN,
    top: EDGE_MARGIN,
    flipUp: false,
  })
  const menuId = useId()
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuNodeRef = useRef<HTMLDivElement | null>(null)
  const { present, contentRef } = useDialogPresence(menuOpen, 105)
  const align = messageRole === 'user' ? 'end' : 'start'

  const bindMenuRef = useCallback(
    (node: HTMLDivElement | null) => {
      menuNodeRef.current = node
      contentRef(node)
    },
    [contentRef],
  )

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    }
  }, [])

  const updatePlacement = useCallback(() => {
    if (!triggerRef.current?.isConnected) return
    setPlacement(
      computeMenuPlacement(triggerRef.current, align, menuNodeRef.current),
    )
  }, [align])

  useLayoutEffect(() => {
    if (!present || !menuOpen) return
    updatePlacement()
  }, [present, menuOpen, updatePlacement])

  const closeMenu = useCallback((restoreFocus = false) => {
    setMenuOpen(false)
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (!menuOpen) return
    menuNodeRef.current?.focus({ preventScroll: true })

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (
        !target ||
        menuNodeRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return
      }
      setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
    }
    const onScroll = (event: Event) => {
      if (
        event.target instanceof Node &&
        menuNodeRef.current?.contains(event.target)
      ) {
        return
      }
      setMenuOpen(false)
    }

    document.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', updatePlacement)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', updatePlacement)
    }
  }, [menuOpen, closeMenu, updatePlacement])

  const copyMarkdown = actions?.copyMarkdown
  const handleCopy = useCallback(
    (mode: 'markdown' | 'plain') => {
      if (!copyMarkdown) return
      const payload =
        mode === 'markdown'
          ? copyMarkdown
          : markdownToPlainText(copyMarkdown) || copyMarkdown
      if (timerRef.current !== undefined) clearTimeout(timerRef.current)
      void vela.copyMessageCode(payload).then(
        () => {
          setCopyState('copied')
          timerRef.current = setTimeout(
            () => setCopyState('idle'),
            COPY_RESET_MS,
          )
        },
        () => {
          setCopyState('error')
          timerRef.current = setTimeout(
            () => setCopyState('idle'),
            COPY_ERROR_RESET_MS,
          )
        },
      )
    },
    [copyMarkdown],
  )

  const fullTime = timestampIso
    ? formatFullTime(timestampIso, locale)
    : undefined
  const branches =
    actions?.branches && actions.branches.count > 1
      ? actions.branches
      : undefined
  const hasGroup1 = Boolean(copyMarkdown || actions?.onReply)
  const hasGroup2 = Boolean(
    actions?.onRetry || actions?.onEdit || actions?.onFork || actions?.onRewind,
  )
  const hasMenu = hasGroup1 || hasGroup2
  const hasHoverContent = Boolean(timestamp || branches || hasMenu || extra)

  if (!hasHoverContent && !persistentLeading) return null

  const copyAriaLabel =
    copyState === 'idle'
      ? t('chat.actions.copyAria')
      : copyState === 'copied'
        ? t('chat.actions.copiedAria')
        : t('chat.actions.copyFailedAria')
  const copyTitle =
    copyState === 'idle'
      ? t('chat.actions.copyAsMarkdown')
      : copyState === 'copied'
        ? t('common.action.copied')
        : t('common.action.copyFailed')
  const retryLabel = actions?.retryLabel ?? t('common.action.retry')
  const editLabel = actions?.editLabel ?? t('chat.actions.editAndResend')
  const rewindLabel = actions?.rewindLabel ?? t('chat.actions.rewindToHere')
  const rewindTitle = actions?.rewindHint
    ? `${rewindLabel} (${actions.rewindHint})`
    : rewindLabel

  const menuOrigin =
    align === 'end'
      ? placement.flipUp
        ? 'origin-bottom-right'
        : 'origin-top-right'
      : placement.flipUp
        ? 'origin-bottom-left'
        : 'origin-top-left'

  const hoverBar = hasHoverContent ? (
    <div
      className={styles.actionRow}
      data-message-actions="true"
      data-copied={copyState !== 'idle' ? 'true' : undefined}
      data-menu-open={menuOpen ? 'true' : undefined}
    >
      {messageRole === 'user' && timestamp ? (
        <time
          className={styles.actionTime}
          dateTime={timestampIso}
          title={fullTime}
        >
          {timestamp}
        </time>
      ) : null}

      {branches ? (
        <div className={styles.branchGroup} data-branches="true">
          <button
            type="button"
            className={styles.branchBtn}
            aria-label={t('chat.actions.branchPrev')}
            title={t('chat.actions.branchPrev')}
            disabled={branches.disabled || branches.index < 1}
            onClick={branches.onPrev}
          >
            <ChevronLeft size={13} aria-hidden="true" />
          </button>
          <span className={styles.branchCount}>
            {branches.index + 1} / {branches.count}
          </span>
          <button
            type="button"
            className={styles.branchBtn}
            aria-label={t('chat.actions.branchNext')}
            title={t('chat.actions.branchNext')}
            disabled={branches.disabled || branches.index >= branches.count - 1}
            onClick={branches.onNext}
          >
            <ChevronRight size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {actions?.onReply ? (
        <ActionIconButton
          icon={Reply}
          label={t('chat.actions.replyAria')}
          title={t('chat.actions.reply')}
          onClick={actions.onReply}
        />
      ) : null}

      {copyMarkdown ? (
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={copyAriaLabel}
          title={copyTitle}
          data-copied={copyState === 'copied' ? 'true' : undefined}
          onClick={() => handleCopy('markdown')}
        >
          <CopyIcon copied={copyState === 'copied'} size={13.5} />
        </button>
      ) : null}

      {actions?.onRetry ? (
        <ActionIconButton
          icon={RotateCw}
          label={t('chat.actions.retryAria')}
          title={
            actions.retryHint
              ? `${retryLabel} (${actions.retryHint})`
              : retryLabel
          }
          disabled={actions.retryDisabled}
          onClick={actions.onRetry}
        />
      ) : null}

      {actions?.onEdit ? (
        <ActionIconButton
          icon={Pencil}
          label={t('chat.actions.editAndResend')}
          title={editLabel}
          disabled={actions.editDisabled}
          onClick={actions.onEdit}
        />
      ) : null}

      {actions?.onRewind ? (
        <ActionIconButton
          icon={RotateCcw}
          label={rewindLabel}
          title={rewindTitle}
          disabled={actions.rewindDisabled}
          onClick={actions.onRewind}
        />
      ) : null}

      {extra}

      {hasMenu ? (
        <button
          ref={triggerRef}
          type="button"
          className={styles.iconBtn}
          aria-label={t('chat.actions.moreAria')}
          title={t('chat.actions.moreTitle')}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          data-active={menuOpen ? 'true' : undefined}
          onClick={() => {
            if (menuOpen) {
              closeMenu(false)
            } else {
              if (triggerRef.current) {
                setPlacement(
                  computeMenuPlacement(triggerRef.current, align, null),
                )
              }
              setMenuOpen(true)
            }
          }}
        >
          <MoreHorizontal size={13.5} aria-hidden="true" />
        </button>
      ) : null}

      {present && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={bindMenuRef}
              id={menuId}
              role="menu"
              aria-label={t('chat.actions.menuAria')}
              data-message-actions="true"
              data-message-actions-menu="true"
              data-state={menuOpen ? 'open' : 'closed'}
              data-flip-up={placement.flipUp ? 'true' : undefined}
              aria-hidden={!menuOpen || undefined}
              inert={!menuOpen}
              tabIndex={-1}
              className={cn('vela-dropdown', menuOrigin, styles.menu)}
              style={{ left: placement.left, top: placement.top }}
              onKeyDown={(event) =>
                handleMenuArrowKeys(menuNodeRef.current, event)
              }
            >
              {fullTime ? (
                <div className={styles.menuHead}>{fullTime}</div>
              ) : null}

              {copyMarkdown ? (
                <>
                  <ActionMenuItem
                    icon={Copy}
                    label={t('chat.actions.copyAsMarkdown')}
                    onClick={(event) => {
                      closeMenu(event.detail === 0)
                      handleCopy('markdown')
                    }}
                  />
                  <ActionMenuItem
                    icon={FileText}
                    label={t('chat.actions.copyAsPlainText')}
                    onClick={(event) => {
                      closeMenu(event.detail === 0)
                      handleCopy('plain')
                    }}
                  />
                </>
              ) : null}

              {actions?.onReply ? (
                <ActionMenuItem
                  icon={Reply}
                  label={t('chat.actions.reply')}
                  onClick={() => {
                    closeMenu(false)
                    actions.onReply?.()
                  }}
                />
              ) : null}

              {hasGroup1 && hasGroup2 ? (
                <hr className={styles.menuSep} />
              ) : null}

              {actions?.onRetry ? (
                <ActionMenuItem
                  icon={RotateCw}
                  label={retryLabel}
                  hint={actions.retryHint}
                  disabled={actions.retryDisabled}
                  onClick={() => {
                    closeMenu(false)
                    actions.onRetry?.()
                  }}
                />
              ) : null}

              {actions?.onEdit ? (
                <ActionMenuItem
                  icon={Pencil}
                  label={editLabel}
                  hint={actions.editHint}
                  disabled={actions.editDisabled}
                  onClick={() => {
                    closeMenu(false)
                    actions.onEdit?.()
                  }}
                />
              ) : null}

              {actions?.onFork ? (
                <ActionMenuItem
                  icon={GitBranch}
                  label={actions.forkLabel ?? t('chat.actions.forkFromHere')}
                  disabled={actions.forkDisabled}
                  onClick={() => {
                    closeMenu(false)
                    actions.onFork?.()
                  }}
                />
              ) : null}

              {actions?.onRewind ? (
                <ActionMenuItem
                  icon={RotateCcw}
                  label={rewindLabel}
                  hint={actions.rewindHint}
                  disabled={actions.rewindDisabled}
                  onClick={() => {
                    closeMenu(false)
                    actions.onRewind?.()
                  }}
                />
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  ) : null

  if (!persistentLeading) return hoverBar

  return (
    <div className={styles.footerWithPersistent} data-turn-footer="true">
      {persistentLeading}
      {hoverBar}
    </div>
  )
}
