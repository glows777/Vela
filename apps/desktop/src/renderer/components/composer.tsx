import { ArrowUp, FileText, Image, Square, X } from 'lucide-react'
import {
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import { restoreDraft } from '../../shared/draft.ts'
import { chooseDesktopFiles } from '../owner-api.ts'
import { errorMessage } from '../store.ts'
import { vela } from '../vela.ts'
import styles from './composer.module.css'
import {
  filterSlashCommands,
  getActiveSlashQuery,
  type SlashCommandItem,
} from './slash-commands.ts'
import { SlashMenu } from './slash-menu.tsx'
import type { SlashExecutionResult } from './use-slash-executor.ts'

const MAX_CLIENT_ATTACHMENT_BYTES = 20 * 1024 * 1024

/** Unsent text and attachments per conversation, so switching away and back keeps drafts. */
const drafts = new Map<string, string>()
const attachmentDrafts = new Map<string, ComposerAttachment[]>()

export function seedComposerDraft(key: string, text: string) {
  drafts.set(key, text)
}
export function discardComposerDraft(key: string) {
  drafts.delete(key)
  attachmentDrafts.delete(key)
}

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () =>
      reject(reader.error ?? new Error(`Failed to read ${file.name}`))
    reader.readAsDataURL(file)
  })
}

async function fileToComposerAttachment(
  file: File,
): Promise<ComposerAttachment> {
  if (file.size > MAX_CLIENT_ATTACHMENT_BYTES) {
    throw new Error(`"${file.name}" exceeds the 20 MiB attachment limit`)
  }
  const droppedPath = vela?.getDroppedFilePath?.(file)
  const mimeType = file.type || undefined
  const isImage = Boolean(mimeType?.startsWith('image/'))
  if (droppedPath) {
    return {
      id: crypto.randomUUID(),
      name: file.name || 'attachment',
      ...(mimeType ? { mimeType } : {}),
      size: file.size,
      isImage,
      path: droppedPath,
    }
  }
  const dataBase64 = await readFileAsBase64(file)
  return {
    id: crypto.randomUUID(),
    name: file.name || (isImage ? 'pasted-image.png' : 'attachment'),
    ...(mimeType ? { mimeType } : {}),
    size: file.size,
    isImage,
    dataBase64,
  }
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
  onSend: (text: string, attachments?: ComposerAttachment[]) => Promise<boolean>
  /** When running or waiting and empty, turns the 44px primary action into a filled Stop square. */
  onStop?: () => void
  renderToolbar?: (ctx: ComposerToolbarContext) => ReactNode
  children?: ReactNode
}) {
  const [text, setText] = useState(() => drafts.get(draftKey) ?? '')
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(
    () => attachmentDrafts.get(draftKey) ?? [],
  )
  const [dragOver, setDragOver] = useState(false)
  const [slashForcedOpen, setSlashForcedOpen] = useState(false)
  const [slashIndex, setSlashIndex] = useState(0)
  const [commandBanner, setCommandBanner] = useState<{
    text: string
    isError?: boolean
  } | null>(null)
  const field = useRef<HTMLTextAreaElement>(null)

  const write = (next: string) => {
    setText(next)
    drafts.set(draftKey, next)
    if (!next.startsWith('/')) {
      setSlashForcedOpen(false)
    }
  }

  const writeAttachments = (
    updater: (prev: ComposerAttachment[]) => ComposerAttachment[],
  ) => {
    setAttachments((prev) => {
      const next = updater(prev)
      if (next.length === 0) attachmentDrafts.delete(draftKey)
      else attachmentDrafts.set(draftKey, next)
      return next
    })
  }

  useEffect(() => {
    if (focusSignal > 0) field.current?.focus()
  }, [focusSignal])

  useEffect(() => {
    setText(drafts.get(draftKey) ?? '')
    setAttachments(attachmentDrafts.get(draftKey) ?? [])
    setSlashForcedOpen(false)
    setCommandBanner(null)
  }, [draftKey])

  const activeQuery = getActiveSlashQuery(text)
  const slashOpen = Boolean(
    slashCommands?.length && (slashForcedOpen || activeQuery !== null),
  )
  const filteredCommands = useMemo(() => {
    if (!slashOpen || !slashCommands?.length) return []
    const q = activeQuery ?? ''
    return filterSlashCommands(slashCommands, q)
  }, [slashOpen, slashCommands, activeQuery])

  useEffect(() => {
    if (activeQuery !== null || filteredCommands.length >= 0) {
      setSlashIndex(0)
    }
  }, [activeQuery, filteredCommands.length])

  const sendPayload = (
    body: string,
    pendingFiles: ComposerAttachment[],
    options?: { clearDraft?: boolean },
  ) => {
    if (!body && pendingFiles.length === 0) return
    if (options?.clearDraft !== false) {
      write('')
      setSlashForcedOpen(false)
    }
    if (pendingFiles.length > 0) {
      const submittedIds = new Set(pendingFiles.map((item) => item.id))
      writeAttachments((cur) =>
        cur.filter((item) => !submittedIds.has(item.id)),
      )
    }
    const restore = () => {
      if (body) write(restoreDraft(body, drafts.get(draftKey) ?? ''))
      if (pendingFiles.length > 0) {
        writeAttachments((cur) => [...pendingFiles, ...cur])
      }
    }
    void Promise.resolve(
      onSend(body, pendingFiles.length > 0 ? pendingFiles : undefined),
    ).then(
      (accepted) => {
        if (!accepted) restore()
      },
      () => restore(),
    )
  }

  const runTextOrCommand = async (
    rawBody: string,
    options?: { clearInput?: boolean },
  ) => {
    const body = rawBody.trim()
    const pendingFiles = attachments
    if (!body && pendingFiles.length === 0) return
    if (body.startsWith('/') && onSlashCommand) {
      if (options?.clearInput !== false) {
        write('')
      }
      setSlashForcedOpen(false)
      const res = await onSlashCommand(body)
      if (res.handled) {
        if (res.error) setCommandBanner({ text: res.error, isError: true })
        else if (res.notice) setCommandBanner({ text: res.notice })
        return
      }
      sendPayload(body, pendingFiles, { clearDraft: false })
      return
    }
    sendPayload(body, pendingFiles)
  }

  const selectSlashItem = (item: SlashCommandItem) => {
    setSlashForcedOpen(false)
    if (item.submitAsPrompt || item.takesArgs || !onSlashCommand) {
      write(`/${item.name} `)
      requestAnimationFrame(() => field.current?.focus())
      return
    }
    void runTextOrCommand(`/${item.name}`, {
      clearInput: text.trim().startsWith('/'),
    })
  }

  const pickFiles = () => {
    if (!allowAttachments) return
    void chooseDesktopFiles()
      .then((picked) => {
        if (picked.length === 0) return
        writeAttachments((prev) => {
          const existingPaths = new Set(prev.map((p) => p.path).filter(Boolean))
          const fresh = picked.filter(
            (p) => !p.path || !existingPaths.has(p.path),
          )
          return [...prev, ...fresh]
        })
        field.current?.focus()
      })
      .catch((cause) => {
        setCommandBanner({ text: errorMessage(cause), isError: true })
      })
  }

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!allowAttachments) return
    const items = [...(event.clipboardData?.items ?? [])]
    const imageFiles = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null)
    if (imageFiles.length === 0) return
    event.preventDefault()
    void Promise.all(imageFiles.map(fileToComposerAttachment))
      .then((converted) => {
        writeAttachments((prev) => [...prev, ...converted])
      })
      .catch((cause) => {
        setCommandBanner({ text: errorMessage(cause), isError: true })
      })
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
    void Promise.all(files.map(fileToComposerAttachment))
      .then((converted) => {
        writeAttachments((prev) => [...prev, ...converted])
        field.current?.focus()
      })
      .catch((cause) => {
        setCommandBanner({ text: errorMessage(cause), isError: true })
      })
  }

  const toggleSlash = () => {
    if (!slashCommands?.length) return
    setSlashForcedOpen((open) => {
      const next = !open
      requestAnimationFrame(() => field.current?.focus())
      return next
    })
  }

  const canSend = text.trim() !== '' || attachments.length > 0

  return (
    <div className={styles.wrap}>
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
        onSubmit={(event) => {
          event.preventDefault()
          void runTextOrCommand(text)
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
              <li key={att.id} className={styles.attachChip} title={att.name}>
                {att.isImage ? (
                  <Image size={12} aria-hidden="true" />
                ) : (
                  <FileText size={12} aria-hidden="true" />
                )}
                <span className={styles.attachName}>{att.name}</span>
                <span className={styles.attachSize}>
                  {formatAttachmentSize(att.size)}
                </span>
                <button
                  type="button"
                  className={styles.attachRemove}
                  aria-label={`Remove ${att.name}`}
                  onClick={() =>
                    writeAttachments((prev) =>
                      prev.filter((item) => item.id !== att.id),
                    )
                  }
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <textarea
          ref={field}
          className={styles.text}
          aria-label={label}
          placeholder={running ? 'Steer the running task.' : label}
          rows={2}
          value={text}
          onPaste={handlePaste}
          onChange={(event) => write(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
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
              if (event.key === 'Escape') {
                event.preventDefault()
                setSlashForcedOpen(false)
                if (text === '/') write('')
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
            } else if (slashForcedOpen && event.key === 'Escape') {
              event.preventDefault()
              setSlashForcedOpen(false)
              return
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void runTextOrCommand(text)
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
          {hint ? <p className={styles.hint}>{hint}</p> : null}
          <span className={styles.spacer} />
          {!canSend && onStop ? (
            <button
              type="button"
              className={styles.send}
              data-composer-stop="true"
              aria-label="Stop"
              onClick={onStop}
            >
              <Square size={11} fill="currentColor" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="submit"
              className={styles.send}
              aria-label="Send"
              disabled={!canSend}
            >
              <ArrowUp size={16} strokeWidth={2.5} aria-hidden="true" />
            </button>
          )}
        </div>
      </form>
    </div>
  )
}
