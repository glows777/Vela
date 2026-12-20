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
  Globe,
  MoreHorizontal,
  PictureInPicture2,
  RefreshCw,
  Send,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { tokenizeCode } from '../components/code-highlight.ts'
import { splitTokensIntoLines } from '../inspector/files-helpers.ts'
import {
  inspectorStyles as codeStyles,
  SYNTAX_TOKEN_CLASS,
} from '../inspector/inspector-styles.ts'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { useDialogPresence } from '../ui/dialog.tsx'
import { ArtifactKindIcon } from './artifact-card.tsx'
import type {
  ArtifactPickedElement,
  ArtifactRuntimeError,
  SessionArtifactItem,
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
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const { present, contentRef } = useDialogPresence(open, 105)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        event.target instanceof Node &&
        !wrapRef.current.contains(event.target)
      ) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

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
          aria-label="Session artifacts"
          className="vela-dropdown origin-top-left absolute left-0 top-[calc(100%+6px)] z-30 w-[296px] max-h-[340px] overflow-y-auto p-1 rounded-inner border border-paper-edge bg-paper shadow-popover"
        >
          <div className="px-2.5 py-1 text-[11px] font-semibold text-muted select-none">
            Artifacts ({artifacts.length})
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
                    {item.kindLabel}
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

export function ArtifactOverflowMenu({
  canPopout,
  canToggleNetwork,
  allowNetwork,
  canCopySource,
  canOpenBrowser,
  copied,
  onPopout,
  onToggleNetwork,
  onReload,
  onCopySource,
  onOpenInBrowser,
}: {
  canPopout: boolean
  canToggleNetwork: boolean
  allowNetwork: boolean
  canCopySource: boolean
  canOpenBrowser: boolean
  copied: boolean
  onPopout: () => void
  onToggleNetwork: () => void
  onReload: () => void
  onCopySource: () => void
  onOpenInBrowser: () => void
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const { present, contentRef } = useDialogPresence(open, 105)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        event.target instanceof Node &&
        !wrapRef.current.contains(event.target)
      ) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const itemClass =
    'flex w-full items-center justify-between gap-3 px-2.5 py-1.5 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-left text-[length:var(--vela-text-xs)] font-medium text-ink cursor-default hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none disabled:opacity-45'

  return (
    <div ref={wrapRef} className="relative flex-none">
      <button
        type="button"
        data-artifact-overflow-trigger="true"
        aria-label="More artifact actions"
        aria-haspopup="menu"
        aria-expanded={open}
        title="More actions"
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
          aria-label="Artifact actions"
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
                <span>Pop out window</span>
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
                <span>External network</span>
              </span>
              <span
                className={cn(
                  'rounded-[var(--vela-radius-pill)] px-1.5 py-0.5 text-[10.5px] font-medium',
                  allowNetwork
                    ? 'bg-live-soft text-live'
                    : 'bg-fill-quiet text-muted',
                )}
              >
                {allowNetwork ? 'Allowed' : 'Blocked'}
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
              <span>Reload</span>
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
                <span>{copied ? 'Copied source' : 'Copy source'}</span>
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
                <span>Open in browser</span>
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
      aria-label="Add artifact comment"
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
            Comment on selection
          </div>
          <div className="truncate font-mono text-[11px] leading-[1.35] opacity-90">
            {picked.textExcerpt || picked.selector}
          </div>
        </div>
        <button
          type="button"
          aria-label="Close comment note"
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
        placeholder="Describe what should change…"
        className="w-full resize-none rounded-control border border-paper-edge bg-paper px-2.5 py-2 text-[12.5px] leading-[1.45] text-ink placeholder:text-subtle select-text cursor-text focus:outline-none focus:border-border-strong"
      />

      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="h-[26px] px-2.5 rounded-[var(--vela-radius-pill)] border-0 bg-transparent text-[11.5px] font-medium text-note-ink opacity-75 cursor-default hover:opacity-100"
        >
          Cancel
        </button>
        <button
          type="button"
          data-artifact-comment-send="true"
          disabled={!text.trim()}
          onClick={handleSend}
          className="inline-flex items-center gap-1.5 h-[26px] px-3 rounded-[var(--vela-radius-pill)] border-0 bg-button text-[11.5px] font-medium text-on-button cursor-default hover:bg-button-hover active:bg-button-active disabled:opacity-45"
        >
          <Send size={11} aria-hidden="true" />
          <span>Send to agent</span>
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
  const location =
    error.lineno !== undefined
      ? `Line ${error.lineno}${error.colno !== undefined ? `:${error.colno}` : ''}`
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
          Dismiss
        </button>
        <button
          type="button"
          data-artifact-fix-btn="true"
          onClick={onFixInChat}
          className="inline-flex items-center gap-1 h-[26px] px-3 rounded-[var(--vela-radius-pill)] border-0 bg-button text-[11.5px] font-medium text-on-button cursor-default hover:bg-button-hover active:bg-button-active"
        >
          <span>Fix in chat</span>
        </button>
      </div>
    </div>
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
  const highlightedLines = useMemo(() => {
    if (!sourceText) return []
    return splitTokensIntoLines(tokenizeCode(sourceText, language))
  }, [sourceText, language])

  return (
    <div className={codeStyles.codeScroll}>
      <table
        className={codeStyles.codeTable}
        aria-label={`Source code for ${title}`}
      >
        <tbody>
          {highlightedLines.map((line) => (
            <tr key={line.lineNumber}>
              <td className={codeStyles.gutter} aria-hidden="true">
                {line.lineNumber}
              </td>
              <td className={codeStyles.codeCell}>
                {line.spans.length === 0
                  ? ' '
                  : line.spans.map((span) =>
                      span.kind === 'plain' ? (
                        <span key={span.key}>{span.text}</span>
                      ) : (
                        <span
                          key={span.key}
                          className={SYNTAX_TOKEN_CLASS[span.kind]}
                        >
                          {span.text}
                        </span>
                      ),
                    )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
