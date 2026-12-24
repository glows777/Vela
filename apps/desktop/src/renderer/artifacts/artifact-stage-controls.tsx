/**
 * Modular header & canvas controls for `<ArtifactsPanel />`:
 * - `ArtifactSwitcherPopover`: header-left title switcher & version pill
 * - `ArtifactOverflowMenu`: `[⋯]` overflow actions (Pop out, External network, Reload, Copy source, Open in browser)
 * - `ArtifactCommentNote`: warm `--vela-note-paper` anchored note popover for pick-element feedback
 * - `ArtifactErrorStrip`: progressive-disclosure bottom runtime error strip with `Fix in chat`
 */

import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Download,
  Globe,
  Monitor,
  MoreHorizontal,
  PictureInPicture2,
  RefreshCw,
  Send,
  Smartphone,
  Tablet,
  X,
} from 'lucide-react'
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { useI18n } from '../i18n.tsx'
import { CodeLineSpans } from '../inspector/files-parts.tsx'
import { inspectorStyles as codeStyles } from '../inspector/inspector-styles.ts'
import { useHighlightedLines } from '../inspector/shiki-highlighter.ts'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import { ArtifactKindIcon } from './artifact-card.tsx'
import {
  type ArtifactPickedElement,
  type ArtifactRuntimeError,
  type ArtifactViewportMode,
  localizeArtifactKindLabel,
  type SessionArtifactItem,
} from './artifact-types.ts'

export function ArtifactSwitcherPopover({
  artifacts,
  active,
  onSelect,
}: {
  artifacts: readonly SessionArtifactItem[]
  active: SessionArtifactItem
  onSelect: (id: string) => void
}) {
  const { t } = useI18n()
  const { open, setOpen, wrapRef, present, contentRef } = useAnchoredPopover()

  return (
    <div
      ref={wrapRef}
      className="relative flex min-w-0 flex-1 items-center app-no-drag"
    >
      <button
        type="button"
        data-artifact-switcher-trigger="true"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={active.title}
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex min-w-0 max-w-full items-center gap-1.5 h-[30px] px-2 -ml-1 rounded-control border-0 bg-transparent text-left text-ink cursor-default hover:bg-menu-hover transition-colors duration-micro ease-standard"
      >
        <ArtifactKindIcon
          kind={active.kind}
          size={14}
          className="flex-none text-teal"
        />
        <span className="min-w-0 truncate text-[length:var(--vela-text-sm)] font-semibold tracking-[-0.015em]">
          {active.title}
        </span>
        {active.versionCount > 1 ? (
          <span
            className="inline-flex flex-none items-center rounded-[var(--vela-radius-pill)] bg-fill-quiet px-1.5 py-0.5 font-mono text-[10.5px] font-medium leading-none text-muted tabular-nums"
            data-artifact-header-version={`v${active.version}`}
          >
            v{active.version}
          </span>
        ) : null}
        <ChevronDown
          size={13}
          className={cn(
            'flex-none text-subtle transition-transform duration-micro ease-standard',
            open && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </button>

      {present ? (
        <div
          ref={contentRef}
          data-state={open ? 'open' : 'closed'}
          aria-hidden={!open || undefined}
          inert={!open}
          role="listbox"
          aria-label={t('artifacts.switcher.sessionAria')}
          className="vela-dropdown origin-top-left absolute left-0 top-[calc(100%+6px)] z-30 w-[296px] max-h-[340px] overflow-y-auto p-1 rounded-inner border border-paper-edge bg-paper shadow-popover"
        >
          <div className="px-2.5 py-1 text-[11px] font-semibold text-muted select-none">
            {t('artifacts.switcher.countHeader', { count: artifacts.length })}
          </div>
          {artifacts.map((item) => {
            const selected = item.id === active.id
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={selected}
                data-artifact-switcher-item={item.id}
                onClick={() => {
                  onSelect(item.id)
                  setOpen(false)
                }}
                className={cn(
                  'flex w-full items-center gap-2 px-2 py-1.5 border-0 rounded-[var(--vela-radius-sm)] text-left cursor-default transition-colors duration-micro ease-standard',
                  selected
                    ? 'bg-nav-selected text-on-nav-selected font-medium'
                    : 'bg-transparent text-ink hover:bg-menu-hover',
                )}
              >
                <ArtifactKindIcon
                  kind={item.kind}
                  size={13.5}
                  className={cn(
                    'flex-none',
                    selected ? 'text-on-nav-selected' : 'text-muted',
                  )}
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <span className="truncate text-[12.5px] leading-[1.3]">
                      {item.title}
                    </span>
                    {item.versionCount > 1 ? (
                      <span className="flex-none font-mono text-[10px] opacity-75 tabular-nums">
                        v{item.version}
                      </span>
                    ) : null}
                  </span>
                  <span
                    className={cn(
                      'truncate text-[11px] leading-[1.25]',
                      selected ? 'opacity-80' : 'text-subtle',
                    )}
                  >
                    {localizeArtifactKindLabel(item.kind, t)}
                  </span>
                </span>
                {selected ? (
                  <Check size={13} className="flex-none" aria-hidden="true" />
                ) : null}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

export function ArtifactViewportToggle({
  value,
  onChange,
}: {
  value: ArtifactViewportMode
  onChange: (next: ArtifactViewportMode) => void
}) {
  const { t } = useI18n()
  const options: ReadonlyArray<{
    value: ArtifactViewportMode
    label: string
    icon: typeof Monitor
  }> = [
    { value: 'fill', label: t('artifacts.viewport.fill'), icon: Monitor },
    { value: 'tablet', label: t('artifacts.viewport.tablet'), icon: Tablet },
    {
      value: 'mobile',
      label: t('artifacts.viewport.mobile'),
      icon: Smartphone,
    },
  ]

  return (
    <div
      role="toolbar"
      aria-label={t('artifacts.viewport.aria')}
      data-artifact-viewport-toggle="true"
      className="inline-flex flex-none items-center gap-[2px] rounded-[9px] border border-line bg-surface-subtle p-[2px]"
    >
      {options.map((option) => {
        const active = option.value === value
        const Icon = option.icon
        return (
          <button
            key={option.value}
            type="button"
            data-artifact-viewport={option.value}
            aria-label={option.label}
            aria-pressed={active}
            title={option.label}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onChange(option.value)}
            className={cn(
              'grid place-items-center size-[22px] p-0 border-0 rounded-[6.5px] cursor-default transition-colors duration-micro ease-standard',
              active
                ? 'bg-paper text-ink shadow-tab dark:bg-surface-active'
                : 'bg-transparent text-muted hover:text-ink',
            )}
          >
            <Icon size={12.5} aria-hidden="true" />
          </button>
        )
      })}
    </div>
  )
}

/** Responsive viewport backdrop and framed container for HTML/JSX preview iframes. */
export function ArtifactViewportFrame({
  interactive,
  viewport,
  children,
}: {
  interactive: boolean
  viewport: ArtifactViewportMode
  children: ReactNode
}) {
  const { t } = useI18n()
  const framed = interactive && (viewport === 'tablet' || viewport === 'mobile')
  const viewportWidth = framed ? (viewport === 'tablet' ? 768 : 390) : undefined
  const areaRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const area = areaRef.current
    const frame = frameRef.current
    if (!viewportWidth || !area || !frame) return

    // Measure the space below the caption, independent of the unscaled frame.
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      if (!width) return
      // Chromium snaps the uniform border to device pixels at fractional display scales.
      const borders = 2 * parseFloat(getComputedStyle(frame).borderLeftWidth)
      const scale = Math.min(1, width / (viewportWidth + borders))
      frame.style.height = `${Math.max(0, height / scale - borders)}px`
      frame.style.transform = `scale(${scale})`
    })
    observer.observe(area)
    return () => {
      observer.disconnect()
      frame.style.height = ''
      frame.style.transform = ''
    }
  }, [viewportWidth])

  return (
    <div
      data-artifact-viewport-stage={interactive ? viewport : undefined}
      className={cn(
        'flex flex-1 min-h-0 size-full flex-col',
        framed && 'items-center overflow-clip bg-canvas px-4 py-3',
      )}
    >
      {framed ? (
        <div
          data-artifact-viewport-caption="true"
          className="mb-2 flex-none font-mono text-[11px] font-medium text-subtle tabular-nums select-none"
        >
          {viewport === 'tablet'
            ? t('artifacts.viewport.tabletCaption')
            : t('artifacts.viewport.mobileCaption')}
        </div>
      ) : null}
      <div ref={areaRef} className="flex flex-1 min-h-0 w-full flex-col">
        <div
          ref={frameRef}
          data-artifact-viewport-frame={interactive ? viewport : undefined}
          style={{ width: viewportWidth }}
          className={cn(
            'flex min-h-0 flex-col',
            framed
              ? 'mx-auto box-content flex-none origin-top-left overflow-hidden rounded-paper border border-paper-edge bg-paper shadow-paper'
              : 'w-full flex-1',
          )}
        >
          {children}
        </div>
      </div>
    </div>
  )
}

export function ArtifactOverflowMenu({
  canPopout,
  canToggleNetwork,
  allowNetwork,
  canCopySource,
  canSaveAs = false,
  canOpenBrowser,
  copied,
  onPopout,
  onToggleNetwork,
  onReload,
  onCopySource,
  onSaveAs,
  onOpenInBrowser,
}: {
  canPopout: boolean
  canToggleNetwork: boolean
  allowNetwork: boolean
  canCopySource: boolean
  canSaveAs?: boolean
  canOpenBrowser: boolean
  copied: boolean
  onPopout: () => void
  onToggleNetwork: () => void
  onReload: () => void
  onCopySource: () => void
  onSaveAs?: () => void
  onOpenInBrowser: () => void
}) {
  const { t } = useI18n()
  const { open, setOpen, wrapRef, present, contentRef } = useAnchoredPopover()

  const itemClass =
    'flex w-full items-center justify-between gap-3 px-2.5 py-1.5 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-left text-[length:var(--vela-text-xs)] font-medium text-ink cursor-default hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none disabled:opacity-45'

  return (
    <div ref={wrapRef} className="relative flex-none">
      <button
        type="button"
        data-artifact-overflow-trigger="true"
        aria-label={t('artifacts.actions.moreArtifactActions')}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t('artifacts.actions.moreActions')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((prev) => !prev)}
        className="grid place-items-center size-[var(--vela-control-xs)] p-0 border-0 rounded-control bg-transparent text-muted cursor-default hover:bg-menu-hover hover:text-ink"
      >
        <MoreHorizontal size={14} aria-hidden="true" />
      </button>

      {present ? (
        <div
          ref={contentRef}
          data-state={open ? 'open' : 'closed'}
          aria-hidden={!open || undefined}
          inert={!open}
          role="menu"
          aria-label={t('artifacts.actions.menuAria')}
          className="vela-dropdown origin-top-right absolute right-0 top-[calc(100%+6px)] z-30 min-w-[228px] p-1 rounded-inner border border-paper-edge bg-paper shadow-popover"
        >
          {canPopout ? (
            <button
              type="button"
              role="menuitem"
              className={itemClass}
              onClick={() => {
                setOpen(false)
                onPopout()
              }}
            >
              <span className="inline-flex items-center gap-2">
                <PictureInPicture2 size={13} aria-hidden="true" />
                <span>{t('artifacts.actions.popOutWindow')}</span>
              </span>
            </button>
          ) : null}

          {canToggleNetwork ? (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={allowNetwork}
              data-artifact-network-toggle="true"
              className={itemClass}
              onClick={() => {
                setOpen(false)
                onToggleNetwork()
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Globe size={13} aria-hidden="true" />
                <span>{t('artifacts.actions.externalNetwork')}</span>
              </span>
              <span
                className={cn(
                  'rounded-[var(--vela-radius-pill)] px-1.5 py-0.5 text-[10.5px] font-medium',
                  allowNetwork
                    ? 'bg-live-soft text-live'
                    : 'bg-fill-quiet text-muted',
                )}
              >
                {allowNetwork
                  ? t('artifacts.actions.networkAllowed')
                  : t('artifacts.actions.networkBlocked')}
              </span>
            </button>
          ) : null}

          <button
            type="button"
            role="menuitem"
            className={itemClass}
            onClick={() => {
              setOpen(false)
              onReload()
            }}
          >
            <span className="inline-flex items-center gap-2">
              <RefreshCw size={13} aria-hidden="true" />
              <span>{t('artifacts.actions.reload')}</span>
            </span>
          </button>

          {canCopySource ? (
            <button
              type="button"
              role="menuitem"
              className={itemClass}
              onClick={() => {
                onCopySource()
                setOpen(false)
              }}
            >
              <span className="inline-flex items-center gap-2">
                <CopyIcon copied={copied} size={13} />
                <span>
                  {copied
                    ? t('artifacts.actions.copiedSource')
                    : t('artifacts.actions.copySource')}
                </span>
              </span>
            </button>
          ) : null}

          {canSaveAs && onSaveAs ? (
            <button
              type="button"
              role="menuitem"
              data-artifact-save-as="true"
              className={itemClass}
              onClick={() => {
                setOpen(false)
                onSaveAs()
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Download size={13} aria-hidden="true" />
                <span>{t('artifacts.actions.saveAs')}</span>
              </span>
            </button>
          ) : null}

          {canOpenBrowser ? (
            <button
              type="button"
              role="menuitem"
              className={itemClass}
              onClick={() => {
                setOpen(false)
                onOpenInBrowser()
              }}
            >
              <span className="inline-flex items-center gap-2">
                <ArrowUpRight size={13} aria-hidden="true" />
                <span>{t('artifacts.actions.openInBrowser')}</span>
              </span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function ArtifactCommentNote({
  picked,
  containerSize,
  onCancel,
  onSubmit,
}: {
  picked: ArtifactPickedElement
  containerSize: { width: number; height: number }
  onCancel: () => void
  onSubmit: (comment: string) => void
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  const noteWidth = 296
  const noteHeight = 176
  const pad = 12
  const maxLeft = Math.max(pad, containerSize.width - noteWidth - pad)
  const maxTop = Math.max(pad, containerSize.height - noteHeight - pad)
  const preferredLeft = picked.rect.x + Math.min(picked.rect.width, 40)
  const preferredTop = picked.rect.y + picked.rect.height + 10
  const left = Math.max(pad, Math.min(preferredLeft, maxLeft))
  const top =
    preferredTop > maxTop
      ? Math.max(pad, picked.rect.y - noteHeight - 10)
      : Math.max(pad, preferredTop)

  const handleSend = () => {
    const trimmed = text.trim()
    if (!trimmed) return
    onSubmit(trimmed)
    setText('')
  }

  return (
    <div
      data-artifact-comment-note="true"
      role="dialog"
      aria-label={t('artifacts.comment.addAria')}
      style={{
        left: `${Math.round(left)}px`,
        top: `${Math.round(top)}px`,
        width: `${noteWidth}px`,
      }}
      className="absolute z-20 flex flex-col gap-2 rounded-paper border border-paper-edge bg-note-paper p-3 text-note-ink shadow-note"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-semibold leading-[1.3] opacity-75">
            {t('artifacts.comment.onSelection')}
          </div>
          <div className="truncate font-mono text-[11px] leading-[1.35] opacity-90">
            {picked.textExcerpt || picked.selector}
          </div>
        </div>
        <button
          type="button"
          aria-label={t('artifacts.comment.closeNoteAria')}
          onClick={onCancel}
          className="grid flex-none place-items-center size-5 rounded-[5px] border-0 bg-transparent text-note-ink opacity-65 cursor-default hover:opacity-100"
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>

      <textarea
        ref={textareaRef}
        rows={3}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onCancel()
          } else if (
            event.key === 'Enter' &&
            (event.metaKey || event.ctrlKey)
          ) {
            event.preventDefault()
            handleSend()
          }
        }}
        placeholder={t('artifacts.comment.placeholder')}
        className="w-full resize-none rounded-control border border-paper-edge bg-paper px-2.5 py-2 text-[12.5px] leading-[1.45] text-ink placeholder:text-subtle select-text cursor-text focus:outline-none focus:border-border-strong"
      />

      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="h-[26px] px-2.5 rounded-[var(--vela-radius-pill)] border-0 bg-transparent text-[11.5px] font-medium text-note-ink opacity-75 cursor-default hover:opacity-100"
        >
          {t('common.action.cancel')}
        </button>
        <button
          type="button"
          data-artifact-comment-send="true"
          disabled={!text.trim()}
          onClick={handleSend}
          className="inline-flex items-center gap-1.5 h-[26px] px-3 rounded-[var(--vela-radius-pill)] border-0 bg-button text-[11.5px] font-medium text-on-button cursor-default hover:bg-button-hover active:bg-button-active disabled:opacity-45"
        >
          <Send size={11} aria-hidden="true" />
          <span>{t('artifacts.comment.sendToAgent')}</span>
        </button>
      </div>
    </div>
  )
}

export function ArtifactErrorStrip({
  error,
  onFixInChat,
  onDismiss,
}: {
  error: ArtifactRuntimeError
  onFixInChat: () => void
  onDismiss: () => void
}) {
  const { t } = useI18n()
  const location =
    error.lineno !== undefined
      ? error.colno !== undefined
        ? t('artifacts.error.lineCol', {
            line: error.lineno,
            col: error.colno,
          })
        : t('artifacts.error.lineOnly', { line: error.lineno })
      : undefined

  return (
    <div
      role="alert"
      data-artifact-error-strip="true"
      className="flex flex-none items-center justify-between gap-2.5 border-t border-paper-edge bg-paper px-3.5 py-2 shadow-strip"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span
          className="size-2 flex-none rounded-[var(--vela-radius-round)] bg-accent"
          aria-hidden="true"
        />
        <span
          className="truncate text-[12px] font-medium text-ink"
          title={error.message}
        >
          {error.message}
        </span>
        {location ? (
          <span className="flex-none font-mono text-[11px] text-subtle tabular-nums">
            {location}
          </span>
        ) : null}
      </div>

      <div className="flex flex-none items-center gap-1.5">
        <button
          type="button"
          onClick={onDismiss}
          className="h-[26px] px-2 rounded-[var(--vela-radius-pill)] border-0 bg-transparent text-[11.5px] font-medium text-muted cursor-default hover:bg-menu-hover hover:text-ink"
        >
          {t('artifacts.actions.dismiss')}
        </button>
        <button
          type="button"
          data-artifact-fix-btn="true"
          onClick={onFixInChat}
          className="inline-flex items-center gap-1 h-[26px] px-3 rounded-[var(--vela-radius-pill)] border-0 bg-button text-[11.5px] font-medium text-on-button cursor-default hover:bg-button-hover active:bg-button-active"
        >
          <span>{t('artifacts.error.fixInChat')}</span>
        </button>
      </div>
    </div>
  )
}

type ArtifactLoadErrorKey =
  | 'artifacts.error.previewServiceUnavailable'
  | 'artifacts.error.mcpServiceUnavailable'
  | 'artifacts.error.openArtifactServiceUnavailable'
  | 'artifacts.error.previewUrlDisallowed'

export type ArtifactLoadError = { key: ArtifactLoadErrorKey } | { text: string }

/** Shared loading / error status view for sandboxed artifact stage subcomponents. */
export function ArtifactStageFallback({
  loadError,
}: {
  loadError: ArtifactLoadError | null
}) {
  const { t } = useI18n()
  if (loadError) {
    return (
      <div className={codeStyles.alert} role="alert">
        <span>{'key' in loadError ? t(loadError.key) : loadError.text}</span>
      </div>
    )
  }
  return (
    <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-muted">
      {t('artifacts.loadingPreview')}
    </div>
  )
}

/** Empty state for `<ArtifactsPanel />` when the session has no artifacts yet. */
export function ArtifactsEmptyState({
  maximized = false,
  sidebarCollapsed = false,
  isMac = false,
  onClose,
  showHeader = false,
}: {
  maximized?: boolean
  sidebarCollapsed?: boolean
  isMac?: boolean
  onClose?: () => void
  showHeader?: boolean
}) {
  const { t } = useI18n()
  return (
    <section
      className="flex flex-1 flex-col min-h-0 bg-paper text-ink"
      data-artifacts-panel="true"
      aria-label={t('artifacts.panel.title')}
    >
      {showHeader ? (
        <header
          className="flex flex-none items-center justify-between gap-2 h-[var(--vela-header-height)] px-3.5 border-b border-b-hairline data-[maximized=true]:app-drag data-[maximized=true]:data-[sidebar-collapsed=true]:data-[mac=true]:pl-[84px]"
          data-maximized={maximized ? 'true' : undefined}
          data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
          data-mac={isMac ? 'true' : undefined}
        >
          <h2 className="m-0 text-[length:var(--vela-text-sm)] font-semibold tracking-[-0.015em] text-ink">
            {t('artifacts.panel.title')}
          </h2>
          <div className="flex flex-none items-center gap-1 app-no-drag">
            {onClose ? (
              <button
                type="button"
                aria-label={t('artifacts.actions.closeArtifacts')}
                title={t('common.action.close')}
                onClick={onClose}
                className="grid place-items-center size-[var(--vela-control-xs)] p-0 border-0 rounded-control bg-transparent text-muted cursor-default hover:bg-menu-hover hover:text-ink"
              >
                <X size={14} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </header>
      ) : null}
      <div className="flex flex-1 items-center justify-center p-6 text-center text-[length:var(--vela-text-xs)] text-muted">
        {t('artifacts.empty')}
      </div>
    </section>
  )
}

/** Syntax-highlighted line-numbered source code view for `<ArtifactsPanel />`. */
export function ArtifactCodeView({
  title,
  sourceText,
  language,
}: {
  title: string
  sourceText: string
  language: string
}) {
  const { t } = useI18n()
  const highlightedLines = useHighlightedLines(
    sourceText || undefined,
    language,
  )

  return (
    <div className={codeStyles.codeScroll}>
      <table
        className={codeStyles.codeTable}
        aria-label={t('artifacts.code.sourceAria', { title })}
      >
        <tbody>
          {highlightedLines.map((line) => (
            <tr key={line.lineNumber}>
              <td className={codeStyles.gutter} aria-hidden="true">
                {line.lineNumber}
              </td>
              <td className={codeStyles.codeCell}>
                <CodeLineSpans spans={line.spans} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
