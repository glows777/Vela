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
  MoreHorizontal,
  Pencil,
  Reply,
  RotateCcw,
  RotateCw,
} from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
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
  copyPlainText?: string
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

type MenuPlacement = {
  left: number
  top: number
  flipUp: boolean
}

function computeMenuPlacement(
  anchor: HTMLElement,
  align: 'start' | 'end',
  panel: HTMLElement | null,
): MenuPlacement {
  const rect = anchor.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const maxWidth = Math.max(180, vw - EDGE_MARGIN * 2)
  const width = Math.min(panel?.offsetWidth || EST_MENU_WIDTH, maxWidth)
  const height = panel?.offsetHeight || EST_MENU_HEIGHT
  const maxLeft = Math.max(EDGE_MARGIN, vw - width - EDGE_MARGIN)
  const maxTop = Math.max(EDGE_MARGIN, vh - height - EDGE_MARGIN)
  const rawLeft = align === 'end' ? rect.right - width : rect.left
  const left = clamp(rawLeft, EDGE_MARGIN, maxLeft)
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

export function resolveActionHandlers(
  base: MessageActionHandlers | undefined,
  override: MessageActionHandlers | undefined,
  defaults: {
    copyMarkdown?: string
    onReply?: () => void
    onRetry?: () => void
  },
): MessageActionHandlers | undefined {
  const copyMarkdown =
    override?.copyMarkdown ?? base?.copyMarkdown ?? defaults.copyMarkdown
  const copyPlainText = override?.copyPlainText ?? base?.copyPlainText
  const onReply = override?.onReply ?? base?.onReply ?? defaults.onReply
  const onRetry = override?.onRetry ?? base?.onRetry ?? defaults.onRetry
  const retryLabel = override?.retryLabel ?? base?.retryLabel
  const retryHint = override?.retryHint ?? base?.retryHint
  const retryDisabled = override?.retryDisabled ?? base?.retryDisabled
  const onEdit = override?.onEdit ?? base?.onEdit
  const editLabel = override?.editLabel ?? base?.editLabel
  const editHint = override?.editHint ?? base?.editHint
  const editDisabled = override?.editDisabled ?? base?.editDisabled
  const onFork = override?.onFork ?? base?.onFork
  const forkDisabled = override?.forkDisabled ?? base?.forkDisabled
  const onRewind = override?.onRewind ?? base?.onRewind
  const rewindLabel = override?.rewindLabel ?? base?.rewindLabel
  const rewindHint = override?.rewindHint ?? base?.rewindHint
  const rewindDisabled = override?.rewindDisabled ?? base?.rewindDisabled
  const branches = override?.branches ?? base?.branches
  if (
    !copyMarkdown &&
    !onReply &&
    !onRetry &&
    !onEdit &&
    !onFork &&
    !onRewind &&
    !(branches && branches.count > 1)
  ) {
    return undefined
  }
  return {
    copyMarkdown,
    copyPlainText,
    onReply,
    onRetry,
    retryLabel,
    retryHint,
    retryDisabled,
    onEdit,
    editLabel,
    editHint,
    editDisabled,
    onFork,
    forkDisabled,
    onRewind,
    rewindLabel,
    rewindHint,
    rewindDisabled,
    branches,
  }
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

export function MessageActionBar({
  messageRole,
  timestamp,
  timestampIso,
  actions,
  extra,
}: {
  messageRole: 'user' | 'assistant'
  timestamp?: string
  timestampIso?: string
  actions?: MessageActionHandlers
  extra?: ReactNode
}) {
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
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true })
    }
  }, [])

  useEffect(() => {
    if (!menuOpen) return
    menuNodeRef.current?.focus({ preventScroll: true })

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (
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

    const onResize = () => updatePlacement()

    document.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [menuOpen, closeMenu, updatePlacement])

  const copyMarkdown = actions?.copyMarkdown
  const copyPlainText = actions?.copyPlainText
  const handleCopy = useCallback(
    (mode: 'markdown' | 'plain') => {
      if (!copyMarkdown) return
      const payload =
        mode === 'markdown'
          ? copyMarkdown
          : (copyPlainText ??
            (markdownToPlainText(copyMarkdown) || copyMarkdown))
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
    [copyMarkdown, copyPlainText],
  )

  const fullTime = timestampIso ? formatFullTime(timestampIso) : undefined
  const branches =
    actions?.branches && actions.branches.count > 1
      ? actions.branches
      : undefined
  const hasGroup1 = Boolean(copyMarkdown || actions?.onReply)
  const hasGroup2 = Boolean(
    actions?.onRetry || actions?.onEdit || actions?.onFork || actions?.onRewind,
  )
  const hasMenu = Boolean(fullTime || hasGroup1 || hasGroup2)

  if (!timestamp && !branches && !hasGroup1 && !hasGroup2 && !extra) return null

  const copyAriaLabel =
    copyState === 'idle'
      ? 'Copy message'
      : copyState === 'copied'
        ? 'Copied message'
        : 'Could not copy message'
  const copyTitle =
    copyState === 'idle'
      ? 'Copy as Markdown'
      : copyState === 'copied'
        ? 'Copied'
        : 'Could not copy'
  const retryLabel = actions?.retryLabel ?? 'Retry'
  const editLabel = actions?.editLabel ?? 'Edit & resend'
  const rewindLabel = actions?.rewindLabel ?? 'Rewind to here'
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

  return (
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
            aria-label="Previous branch"
            title="Previous branch"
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
            aria-label="Next branch"
            title="Next branch"
            disabled={branches.disabled || branches.index >= branches.count - 1}
            onClick={branches.onNext}
          >
            <ChevronRight size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {actions?.onReply ? (
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="Reply to message"
          title="Reply"
          onClick={actions.onReply}
        >
          <Reply size={13.5} aria-hidden="true" />
        </button>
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
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="Retry message"
          title={
            actions.retryHint
              ? `${retryLabel} (${actions.retryHint})`
              : retryLabel
          }
          disabled={actions.retryDisabled}
          onClick={actions.onRetry}
        >
          <RotateCw size={13.5} aria-hidden="true" />
        </button>
      ) : null}

      {actions?.onEdit ? (
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="Edit & resend"
          title={editLabel}
          disabled={actions.editDisabled}
          onClick={actions.onEdit}
        >
          <Pencil size={13.5} aria-hidden="true" />
        </button>
      ) : null}

      {actions?.onRewind ? (
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={rewindLabel}
          title={rewindTitle}
          disabled={actions.rewindDisabled}
          onClick={actions.onRewind}
        >
          <RotateCcw size={13.5} aria-hidden="true" />
        </button>
      ) : null}

      {extra}
      {hasMenu ? (
        <button
          ref={triggerRef}
          type="button"
          className={styles.iconBtn}
          aria-label="More message actions"
          title="More actions"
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
              aria-label="Message actions"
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
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.menuItem}
                    onClick={(event) => {
                      closeMenu(event.detail === 0)
                      handleCopy('markdown')
                    }}
                  >
                    <Copy
                      size={13.5}
                      className={styles.menuItemIcon}
                      aria-hidden="true"
                    />
                    <span>Copy as Markdown</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.menuItem}
                    onClick={(event) => {
                      closeMenu(event.detail === 0)
                      handleCopy('plain')
                    }}
                  >
                    <FileText
                      size={13.5}
                      className={styles.menuItemIcon}
                      aria-hidden="true"
                    />
                    <span>Copy as Plain Text</span>
                  </button>
                </>
              ) : null}

              {actions?.onReply ? (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  onClick={() => {
                    closeMenu(false)
                    actions.onReply?.()
                  }}
                >
                  <Reply
                    size={13.5}
                    className={styles.menuItemIcon}
                    aria-hidden="true"
                  />
                  <span>Reply</span>
                </button>
              ) : null}

              {hasGroup1 && hasGroup2 ? (
                <hr className={styles.menuSep} />
              ) : null}

              {actions?.onRetry ? (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  disabled={actions.retryDisabled}
                  onClick={() => {
                    closeMenu(false)
                    actions.onRetry?.()
                  }}
                >
                  <RotateCw
                    size={13.5}
                    className={styles.menuItemIcon}
                    aria-hidden="true"
                  />
                  <span>{retryLabel}</span>
                  {actions.retryHint ? (
                    <span className={styles.menuItemHint}>
                      {actions.retryHint}
                    </span>
                  ) : null}
                </button>
              ) : null}

              {actions?.onEdit ? (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  disabled={actions.editDisabled}
                  onClick={() => {
                    closeMenu(false)
                    actions.onEdit?.()
                  }}
                >
                  <Pencil
                    size={13.5}
                    className={styles.menuItemIcon}
                    aria-hidden="true"
                  />
                  <span>{editLabel}</span>
                  {actions.editHint ? (
                    <span className={styles.menuItemHint}>
                      {actions.editHint}
                    </span>
                  ) : null}
                </button>
              ) : null}

              {actions?.onFork ? (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  disabled={actions.forkDisabled}
                  onClick={() => {
                    closeMenu(false)
                    actions.onFork?.()
                  }}
                >
                  <GitBranch
                    size={13.5}
                    className={styles.menuItemIcon}
                    aria-hidden="true"
                  />
                  <span>Fork from here</span>
                </button>
              ) : null}

              {actions?.onRewind ? (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  disabled={actions.rewindDisabled}
                  onClick={() => {
                    closeMenu(false)
                    actions.onRewind?.()
                  }}
                >
                  <RotateCcw
                    size={13.5}
                    className={styles.menuItemIcon}
                    aria-hidden="true"
                  />
                  <span>{rewindLabel}</span>
                  {actions.rewindHint ? (
                    <span className={styles.menuItemHint}>
                      {actions.rewindHint}
                    </span>
                  ) : null}
                </button>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}
