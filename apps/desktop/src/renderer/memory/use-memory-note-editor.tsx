import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import type { MemoryNote, MemoryNoteType } from '../../shared/bridge.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { showUndo } from '../ui/undo-bar.tsx'
import { memoryNoteKey, shouldSyncMemoryDraft } from './memory-model.ts'
import {
  type MemoryPageBackend,
  projectsV2MemoryBackend,
} from './projects-v2-memory-backend.ts'

export type MemoryDraftNote = Pick<
  MemoryNote,
  'projectId' | 'name' | 'description' | 'type' | 'content'
> & {
  targetFilename?: string
}

function draftFromNote(note: MemoryNote): MemoryDraftNote {
  const { projectId, name, description, type, content, filename } = note
  return {
    projectId,
    name,
    description,
    type,
    content,
    targetFilename: filename,
  }
}

export function useMemoryNoteEditor({
  visibleNotes,
  setNotes,
  activeScope,
  refresh,
  setError,
  followScope,
  onDirtyChange,
  onRemove,
  backend = projectsV2MemoryBackend,
}: {
  visibleNotes: readonly MemoryNote[]
  setNotes: Dispatch<SetStateAction<MemoryNote[]>>
  activeScope: RefObject<string>
  refresh: (scope: string) => Promise<void>
  setError: (message: string) => void
  followScope?: (scope: string) => void
  onDirtyChange?: (dirty: boolean) => void
  onRemove?: (key: string) => void
  backend?: Pick<MemoryPageBackend, 'saveNote' | 'deleteNote'>
}) {
  const { t } = useI18n()
  const [selectedKey, setSelectedKey] = useState<string>()
  const [creatingNew, setCreatingNew] = useState(false)
  const [draft, setDraft] = useState<MemoryDraftNote>()
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState<{
    proceed: () => void
    trigger?: HTMLButtonElement | null
  }>()
  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const [dirty, setDirtyState] = useState(false)
  const dirtyRef = useRef(false)
  const draftKey = useRef<string>(undefined)
  const draftToken = useRef(0)
  const revision = useRef(0)

  useEffect(
    () => () => {
      draftToken.current++
      clearTimeout(savedTimer.current)
    },
    [],
  )

  const setDirty = useCallback(
    (value: boolean) => {
      dirtyRef.current = value
      setDirtyState(value)
      onDirtyChange?.(value)
    },
    [onDirtyChange],
  )

  const replaceDraft = useCallback(
    (next?: MemoryDraftNote) => {
      setSavedFlash(false)
      draftToken.current++
      setDirty(false)
      const key = next?.targetFilename
        ? memoryNoteKey({
            projectId: next.projectId,
            filename: next.targetFilename,
          })
        : undefined
      draftKey.current = key
      setSelectedKey(key)
      setCreatingNew(Boolean(next && !key))
      setDraft(next)
    },
    [setDirty],
  )

  const selectedNote = creatingNew
    ? undefined
    : (visibleNotes.find((note) => memoryNoteKey(note) === selectedKey) ??
      visibleNotes[0])
  useEffect(() => {
    if (
      !shouldSyncMemoryDraft(
        selectedNote,
        draftKey.current,
        creatingNew,
        dirtyRef.current,
      )
    )
      return
    const key = selectedNote && memoryNoteKey(selectedNote)
    if (key !== draftKey.current) {
      draftToken.current++
      draftKey.current = key
      setDirty(false)
      setSavedFlash(false)
    }
    setDraft(selectedNote && draftFromNote(selectedNote))
  }, [creatingNew, selectedNote, setDirty])

  const guardDiscard = useCallback(
    (proceed: () => void, trigger?: HTMLButtonElement | null) => {
      if (dirtyRef.current) setConfirmDiscard({ proceed, trigger })
      else proceed()
    },
    [],
  )

  const selectNote = (note: MemoryNote, trigger?: HTMLButtonElement | null) => {
    if (draftKey.current !== memoryNoteKey(note)) {
      guardDiscard(() => replaceDraft(draftFromNote(note)), trigger)
    }
  }
  const startNew = (
    projectId: string | null,
    type: MemoryNoteType,
    trigger?: HTMLButtonElement | null,
  ) => {
    guardDiscard(() => {
      setError('')
      replaceDraft({ projectId, type, name: '', description: '', content: '' })
    }, trigger)
  }
  const changeDraft = (patch: Partial<MemoryDraftNote>) => {
    if (patch.projectId !== undefined && patch.projectId !== draft?.projectId) {
      // A pending save belongs to the previous destination.
      draftToken.current++
    }
    revision.current++
    setSavedFlash(false)
    setDirty(true)
    setDraft((cur) => cur && { ...cur, ...patch })
  }

  const canSave = Boolean(draft?.name.trim() && draft.content.trim())

  const includesProject = (projectId: string | null) =>
    activeScope.current === 'all' ||
    activeScope.current === (projectId ?? 'global')

  const saveDraft = async () => {
    if (!draft || !canSave || saving) return
    const token = draftToken.current
    const submittedRevision = revision.current
    const submittedScope = activeScope.current
    const { projectId, targetFilename, type, content } = draft
    const entry = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      type,
      content,
    }
    setSaving(true)
    setError('')
    try {
      const filename = await backend.saveNote(entry, {
        projectId,
        targetFilename,
      })
      const nextKey = memoryNoteKey({ projectId, filename })
      const priorKey =
        targetFilename && memoryNoteKey({ projectId, filename: targetFilename })
      if (
        token === draftToken.current &&
        submittedScope === activeScope.current &&
        !includesProject(projectId)
      ) {
        followScope?.(projectId ?? 'global')
      }
      if (includesProject(projectId)) {
        setNotes((cur) => {
          const other = cur.filter((note) => {
            const key = memoryNoteKey(note)
            return key !== priorKey && key !== nextKey
          })
          const existing = cur.find(
            (note) => memoryNoteKey(note) === (priorKey ?? nextKey),
          )
          return [
            {
              ...existing,
              filePath: existing?.filePath ?? '',
              ...entry,
              projectId,
              filename,
              lastWriteAt: Date.now(),
            },
            ...other,
          ]
        })
        if (token === draftToken.current) {
          draftKey.current = nextKey
          if (revision.current === submittedRevision) setDirty(false)
          setCreatingNew(false)
          setSelectedKey(nextKey)
          setDraft((cur) =>
            cur?.projectId === projectId
              ? { ...cur, targetFilename: filename }
              : cur,
          )
        }
        await refresh(activeScope.current)
      }
      if (
        token === draftToken.current &&
        revision.current === submittedRevision
      ) {
        clearTimeout(savedTimer.current)
        setSavedFlash(true)
        savedTimer.current = setTimeout(() => setSavedFlash(false), 1800)
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  const removeNote = async (note: MemoryNote) => {
    const key = memoryNoteKey(note)
    setError('')
    setNotes((cur) => cur.filter((item) => memoryNoteKey(item) !== key))
    onRemove?.(key)
    if (draftKey.current === key) replaceDraft()
    try {
      await backend.deleteNote(note.filename, note.projectId)
      showUndo({
        message: t('projects.memory.editor.deletedUndo', { name: note.name }),
        onUndo: async () => {
          const { projectId, filename, name, type, description, content } = note
          await backend.saveNote(
            { name, type, description, content },
            { projectId, targetFilename: filename },
          )
          if (includesProject(projectId)) await refresh(activeScope.current)
        },
      })
      if (includesProject(note.projectId)) await refresh(activeScope.current)
    } catch (cause) {
      if (includesProject(note.projectId)) {
        setNotes((cur) =>
          cur.some((item) => memoryNoteKey(item) === key)
            ? cur
            : [...cur, note],
        )
        await refresh(activeScope.current)
      }
      setError(errorMessage(cause))
    }
  }

  const discardDialog = confirmDiscard && (
    <ConfirmDialog
      title={t('projects.memory.editor.discardTitle')}
      description={t('projects.memory.editor.discardDesc')}
      trigger={confirmDiscard.trigger}
      onCancel={() => setConfirmDiscard(undefined)}
      onConfirm={() => {
        setConfirmDiscard(undefined)
        confirmDiscard.proceed()
      }}
    />
  )

  return {
    draft,
    selectedNote,
    selectNote,
    resetEditor: replaceDraft,
    startNew,
    changeDraft,
    canSave,
    saveDraft,
    saving,
    savedFlash,
    dirty,
    removeNote,
    guardDiscard,
    discardDialog,
  }
}
