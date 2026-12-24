import {
  ArrowUp,
  CornerDownLeft,
  FileText,
  Image,
  Paperclip,
  RotateCw,
  Square,
  X,
} from 'lucide-react'
import {
  AnimatePresence,
  LayoutGroup,
  motion,
  useReducedMotion,
} from 'motion/react'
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
import { useI18n } from '../i18n.tsx'
import { chooseDesktopFiles } from '../owner-api.ts'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { velaMotion } from '../ui/motion.ts'
import { composerDraft } from './composer-drafts.ts'
import { ComposerRestoreNotice } from './composer-restore-notice.tsx'
import { styles } from './composer-styles.ts'
import { localFile } from './draft-files.ts'
import { ImageViewer } from './image-preview.tsx'
import { replyQuotePreview } from './markdown-plain.ts'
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
  runningPlaceholder,
  hint,
  draftKey,
  running = false,
  focusSignal = 0,
  allowAttachments = true,
  slashCommands,
  onSlashCommand,
  onConfirm,
  onSend,
  onSteer,
  sendLabel,
  sendTitle,
  steerLabel,
  steerTitle,
  onStop,
  renderToolbar,
  toolbarEnd,
  headerSlot,
  children,
}: {
  label: string
  runningPlaceholder?: string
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
  /** Optional immediate mid-turn steer handler used while `running` (⌘↩ / ⌥↩ / Ctrl+Enter / Alt+Enter or Steer button). */
  onSteer?: (
    text: string,
    attachments: ComposerAttachment[] | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  sendLabel?: string
  sendTitle?: string
  steerLabel?: string
  steerTitle?: string
  /** When running, queued, or waiting, shows a Stop square (beside Send while a draft or attachment is present). */
  onStop?: () => void
  renderToolbar?: (ctx: ComposerToolbarContext) => ReactNode
  /** Optional compact status element rendered on the right of the toolbar before Send/Stop. */
  toolbarEnd?: ReactNode
  /** Optional contextual banner rendered inside the composer above the reply quote chip and textarea. */
  headerSlot?: ReactNode
  children?: ReactNode
}) {
  const { t } = useI18n()
  const draft = composerDraft(draftKey)
  useSyncExternalStore(draft.subscribe, draft.snapshot)
  const { text, files, waiting, replyQuote } = draft
  const attachments = waiting ? [...waiting.files, ...files] : files
  const [dragOver, setDragOver] = useState(false)
  const [exitingStripKey, setExitingStripKey] = useState<string | null>(null)
  const [slashForcedOpen, setSlashForcedOpen] = useState(false)
  const [dismissedSlashText, setDismissedSlashText] = useState<string | null>(
    null,
  )
  const [slashIndex, setSlashIndex] = useState(0)
  const [commandBanner, setCommandBanner] = useState<{
    text: string
    isError?: boolean
  } | null>(null)
  const [trackedDraftKey, setTrackedDraftKey] = useState(draftKey)
  const formRef = useRef<HTMLFormElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)

  // Reset per-chat ephemeral composer state synchronously so staying mounted across
  // Herdr/session switches never bleeds slash menus, drop state, or command banners.
  if (trackedDraftKey !== draftKey) {
    setTrackedDraftKey(draftKey)
    setDragOver(false)
    setExitingStripKey(null)
    setSlashForcedOpen(false)
    setDismissedSlashText(null)
    setSlashIndex(0)
    setCommandBanner(null)
  }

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

  const runTextOrCommand = (
    rawBody = draft.text,
    clear = true,
    submitFn: typeof onSend = onSend,
  ) => {
    const body = rawBody.trim()
    const skipSlash = slashDismissed && rawBody === text
    setSlashForcedOpen(false)
    setDismissedSlashText(null)
    if (exitingStripKey !== null) setExitingStripKey(null)
    const command =
      body.startsWith('/') && onSlashCommand && !skipSlash
        ? async () => {
            try {
              const res = await onSlashCommand(body)
              if (res.error)
                setCommandBanner({ text: res.error, isError: true })
              else if (res.notice) setCommandBanner({ text: res.notice })
              return res.rewrittenText !== undefined
                ? { handled: res.handled, rewrittenBody: res.rewrittenText }
                : res.handled
            } catch (cause) {
              setCommandBanner({ text: errorMessage(cause), isError: true })
              throw cause
            }
          }
        : undefined
    const source = field.current
    const isCurrent = () =>
      !!source?.isConnected && source.dataset.draft === draftKey
    draft.submit(body, submitFn, isCurrent, command, clear, onConfirm)
  }

  const selectSlashItem = (item: SlashCommandItem) => {
    setSlashForcedOpen(false)
    setDismissedSlashText(null)
    if (item.submitAsPrompt || item.takesArgs) {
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
        name: t('chat.composer.chooseFiles'),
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

  const reduced = useReducedMotion() ?? false
  if (exitingStripKey !== null && (exitingStripKey !== draftKey || reduced)) {
    setExitingStripKey(null)
  }
  const showAttachStrip =
    attachments.length > 0 || (!reduced && exitingStripKey === draftKey)
  const canSend = text.trim() !== '' || attachments.length > 0
  const sendDisabled =
    !canSend ||
    draft.sendingEdit ||
    !!waiting ||
    (files.some((file) => file.error) && !text.trim().startsWith('/'))
  const actionBtnMotion = {
    layout: reduced ? (false as const) : ('position' as const),
    initial: reduced ? false : { opacity: 0, scale: 0.78 },
    animate: { opacity: 1, scale: 1, pointerEvents: 'unset' as const },
    exit: reduced
      ? { opacity: 0, transition: velaMotion.instant }
      : {
          opacity: 0,
          scale: 0.78,
          pointerEvents: 'none' as const,
          transition: { duration: velaMotion.duration.micro },
        },
    transition: reduced ? velaMotion.instant : velaMotion.spring.snappy,
  }

  return (
    <div className={styles.wrap}>
      <Collapsible open={Boolean(draft.rejected && canSend)} animateOnMount>
        <span role="alert" className={styles.hint}>
          {t('chat.composer.notSent')}
        </span>
      </Collapsible>
      <Collapsible open={Boolean(commandBanner)} animateOnMount>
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
              aria-label={t('chat.composer.dismissCommandOutput')}
              onClick={() => setCommandBanner(null)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </Collapsible>
      <form
        ref={formRef}
        data-slash-open={slashDismissible ? 'true' : undefined}
        className={cn(
          styles.composer,
          running && styles.running,
          dragOver && styles.dragOver,
        )}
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
        <AnimatePresence>
          {dragOver ? (
            <motion.div
              key="drop-overlay"
              aria-hidden="true"
              className={styles.dropOverlay}
              initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.985 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={
                reduced
                  ? { opacity: 0, transition: velaMotion.instant }
                  : {
                      opacity: 0,
                      scale: 0.985,
                      transition: { duration: velaMotion.duration.micro },
                    }
              }
              transition={
                reduced ? velaMotion.instant : velaMotion.spring.snappy
              }
            >
              <Paperclip size={14} aria-hidden="true" />
              <span>{t('chat.composer.dropOverlay')}</span>
            </motion.div>
          ) : null}
        </AnimatePresence>
        <SlashMenu
          key={draftKey}
          open={slashOpen && filteredCommands.length > 0}
          items={filteredCommands}
          activeIndex={Math.min(slashIndex, filteredCommands.length - 1)}
          onHover={setSlashIndex}
          onSelect={selectSlashItem}
        />
        {headerSlot}
        {draft.missingAttachments.length > 0 ? (
          <ComposerRestoreNotice
            names={draft.missingAttachments}
            onDismiss={draft.dismissMissingAttachments}
          />
        ) : null}
        {replyQuote ? (
          <section
            className={styles.replyChip}
            data-reply-quote="true"
            aria-label={t('chat.composer.replyingTo', {
              author: replyQuote.authorLabel,
            })}
          >
            <div className={styles.replyChipBody}>
              <span className={styles.replyChipWho}>
                {replyQuote.timestamp
                  ? t('chat.composer.replyingToWithTime', {
                      author: replyQuote.authorLabel,
                      time: replyQuote.timestamp,
                    })
                  : t('chat.composer.replyingTo', {
                      author: replyQuote.authorLabel,
                    })}
              </span>
              <span className={styles.replyChipText}>
                {replyQuotePreview(replyQuote.text) || replyQuote.text.trim()}
              </span>
            </div>
            <button
              type="button"
              className={styles.replyChipClose}
              aria-label={t('chat.composer.cancelReply')}
              title={t('chat.composer.cancelReply')}
              onClick={() => {
                draft.setReplyQuote(null)
                field.current?.focus()
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </section>
        ) : null}
        {showAttachStrip ? (
          <motion.div
            className="overflow-hidden"
            initial={reduced ? false : { height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            transition={
              reduced
                ? velaMotion.instant
                : { duration: 0.2, ease: [...velaMotion.ease.out] }
            }
          >
            <ul
              className={styles.attachStrip}
              aria-label={t('chat.composer.attachmentsAria')}
            >
              <AnimatePresence
                initial={false}
                onExitComplete={() => setExitingStripKey(null)}
              >
                {attachments.map((att) => (
                  <motion.li
                    key={att.id}
                    layout={reduced ? false : 'position'}
                    className={styles.attachChip}
                    data-image={att.image || undefined}
                    title={att.error || att.name}
                    initial={
                      reduced ? false : { opacity: 0, scale: 0.92, y: 4 }
                    }
                    animate={{
                      opacity: 1,
                      scale: 1,
                      y: 0,
                      pointerEvents: 'unset',
                    }}
                    exit={
                      reduced || att.read === chooseDesktopFiles
                        ? undefined
                        : {
                            opacity: 0,
                            scale: 0.9,
                            pointerEvents: 'none',
                            transition: { duration: 0.11 },
                          }
                    }
                    transition={
                      reduced ? velaMotion.instant : velaMotion.spring.snappy
                    }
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
                          ? t('chat.composer.readFailed')
                          : att.error
                        : att.ready
                          ? formatAttachmentSize(att.ready.size)
                          : t('chat.composer.reading')}
                    </span>
                    {att.error && att.read && (
                      <button
                        type="button"
                        className={styles.attachRemove}
                        aria-label={t('chat.composer.retryAttachment', {
                          name: att.name,
                        })}
                        onClick={() => draft.retry(att)}
                      >
                        <RotateCw size={13} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.attachRemove}
                      aria-label={t('chat.composer.removeAttachment', {
                        name: att.name,
                      })}
                      onClick={() => {
                        if (
                          !reduced &&
                          attachments.length === 1 &&
                          att.read !== chooseDesktopFiles
                        ) {
                          setExitingStripKey(draftKey)
                        }
                        draft.remove(att)
                      }}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </motion.li>
                ))}
              </AnimatePresence>
            </ul>
          </motion.div>
        ) : null}
        <textarea
          data-draft={draftKey}
          ref={field}
          className={styles.text}
          aria-label={label}
          placeholder={
            running
              ? (runningPlaceholder ?? t('chat.composer.runningPlaceholder'))
              : label
          }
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
            if (
              event.key === 'Escape' &&
              !slashDismissible &&
              !text.trim() &&
              replyQuote
            ) {
              event.preventDefault()
              event.stopPropagation()
              draft.setReplyQuote(null)
              return
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              const steerShortcut = Boolean(
                running &&
                  onSteer &&
                  (event.metaKey || event.ctrlKey || event.altKey),
              )
              runTextOrCommand(
                draft.text,
                true,
                steerShortcut ? onSteer : onSend,
              )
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
          {toolbarEnd}
          {waiting && !waiting.command && (
            <span className={styles.attachSize} role="status">
              {t('chat.composer.sendingWhenReady')}
            </span>
          )}
          {draft.sendingEdit && (
            <span className={styles.attachSize} role="status">
              {t('chat.composer.resending')}
            </span>
          )}
          <LayoutGroup id={`${draftKey}-actions`}>
            <div className={styles.actions}>
              <AnimatePresence mode="popLayout" initial={false}>
                {onStop ? (
                  <motion.button
                    key="stop"
                    type="button"
                    {...actionBtnMotion}
                    className={cn(styles.send, canSend && styles.stopSecondary)}
                    data-composer-stop="true"
                    aria-label={t('common.action.stop')}
                    whileTap={reduced ? undefined : { scale: 0.96 }}
                    onClick={onStop}
                  >
                    <Square size={11} fill="currentColor" aria-hidden="true" />
                  </motion.button>
                ) : null}
                {running && onSteer && canSend ? (
                  <motion.button
                    key="steer"
                    type="button"
                    {...actionBtnMotion}
                    className={styles.steer}
                    data-composer-steer="true"
                    aria-label={steerLabel ?? t('chat.composer.steerAria')}
                    title={steerTitle}
                    disabled={sendDisabled}
                    whileTap={
                      reduced || sendDisabled ? undefined : { scale: 0.96 }
                    }
                    onClick={() => runTextOrCommand(draft.text, true, onSteer)}
                  >
                    <CornerDownLeft size={12} aria-hidden="true" />
                    <span>{t('chat.composer.steer')}</span>
                  </motion.button>
                ) : null}
                {canSend || !onStop ? (
                  <motion.button
                    key="send"
                    type="submit"
                    {...actionBtnMotion}
                    className={styles.send}
                    data-composer-submit-mode={
                      running && onSteer ? 'queue' : 'send'
                    }
                    aria-label={sendLabel ?? t('common.action.send')}
                    title={sendTitle}
                    disabled={sendDisabled}
                    whileTap={
                      reduced || sendDisabled ? undefined : { scale: 0.96 }
                    }
                  >
                    <ArrowUp
                      size={16}
                      strokeWidth={2.5}
                      aria-hidden="true"
                      className="transition-transform duration-[160ms] ease-vela-spring [button:not(:disabled):hover>&]:-translate-y-px"
                    />
                  </motion.button>
                ) : null}
              </AnimatePresence>
            </div>
          </LayoutGroup>
        </div>
      </form>
      {hint ? <p className={styles.hint}>{hint}</p> : null}
    </div>
  )
}
