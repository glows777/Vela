import { ArrowUp, FileText, Image, RotateCw, Square, X } from 'lucide-react'
import {
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import { errorMessage } from '../errors.ts'
import { chooseDesktopFiles } from '../owner-api.ts'
import styles from './composer.module.css'
import { composerDraft } from './composer-drafts.ts'
import { localFile } from './draft-files.ts'
import { ImageViewer } from './image-preview.tsx'
import {
  filterSlashCommands,
  getActiveSlashQuery,
  type SlashCommandItem,
} from './slash-commands.ts'
import { SlashMenu } from './slash-menu.tsx'
import type { SlashExecutionResult } from './use-slash-executor.ts'

export const DISMISS_SLASH_EVENT = 'vela:dismiss-slash'

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export type ComposerToolbarContext = {
  slashOpen: boolean
  toggleSlash: () => void
  pickFiles: () => void
}

/**
 * Shared composer for Home, Projects, and Standalone Sessions: supports drafts,
 * file/image attachments (picker, paste, drop), `/` slash command autocomplete & execution,
 * and Enter-to-send / Shift+Enter newline.
 */
export function Composer({
  label,
  hint,
  draftKey,
  running = false,
  focusSignal = 0,
  allowAttachments = true,
  slashCommands,
  onSlashCommand,
  onConfirm,
  onSend,
  onStop,
  renderToolbar,
  children,
}: {
  label: string
  hint?: ReactNode
  draftKey: string
  /** Draws the composer edge that marks a live run (app.md, Running). */
  running?: boolean
  focusSignal?: number
  allowAttachments?: boolean
  slashCommands?: readonly SlashCommandItem[]
  onSlashCommand?: (rawText: string) => Promise<SlashExecutionResult>
  onConfirm?: () => void
  onSend: (
    text: string,
    attachments: ComposerAttachment[] | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  /** When running, queued, or waiting, shows a Stop square (beside Send while a draft or attachment is present). */
  onStop?: () => void
  renderToolbar?: (ctx: ComposerToolbarContext) => ReactNode
  children?: ReactNode
}) {
  const draft = composerDraft(draftKey)
  useSyncExternalStore(draft.subscribe, draft.snapshot)
  const { text, files, waiting } = draft
  const attachments = waiting ? [...waiting.files, ...files] : files
  const [dragOver, setDragOver] = useState(false)
  const [slashForcedOpen, setSlashForcedOpen] = useState(false)
  const [dismissedSlashText, setDismissedSlashText] = useState<string | null>(
    null,
  )
  const [slashIndex, setSlashIndex] = useState(0)
  const [commandBanner, setCommandBanner] = useState<{
    text: string
    isError?: boolean
  } | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)

  const write = (next: string) => {
    draft.write(next)
    setDismissedSlashText(null)
    if (!next.startsWith('/')) setSlashForcedOpen(false)
  }

  useEffect(() => {
    if (focusSignal > 0) field.current?.focus()
  }, [focusSignal])

  const activeQuery = getActiveSlashQuery(text)
  const slashDismissed =
    dismissedSlashText !== null && dismissedSlashText === text
  const slashOpen = Boolean(
    slashCommands?.length &&
      (slashForcedOpen || (activeQuery !== null && !slashDismissed)),
  )
  const filteredCommands = useMemo(() => {
    if (!slashOpen || !slashCommands?.length) return []
    const q = activeQuery ?? ''
    return filterSlashCommands(slashCommands, q)
  }, [slashOpen, slashCommands, activeQuery])

  const slashDismissible =
    (slashOpen && filteredCommands.length > 0) || slashForcedOpen

  const dismissSlash = () => {
    setSlashForcedOpen(false)
    if (text === '/' && slashOpen && filteredCommands.length > 0) write('')
    else if (activeQuery !== null) setDismissedSlashText(text)
  }

  const onDismissSlash = useEffectEvent(() => {
    if (composingRef.current) return
    dismissSlash()
  })

  useEffect(() => {
    const form = formRef.current
    if (!form || !slashDismissible) return
    const handle = () => onDismissSlash()
    form.addEventListener(DISMISS_SLASH_EVENT, handle)
    return () => form.removeEventListener(DISMISS_SLASH_EVENT, handle)
  }, [slashDismissible])

  useEffect(() => {
    if (activeQuery !== null || filteredCommands.length >= 0) {
      setSlashIndex(0)
    }
  }, [activeQuery, filteredCommands.length])

  const runTextOrCommand = (rawBody = draft.text, clear = true) => {
    const body = rawBody.trim()
    const skipSlash = slashDismissed && rawBody === text
    setSlashForcedOpen(false)
    setDismissedSlashText(null)
    const command =
      body.startsWith('/') && onSlashCommand && !skipSlash
        ? async () => {
            try {
              const res = await onSlashCommand(body)
              if (res.error)
                setCommandBanner({ text: res.error, isError: true })
              else if (res.notice) setCommandBanner({ text: res.notice })
              return res.handled
            } catch (cause) {
              setCommandBanner({ text: errorMessage(cause), isError: true })
              throw cause
            }
          }
        : undefined
    const source = field.current
    const isCurrent = () =>
      !!source?.isConnected && source.dataset.draft === draftKey
    draft.submit(body, onSend, isCurrent, command, clear, onConfirm)
  }

  const selectSlashItem = (item: SlashCommandItem) => {
    setSlashForcedOpen(false)
    setDismissedSlashText(null)
    if (item.submitAsPrompt || item.takesArgs || !onSlashCommand) {
      write(`/${item.name} `)
      requestAnimationFrame(() => field.current?.focus())
      return
    }
    runTextOrCommand(`/${item.name}`, text.trim().startsWith('/'))
  }

  const pickFiles = () => {
    if (!allowAttachments) return
    draft.add([
      {
        id: crypto.randomUUID(),
        name: 'Choose files',
        image: false,
        read: chooseDesktopFiles,
      },
    ])
    field.current?.focus()
  }

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!allowAttachments) return
    const items = [...(event.clipboardData?.items ?? [])]
    const imageFiles = items
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null)
      .map(localFile)
      .filter((file) => file.image)
    if (imageFiles.length === 0) return
    event.preventDefault()
    draft.add(imageFiles)
  }

  const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (!allowAttachments) return
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    if (!dragOver) setDragOver(true)
  }

  const handleDragLeave = (event: DragEvent<HTMLFormElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragOver(false)
    }
  }

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    setDragOver(false)
    if (!allowAttachments) return
    const files = [...(event.dataTransfer?.files ?? [])]
    if (files.length === 0) return
    event.preventDefault()
    draft.add(files.map(localFile))
    field.current?.focus()
  }

  const toggleSlash = () => {
    if (!slashCommands?.length) return
    if (slashOpen) {
      setSlashForcedOpen(false)
      if (activeQuery !== null) setDismissedSlashText(text)
    } else {
      setDismissedSlashText(null)
      setSlashForcedOpen(true)
    }
    requestAnimationFrame(() => field.current?.focus())
  }

  const canSend = text.trim() !== '' || attachments.length > 0

  return (
    <div className={styles.wrap}>
      {draft.rejected && canSend && (
        <span role="alert" className={styles.hint}>
          Message not sent. Review the restored draft before sending again.
        </span>
      )}
      {commandBanner ? (
        <div
          className={styles.commandBanner}
          data-error={commandBanner.isError ? 'true' : undefined}
          role={commandBanner.isError ? 'alert' : 'status'}
        >
          <pre className={styles.commandBannerText}>{commandBanner.text}</pre>
          <button
            type="button"
            className={styles.commandBannerClose}
            aria-label="Dismiss command output"
            onClick={() => setCommandBanner(null)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      <form
        ref={formRef}
        data-slash-open={slashDismissible ? 'true' : undefined}
        className={[
          styles.composer,
          running ? styles.running : '',
          dragOver ? styles.dragOver : '',
        ]
          .filter(Boolean)
          .join(' ')}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onKeyDown={(event) => {
          if (
            event.defaultPrevented ||
            !slashDismissible ||
            event.key !== 'Escape' ||
            composingRef.current ||
            event.nativeEvent.isComposing
          ) {
            return
          }
          if (
            event.target instanceof Node &&
            !event.currentTarget.contains(event.target)
          ) {
            return
          }
          if (
            (event.target instanceof Element &&
              event.target.closest('[popover]')) ||
            document.querySelector('[popover]:popover-open')
          ) {
            return
          }
          event.preventDefault()
          event.stopPropagation()
          dismissSlash()
        }}
        onSubmit={(event) => {
          event.preventDefault()
          runTextOrCommand()
        }}
      >
        {slashOpen && filteredCommands.length > 0 ? (
          <SlashMenu
            items={filteredCommands}
            activeIndex={Math.min(slashIndex, filteredCommands.length - 1)}
            onHover={setSlashIndex}
            onSelect={selectSlashItem}
          />
        ) : null}
        {attachments.length > 0 ? (
          <ul className={styles.attachStrip} aria-label="Attachments">
            {attachments.map((att) => (
              <li
                key={att.id}
                className={styles.attachChip}
                data-image={att.image || undefined}
                title={att.error || att.name}
              >
                {att.image && att.ready?.dataBase64 ? (
                  <ImageViewer
                    key={draftKey}
                    name={att.name}
                    className={styles.thumbnailButton}
                    load={async () =>
                      `data:${att.ready?.mimeType};base64,${att.ready?.dataBase64}`
                    }
                  >
                    <img
                      className={styles.thumbnail}
                      alt={att.name}
                      src={`data:${att.ready.mimeType};base64,${att.ready.dataBase64}`}
                    />
                  </ImageViewer>
                ) : att.image ? (
                  <Image size={12} aria-hidden="true" />
                ) : (
                  <FileText size={12} aria-hidden="true" />
                )}
                <span className={styles.attachName}>{att.name}</span>
                <span
                  className={styles.attachSize}
                  role={att.error ? 'alert' : undefined}
                >
                  {att.error
                    ? att.read
                      ? 'Read failed'
                      : att.error
                    : att.ready
                      ? formatAttachmentSize(att.ready.size)
                      : 'Reading…'}
                </span>
                {att.error && att.read && (
                  <button
                    type="button"
                    className={styles.attachRemove}
                    aria-label={`Retry ${att.name}`}
                    onClick={() => draft.retry(att)}
                  >
                    <RotateCw size={13} aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  className={styles.attachRemove}
                  aria-label={`Remove ${att.name}`}
                  onClick={() => draft.remove(att)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <textarea
          data-draft={draftKey}
          ref={field}
          className={styles.text}
          aria-label={label}
          placeholder={running ? 'Steer the running task.' : label}
          rows={2}
          value={text}
          onPaste={handlePaste}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onChange={(event) => write(event.target.value)}
          onKeyDown={(event) => {
            if (
              composingRef.current ||
              event.nativeEvent.isComposing ||
              event.key === 'Process'
            ) {
              return
            }
            if (slashOpen && filteredCommands.length > 0) {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setSlashIndex((idx) => (idx + 1) % filteredCommands.length)
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setSlashIndex(
                  (idx) =>
                    (idx - 1 + filteredCommands.length) %
                    filteredCommands.length,
                )
                return
              }
              if (event.key === 'Tab') {
                event.preventDefault()
                const picked =
                  filteredCommands[
                    Math.min(slashIndex, filteredCommands.length - 1)
                  ]
                if (picked) {
                  setSlashForcedOpen(false)
                  write(`/${picked.name} `)
                }
                return
              }
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                const picked =
                  filteredCommands[
                    Math.min(slashIndex, filteredCommands.length - 1)
                  ]
                if (picked) selectSlashItem(picked)
                return
              }
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              runTextOrCommand()
            }
          }}
        />
        <div className={styles.tools}>
          {renderToolbar?.({
            slashOpen,
            toggleSlash,
            pickFiles,
          })}
          {children}
          <span className={styles.spacer} />
          {waiting && !waiting.command && (
            <span className={styles.attachSize} role="status">
              Sending when ready…
            </span>
          )}
          {(draft.sendingEdit || draft.creating) && (
            <span className={styles.attachSize} role="status">
              {draft.creating ? 'Creating session…' : 'Resending…'}
            </span>
          )}
          <div className={styles.actions}>
            {onStop ? (
              <button
                key="stop"
                type="button"
                className={
                  canSend
                    ? `${styles.send} ${styles.stopSecondary}`
                    : styles.send
                }
                data-composer-stop="true"
                aria-label="Stop"
                onClick={onStop}
              >
                <Square size={11} fill="currentColor" aria-hidden="true" />
              </button>
            ) : null}
            {canSend || !onStop ? (
              <button
                key="send"
                type="submit"
                className={styles.send}
                aria-label="Send"
                disabled={
                  !canSend ||
                  draft.sendingEdit ||
                  draft.creating ||
                  !!waiting ||
                  (files.some((file) => file.error) &&
                    !text.trim().startsWith('/'))
                }
              >
                <ArrowUp size={16} strokeWidth={2.5} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>
      </form>
      {hint ? <p className={styles.hint}>{hint}</p> : null}
    </div>
  )
}
