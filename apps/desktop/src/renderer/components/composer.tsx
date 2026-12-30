import { Paperclip, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { velaMotion } from '../ui/motion.ts'
import { recordComposerTyped } from './approval-keyboard.ts'
import {
  ComposerAttachmentStrip,
  chooseDesktopFiles,
} from './composer-attachments.tsx'
import { ComposerActionButtons } from './composer-controls.tsx'
import { composerDraft } from './composer-drafts.ts'
import { ComposerReplyQuotes } from './composer-reply-quotes.tsx'
import { ComposerRestoreNotice } from './composer-restore-notice.tsx'
import { ComposerStashDrawer } from './composer-stash-drawer.tsx'
import {
  PROJECT_STOP_PATIENCE_MS,
  useComposerStopGuard,
} from './composer-stop-guard.ts'
import { styles } from './composer-styles.ts'
import { localFile } from './draft-files.ts'
import { MentionMenu } from './mention-menu.tsx'
import type { ComposerSkillItem } from './mention-trigger.ts'
import {
  filterSlashCommands,
  getActiveSlashQuery,
  type SlashCommandItem,
  type SlashExecutionResult,
} from './slash-commands.ts'
import { SlashMenu } from './slash-menu.tsx'
import { useComposerErgonomics } from './use-composer-ergonomics.ts'
import { buildClipboardPasteDraftFiles } from './use-composer-type-focus.ts'

const DISMISS_SLASH_EVENT = 'vela:dismiss-slash'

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
  ghostSuggestion,
  emptyEnterContinue,
  hint,
  draftKey,
  running = false,
  disabled = false,
  focusSignal = 0,
  allowAttachments = true,
  inputDataAttr,
  sendDataAttr,
  slashCommands,
  mentionTarget,
  mentionSkills,
  typeFocusContainerRef,
  enableTypeFocus = false,
  onSlashCommand,
  onConfirm,
  onSend,
  onSteer,
  onQueuePopLast,
  onQueueSteerFirst,
  sendLabel,
  sendTitle,
  steerLabel,
  steerTitle,
  onStop,
  stopPatienceMs = PROJECT_STOP_PATIENCE_MS,
  renderToolbar,
  toolbarEnd,
  headerSlot,
  children,
}: {
  label: string
  runningPlaceholder?: string
  /** Optional first quick-reply chip shown inline as empty-composer placeholder and accepted with bare `Tab`. */
  ghostSuggestion?: string
  /** When set, bare `Enter` on a strictly empty idle composer sends `message` to continue an errored/interrupted turn. */
  emptyEnterContinue?: {
    placeholder: string
    message: string
  }
  hint?: ReactNode
  draftKey: string
  /** Draws the composer edge that marks a live run (app.md, Running). */
  running?: boolean
  /** Disables typing, paste/drop attachments, and submission (e.g. offline remote host). */
  disabled?: boolean
  focusSignal?: number
  allowAttachments?: boolean
  /** Optional `data-project-msg-input` attribute forwarded onto the textarea. */
  inputDataAttr?: string
  /** Optional `data-project-msg-send` attribute forwarded onto the Send button. */
  sendDataAttr?: string
  slashCommands?: readonly SlashCommandItem[]
  /** Active workspace target for inline `@` file autocomplete. */
  mentionTarget?: WorkspaceInspectorTarget | null
  /** Available skills for inline `$` Codex skill autocomplete. */
  mentionSkills?: readonly ComposerSkillItem[]
  /** Stage container enabling type-to-focus redirect for stray keys and paste. */
  typeFocusContainerRef?: RefObject<HTMLElement | null>
  enableTypeFocus?: boolean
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
  /** Optional `Opt+Up` handler popping the last queued message back into Composer. */
  onQueuePopLast?: () => boolean
  /** Optional `Cmd/Ctrl+Shift+Enter` handler immediately steering the first queued message. */
  onQueueSteerFirst?: () => boolean
  sendLabel?: string
  sendTitle?: string
  steerLabel?: string
  steerTitle?: string
  /** When running, queued, or waiting, shows a Stop square (beside Send while a draft or attachment is present). */
  onStop?: () => void
  /** Patience timeout (`ms`) before `Stopping…` re-arms the Stop button (`6000` Herdr / `10000` Project). */
  stopPatienceMs?: number
  renderToolbar?: (ctx: ComposerToolbarContext) => ReactNode
  /** Optional compact status element rendered on the right of the toolbar before Send/Stop. */
  toolbarEnd?: ReactNode
  /** Optional contextual banner rendered inside the composer above the reply quote chip and textarea. */
  headerSlot?: ReactNode
  children?: ReactNode
}) {
  const { t } = useI18n()
  const draft = composerDraft(draftKey)
  useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot)
  const { text, files, waiting, replyQuotes } = draft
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
  const [composing, setComposing] = useState(false)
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
    setComposing(false)
    composingRef.current = false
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

  const ergonomics = useComposerErgonomics({
    draftKey,
    text,
    write,
    addFiles: (nextFiles) => draft.add(nextFiles),
    allowAttachments,
    slashOpen: slashOpen && filteredCommands.length > 0,
    composing,
    formRef,
    fieldRef: field,
    mentionTarget,
    mentionSkills,
    typeFocusContainerRef,
    enableTypeFocus,
    pastePendingLabel: t('chat.composer.chooseFiles'),
    onUndoAttachment: () => draft.undoRemoveAttachment(),
    onQueuePopLast,
    onQueueSteerFirst,
  })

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
    if (disabled) return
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
    if (body) ergonomics.recordSubmittedPrompt(body)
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
    if (!allowAttachments || disabled) return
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
    if (!allowAttachments || disabled) return
    const hasPlainText = Boolean(event.clipboardData?.getData('text/plain'))
    const pastedFiles = buildClipboardPasteDraftFiles(
      event.clipboardData,
      hasPlainText,
      t('chat.composer.chooseFiles'),
    )
    if (pastedFiles.length === 0) return
    event.preventDefault()
    draft.add(pastedFiles)
  }

  const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (!allowAttachments || disabled) return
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
    if (!allowAttachments || disabled) return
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
  const { stopping, sendPointerGuarded, triggerStop } = useComposerStopGuard({
    draftKey,
    running,
    patienceMs: stopPatienceMs,
    onStop,
  })
  if (exitingStripKey !== null && (exitingStripKey !== draftKey || reduced)) {
    setExitingStripKey(null)
  }
  const showAttachStrip =
    attachments.length > 0 || (!reduced && exitingStripKey === draftKey)
  const canSend = text.trim() !== '' || attachments.length > 0
  const sendDisabled =
    disabled ||
    !canSend ||
    draft.sendingEdit ||
    !!waiting ||
    (files.some((file) => file.error) && !text.trim().startsWith('/'))
  const isBareEmpty =
    !running &&
    text.trim() === '' &&
    attachments.length === 0 &&
    replyQuotes.length === 0 &&
    !waiting &&
    !draft.sendingEdit &&
    !composing &&
    !slashOpen &&
    !ergonomics.mentions.open &&
    !ergonomics.stashOpen
  const canEmptyEnterContinue = Boolean(isBareEmpty && emptyEnterContinue)
  const activeGhostSuggestion =
    !canEmptyEnterContinue && isBareEmpty && ghostSuggestion
      ? ghostSuggestion
      : undefined
  const resolvedPlaceholder = running
    ? (runningPlaceholder ?? t('chat.composer.runningPlaceholder'))
    : canEmptyEnterContinue && emptyEnterContinue
      ? emptyEnterContinue.placeholder
      : activeGhostSuggestion
        ? t('chat.composer.ghostSuggestionPlaceholder', {
            suggestion: activeGhostSuggestion,
          })
        : label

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
      <ComposerStashDrawer
        entries={ergonomics.stashEntries}
        open={ergonomics.stashOpen}
        activeIndex={ergonomics.stashIndex}
        shortcutLabel={ergonomics.shortcutLabel}
        onToggleOpen={ergonomics.toggleStashDrawer}
        onClose={() => ergonomics.setStashOpen(false)}
        onHover={ergonomics.setStashIndex}
        onRestore={ergonomics.restoreStashEntry}
        onDelete={ergonomics.deleteStashEntry}
      />
      <form
        ref={formRef}
        data-slash-open={slashDismissible ? 'true' : undefined}
        data-mention-open={ergonomics.mentions.open ? 'true' : undefined}
        data-stash-open={ergonomics.stashOpen ? 'true' : undefined}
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
          if (ergonomics.mentions.open) {
            event.preventDefault()
            event.stopPropagation()
            ergonomics.mentions.dismiss()
            return
          }
          if (!slashDismissible) return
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
          key={`slash:${draftKey}`}
          open={slashOpen && filteredCommands.length > 0}
          items={filteredCommands}
          activeIndex={Math.min(slashIndex, filteredCommands.length - 1)}
          onHover={setSlashIndex}
          onSelect={selectSlashItem}
        />
        <MentionMenu
          key={`mention:${draftKey}`}
          open={ergonomics.mentions.open}
          sigil={ergonomics.mentions.sigil}
          items={ergonomics.mentions.items}
          loading={ergonomics.mentions.loading}
          activeIndex={ergonomics.mentions.activeIndex}
          onHover={ergonomics.mentions.setActiveIndex}
          onSelect={ergonomics.selectMention}
        />
        {headerSlot}
        {draft.missingAttachments.length > 0 ? (
          <ComposerRestoreNotice
            names={draft.missingAttachments}
            onDismiss={draft.dismissMissingAttachments}
          />
        ) : null}
        <ComposerReplyQuotes
          quotes={replyQuotes}
          onRemove={(quote) => {
            draft.removeReplyQuote(quote)
            field.current?.focus()
          }}
        />
        {showAttachStrip ? (
          <ComposerAttachmentStrip
            draftKey={draftKey}
            attachments={attachments}
            reduced={reduced}
            onExitComplete={() => setExitingStripKey(null)}
            onRetry={(att) => draft.retry(att)}
            onReplace={(att, next) => {
              draft.replace(att, next)
              field.current?.focus()
            }}
            onRemove={(att) => {
              if (
                !reduced &&
                attachments.length === 1 &&
                att.read !== chooseDesktopFiles
              ) {
                setExitingStripKey(draftKey)
              }
              draft.remove(att)
              field.current?.focus()
            }}
          />
        ) : null}
        <textarea
          disabled={disabled}
          data-draft={draftKey}
          data-project-msg-input={inputDataAttr}
          data-ghost-suggestion={activeGhostSuggestion}
          data-enter-continue={canEmptyEnterContinue ? 'true' : undefined}
          ref={field}
          className={styles.text}
          aria-label={label}
          placeholder={resolvedPlaceholder}
          rows={2}
          value={text}
          onPaste={handlePaste}
          onCompositionStart={() => {
            composingRef.current = true
            setComposing(true)
            recordComposerTyped(draftKey)
          }}
          onCompositionEnd={() => {
            composingRef.current = false
            setComposing(false)
            recordComposerTyped(draftKey)
            ergonomics.syncCaretFromField()
          }}
          onChange={(event) => {
            recordComposerTyped(draftKey)
            ergonomics.setCaret(
              event.target.selectionStart ?? event.target.value.length,
            )
            write(event.target.value)
          }}
          onSelect={ergonomics.syncCaretFromField}
          onClick={ergonomics.syncCaretFromField}
          onKeyUp={ergonomics.syncCaretFromField}
          onKeyDown={(event) => {
            if (
              composingRef.current ||
              event.nativeEvent.isComposing ||
              event.key === 'Process' ||
              event.keyCode === 229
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
            if (ergonomics.handleTextareaKeyDown(event)) return
            if (
              event.key === 'Tab' &&
              !event.shiftKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey &&
              activeGhostSuggestion
            ) {
              event.preventDefault()
              ergonomics.applyTextWithCaret(
                activeGhostSuggestion,
                activeGhostSuggestion.length,
                true,
              )
              return
            }
            if (
              event.key === 'Escape' &&
              !slashDismissible &&
              !text.trim() &&
              replyQuotes.length > 0
            ) {
              event.preventDefault()
              event.stopPropagation()
              draft.removeReplyQuote(replyQuotes.length - 1)
              return
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              if (
                canEmptyEnterContinue &&
                emptyEnterContinue &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.altKey
              ) {
                runTextOrCommand(emptyEnterContinue.message, true, onSend)
                return
              }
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
          <ComposerActionButtons
            draftKey={draftKey}
            running={running}
            canSend={canSend}
            sendDisabled={sendDisabled}
            reduced={reduced}
            hasStop={Boolean(onStop)}
            stopping={stopping}
            sendPointerGuarded={sendPointerGuarded}
            sendLabel={sendLabel}
            sendTitle={sendTitle}
            sendDataAttr={sendDataAttr}
            steerLabel={steerLabel}
            steerTitle={steerTitle}
            onTriggerStop={triggerStop}
            onSteerClick={
              onSteer
                ? () => runTextOrCommand(draft.text, true, onSteer)
                : undefined
            }
          />
        </div>
      </form>
      {hint ? <p className={styles.hint}>{hint}</p> : null}
    </div>
  )
}
