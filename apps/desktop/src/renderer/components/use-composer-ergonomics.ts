/**
 * Bundles Composer ergonomics: inline `@` file / `$` Codex skill completions,
 * type-to-focus stage redirect, `ArrowUp`/`ArrowDown` prompt history, `Cmd/Ctrl+L`
 * focus, `Cmd/Ctrl+S` global persistent Prompt Stash, and `Shift+Enter` Markdown
 * list continuation — keeping `composer.tsx` concise and within line ceilings.
 */

import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import {
  FOCUS_COMPOSER_EVENT,
  STASH_PROMPT_EVENT,
} from '../frame/use-app-shortcuts.ts'
import {
  recordComposerHistory,
  resetComposerHistoryNav,
  stepComposerHistory,
} from './composer-history.ts'
import { continueMarkdownList } from './composer-mdlist.ts'
import {
  deleteStash,
  getStashEntries,
  popStash,
  pushStash,
  type StashEntry,
  subscribeStash,
} from './composer-stash.ts'
import type { DraftFile } from './draft-files.ts'
import type { ComposerSkillItem, MentionOption } from './mention-trigger.ts'
import { useComposerMentions } from './use-composer-mentions.ts'
import { useComposerTypeFocus } from './use-composer-type-focus.ts'

export function useComposerErgonomics({
  draftKey,
  text,
  write,
  addFiles,
  allowAttachments,
  slashOpen,
  composing,
  formRef,
  fieldRef,
  mentionTarget,
  mentionSkills,
  typeFocusContainerRef,
  enableTypeFocus,
  pastePendingLabel,
  onUndoAttachment,
  onQueuePopLast,
  onQueueSteerFirst,
}: {
  draftKey: string
  text: string
  write: (next: string) => void
  addFiles: (files: DraftFile[]) => void
  allowAttachments: boolean
  slashOpen: boolean
  composing: boolean
  formRef: RefObject<HTMLFormElement | null>
  fieldRef: RefObject<HTMLTextAreaElement | null>
  mentionTarget?: WorkspaceInspectorTarget | null
  mentionSkills?: readonly ComposerSkillItem[]
  typeFocusContainerRef?: RefObject<HTMLElement | null>
  enableTypeFocus?: boolean
  pastePendingLabel?: string
  onUndoAttachment?: () => boolean
  onQueuePopLast?: () => boolean
  onQueueSteerFirst?: () => boolean
}) {
  const [trackedKey, setTrackedKey] = useState(draftKey)
  const [caret, setCaret] = useState(text.length)
  const [stashOpen, setStashOpen] = useState(false)
  const [stashIndex, setStashIndex] = useState(0)
  const [stashOpenedText, setStashOpenedText] = useState('')
  const pendingCaretRef = useRef<number | null>(null)
  const textRef = useRef(text)
  textRef.current = text

  const stashEntries = useSyncExternalStore(
    subscribeStash,
    getStashEntries,
    getStashEntries,
  )

  if (trackedKey !== draftKey) {
    setTrackedKey(draftKey)
    setCaret(text.length)
    setStashOpen(false)
    setStashIndex(0)
    setStashOpenedText('')
  }

  // Typing into the composer while the stash list is open closes it automatically.
  if (stashOpen && (stashEntries.length === 0 || text !== stashOpenedText)) {
    setStashOpen(false)
  }

  useLayoutEffect(() => {
    const nextCaret = pendingCaretRef.current
    if (nextCaret === null) return
    pendingCaretRef.current = null
    const el = fieldRef.current
    if (!el?.isConnected) return
    const clamped = Math.max(0, Math.min(nextCaret, text.length))
    el.setSelectionRange(clamped, clamped)
  }, [text, fieldRef])

  const applyTextWithCaret = (
    nextText: string,
    nextCaret: number,
    focus = false,
  ) => {
    textRef.current = nextText
    pendingCaretRef.current = nextCaret
    setCaret(nextCaret)
    write(nextText)
    if (focus) {
      fieldRef.current?.focus()
    }
  }

  const syncCaretFromField = () => {
    const el = fieldRef.current
    if (!el) return
    setCaret(el.selectionStart ?? el.value.length)
  }

  const mentions = useComposerMentions({
    draftKey,
    text,
    caret,
    composing,
    slashOpen,
    mentionTarget,
    mentionSkills,
  })

  const selectMention = (option: MentionOption) => {
    const res = mentions.pickOption(option)
    if (!res) return
    applyTextWithCaret(res.text, res.caret, true)
  }

  const restoreStashEntry = (entry: StashEntry) => {
    const popped = popStash(entry.id, textRef.current)
    setStashOpen(false)
    if (!popped) return
    resetComposerHistoryNav(draftKey)
    applyTextWithCaret(popped.nextText, popped.nextText.length, true)
  }

  const deleteStashEntry = (id: string) => {
    deleteStash(id)
    setStashIndex((idx) => Math.max(0, Math.min(idx, stashEntries.length - 2)))
  }

  const toggleStashDrawer = () => {
    if (stashEntries.length === 0) return
    setStashOpen((open) => {
      if (open) return false
      setStashIndex(0)
      setStashOpenedText(textRef.current)
      return true
    })
  }

  const onFocusComposerEvent = useEffectEvent(() => {
    const el = fieldRef.current
    if (!el?.isConnected || el.disabled) return
    const alreadyFocused = document.activeElement === el
    el.focus()
    if (!alreadyFocused) {
      const end = el.value.length
      el.setSelectionRange(end, end)
      setCaret(end)
    }
  })

  const onStashPromptEvent = useEffectEvent(() => {
    const cur = textRef.current
    if (cur.trim() !== '') {
      if (pushStash(cur)) {
        resetComposerHistoryNav(draftKey)
        setStashOpen(false)
        applyTextWithCaret('', 0, true)
      }
      return
    }
    if (stashEntries.length === 1) {
      restoreStashEntry(stashEntries[0]!)
      return
    }
    if (stashEntries.length >= 2) {
      toggleStashDrawer()
      fieldRef.current?.focus()
    }
  })

  useEffect(() => {
    const form = formRef.current
    if (!form) return
    const handleFocus = () => onFocusComposerEvent()
    const handleStash = () => onStashPromptEvent()
    form.addEventListener(FOCUS_COMPOSER_EVENT, handleFocus)
    form.addEventListener(STASH_PROMPT_EVENT, handleStash)
    return () => {
      form.removeEventListener(FOCUS_COMPOSER_EVENT, handleFocus)
      form.removeEventListener(STASH_PROMPT_EVENT, handleStash)
    }
  }, [formRef])

  useComposerTypeFocus({
    enabled: Boolean(enableTypeFocus && typeFocusContainerRef),
    containerRef: typeFocusContainerRef,
    fieldRef,
    allowAttachments,
    pastePendingLabel,
    onAppendText: (chunk) => {
      const next = `${textRef.current}${chunk}`
      applyTextWithCaret(next, next.length, true)
    },
    onAttachFiles: addFiles,
  })

  const handleTextareaKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
  ): boolean => {
    if (
      event.nativeEvent.isComposing ||
      event.key === 'Process' ||
      event.keyCode === 229
    ) {
      return false
    }
    const el = event.currentTarget
    const isMac =
      typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')
    const primaryMod = isMac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey

    if (
      primaryMod &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 'z' &&
      onUndoAttachment?.()
    ) {
      event.preventDefault()
      event.stopPropagation()
      return true
    }

    if (
      !slashOpen &&
      !mentions.interactive &&
      !stashOpen &&
      event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      event.key === 'ArrowUp' &&
      onQueuePopLast?.()
    ) {
      event.preventDefault()
      return true
    }

    if (
      !slashOpen &&
      !mentions.interactive &&
      !stashOpen &&
      primaryMod &&
      event.shiftKey &&
      !event.altKey &&
      event.key === 'Enter' &&
      onQueueSteerFirst?.()
    ) {
      event.preventDefault()
      return true
    }

    if (mentions.interactive) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        mentions.move(1)
        return true
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        mentions.move(-1)
        return true
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault()
        const res = mentions.pickActive()
        if (res) applyTextWithCaret(res.text, res.caret, true)
        return true
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        mentions.dismiss()
        return true
      }
    } else if (mentions.open && event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      mentions.dismiss()
      return true
    }

    if (stashOpen && stashEntries.length > 0) {
      const safeIdx = Math.min(stashIndex, stashEntries.length - 1)
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setStashIndex((safeIdx + 1) % stashEntries.length)
        return true
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setStashIndex((safeIdx - 1 + stashEntries.length) % stashEntries.length)
        return true
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        const picked = stashEntries[safeIdx]
        if (picked) restoreStashEntry(picked)
        return true
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && !el.value) {
        event.preventDefault()
        const picked = stashEntries[safeIdx]
        if (picked) deleteStashEntry(picked.id)
        return true
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setStashOpen(false)
        return true
      }
    }

    if (
      event.key === 'Enter' &&
      event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      const next = continueMarkdownList(
        el.value,
        el.selectionStart ?? el.value.length,
        el.selectionEnd ?? el.value.length,
      )
      if (next) {
        event.preventDefault()
        applyTextWithCaret(next.text, next.caret)
        return true
      }
    }

    if (
      !slashOpen &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      (event.key === 'ArrowUp' || event.key === 'ArrowDown')
    ) {
      const step = stepComposerHistory(
        draftKey,
        event.key === 'ArrowUp' ? 'up' : 'down',
        el.value,
        el.selectionStart ?? el.value.length,
        el.selectionEnd ?? el.value.length,
      )
      if (step) {
        event.preventDefault()
        applyTextWithCaret(step.text, step.caret)
        return true
      }
    }

    return false
  }

  const recordSubmittedPrompt = (body: string) => {
    recordComposerHistory(draftKey, body)
  }

  const shortcutLabel =
    typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')
      ? '⌘S'
      : 'Ctrl+S'

  return {
    mentions,
    selectMention,
    applyTextWithCaret,
    syncCaretFromField,
    setCaret,
    stashEntries,
    stashOpen,
    stashIndex:
      stashEntries.length > 0
        ? Math.min(stashIndex, stashEntries.length - 1)
        : 0,
    setStashIndex,
    setStashOpen,
    toggleStashDrawer,
    restoreStashEntry,
    deleteStashEntry,
    shortcutLabel,
    handleTextareaKeyDown,
    recordSubmittedPrompt,
  }
}
