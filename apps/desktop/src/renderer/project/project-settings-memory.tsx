import { Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MemoryNote, MemoryNoteType } from '../../shared/bridge.ts'
import { memoryNoteKey, shouldSyncMemoryDraft } from '../memory/memory-model.ts'
import {
  deleteMemoryNote,
  listMemoryNotes,
  saveMemoryNote,
} from '../owner-api.ts'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Select } from '../ui/select.tsx'
import { showUndo } from '../ui/undo-bar.tsx'
import styles from './project-settings.module.css'

const NOTE_TYPE_OPTIONS: ReadonlyArray<{
  value: MemoryNoteType
  label: string
}> = [
  { value: 'project', label: 'Project · conventions & architecture' },
  { value: 'feedback', label: 'Feedback · corrections & preferences' },
  { value: 'user', label: 'User · role & working style' },
  { value: 'reference', label: 'Reference · external docs & links' },
]

type ModalDraft = {
  targetFilename?: string
  name: string
  type: MemoryNoteType
  description: string
  content: string
}

export function ProjectSettingsMemory({
  projectId,
  onDirtyChange,
}: {
  projectId: string
  onDirtyChange?: (dirty: boolean) => void
}) {
  const [notes, setNotes] = useState<MemoryNote[]>([])
  const [selectedKey, setSelectedKey] = useState<string | undefined>()
  const [creatingNew, setCreatingNew] = useState(false)
  const [draft, setDraft] = useState<ModalDraft | undefined>()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  const [error, setError] = useState('')

  const loadReqRef = useRef(0)
  const activeProjectRef = useRef(projectId)
  const draftKeyRef = useRef<string | undefined>(undefined)
  const draftTokenRef = useRef(0)
  const editRevisionRef = useRef(0)
  const dirtyRef = useRef(false)
  activeProjectRef.current = projectId

  const markDirty = () => {
    setSavedFlash(false)
    dirtyRef.current = true
    onDirtyChange?.(true)
    editRevisionRef.current += 1
  }

  const refreshNotes = useCallback(async (targetProjectId: string) => {
    const reqId = ++loadReqRef.current
    setLoading(true)
    setError('')
    try {
      const list = await listMemoryNotes(targetProjectId)
      if (
        loadReqRef.current !== reqId ||
        activeProjectRef.current !== targetProjectId
      ) {
        return
      }
      setNotes(list)
    } catch (cause) {
      if (
        loadReqRef.current !== reqId ||
        activeProjectRef.current !== targetProjectId
      ) {
        return
      }
      setError(errorMessage(cause))
    } finally {
      if (
        loadReqRef.current === reqId &&
        activeProjectRef.current === targetProjectId
      ) {
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    draftKeyRef.current = undefined
    draftTokenRef.current += 1
    editRevisionRef.current += 1
    dirtyRef.current = false
    setCreatingNew(false)
    setSelectedKey(undefined)
    setDraft(undefined)
    void refreshNotes(projectId)
  }, [projectId, refreshNotes])

  const selectedNote = creatingNew
    ? undefined
    : ((selectedKey
        ? notes.find((n) => memoryNoteKey(n) === selectedKey)
        : undefined) ?? notes[0])

  useEffect(() => {
    if (
      !shouldSyncMemoryDraft(
        selectedNote,
        draftKeyRef.current,
        creatingNew,
        dirtyRef.current,
      )
    ) {
      return
    }
    if (!selectedNote) {
      if (draftKeyRef.current !== undefined) {
        draftTokenRef.current += 1
        editRevisionRef.current += 1
      }
      draftKeyRef.current = undefined
      dirtyRef.current = false
      setDraft(undefined)
      return
    }
    const nextKey = memoryNoteKey(selectedNote)
    if (draftKeyRef.current !== nextKey) {
      draftTokenRef.current += 1
      editRevisionRef.current += 1
    }
    draftKeyRef.current = nextKey
    dirtyRef.current = false
    setDraft({
      targetFilename: selectedNote.filename,
      name: selectedNote.name,
      type: selectedNote.type,
      description: selectedNote.description,
      content: selectedNote.content,
    })
  }, [creatingNew, selectedNote])

  const startNew = () => {
    setSavedFlash(false)
    setError('')
    draftKeyRef.current = undefined
    draftTokenRef.current += 1
    editRevisionRef.current += 1
    dirtyRef.current = false
    setCreatingNew(true)
    setSelectedKey(undefined)
    setDraft({
      name: '',
      type: 'project',
      description: '',
      content: '',
    })
  }

  const saveDraft = useCallback(async () => {
    if (!draft || saving || !draft.name.trim() || !draft.content.trim()) {
      return
    }
    const submittedToken = draftTokenRef.current
    const submittedRevision = editRevisionRef.current
    const submittedProject = activeProjectRef.current
    const submittedTarget = draft.targetFilename
    const submittedName = draft.name.trim()
    const submittedType = draft.type
    const submittedDescription = draft.description.trim()
    const submittedContent = draft.content

    setSaving(true)
    setError('')
    try {
      const savedFilename = await saveMemoryNote(
        {
          name: submittedName,
          type: submittedType,
          description: submittedDescription,
          content: submittedContent,
        },
        {
          projectId: submittedProject,
          ...(submittedTarget ? { targetFilename: submittedTarget } : {}),
        },
      )
      const priorKey = submittedTarget
        ? memoryNoteKey({
            projectId: submittedProject,
            filename: submittedTarget,
          })
        : undefined
      const nextKey = memoryNoteKey({
        projectId: submittedProject,
        filename: savedFilename,
      })
      if (activeProjectRef.current === submittedProject) {
        setNotes((cur) => {
          const existing = cur.find((n) => {
            const k = memoryNoteKey(n)
            return k === nextKey || (priorKey !== undefined && k === priorKey)
          })
          const optimistic: MemoryNote = {
            ...(existing ?? { filePath: '' }),
            filename: savedFilename,
            projectId: submittedProject,
            name: submittedName,
            type: submittedType,
            description: submittedDescription,
            content: submittedContent,
            lastWriteAt: Date.now(),
          }
          return [
            optimistic,
            ...cur.filter((n) => {
              const k = memoryNoteKey(n)
              return k !== nextKey && k !== priorKey
            }),
          ]
        })
      }
      const stillSameBefore = draftTokenRef.current === submittedToken
      const noNewerBefore =
        stillSameBefore && editRevisionRef.current === submittedRevision
      if (stillSameBefore) {
        draftKeyRef.current = nextKey
        if (noNewerBefore) {
          dirtyRef.current = false
          onDirtyChange?.(false)
        }
        setCreatingNew(false)
        setSelectedKey(nextKey)
        setDraft((cur) =>
          cur ? { ...cur, targetFilename: savedFilename } : cur,
        )
      }
      if (activeProjectRef.current === submittedProject) {
        await refreshNotes(submittedProject)
      }
      const stillSameAfter = draftTokenRef.current === submittedToken
      const noNewerAfter =
        stillSameAfter && editRevisionRef.current === submittedRevision
      if (stillSameAfter) {
        draftKeyRef.current = nextKey
        if (noNewerAfter) {
          dirtyRef.current = false
          onDirtyChange?.(false)
        }
        setCreatingNew(false)
        setSelectedKey(nextKey)
        setDraft((cur) =>
          cur ? { ...cur, targetFilename: savedFilename } : cur,
        )
      }
      if (noNewerAfter) setSavedFlash(true)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSaving(false)
    }
  }, [draft, onDirtyChange, refreshNotes, saving])

  const removeNote = async (note: MemoryNote) => {
    const submittedToken = draftTokenRef.current
    const deletingKey = memoryNoteKey(note)
    const targetProject = activeProjectRef.current
    setError('')
    const prevNotes = notes
    setNotes((cur) => cur.filter((n) => memoryNoteKey(n) !== deletingKey))
    if (
      draftTokenRef.current === submittedToken &&
      draftKeyRef.current === deletingKey
    ) {
      draftKeyRef.current = undefined
      draftTokenRef.current += 1
      editRevisionRef.current += 1
      dirtyRef.current = false
      onDirtyChange?.(false)
      setSelectedKey(undefined)
      setDraft(undefined)
    }
    try {
      await deleteMemoryNote(note.filename, note.projectId)
      showUndo({
        message: `Deleted note “${note.name}”.`,
        onUndo: async () => {
          await saveMemoryNote(
            {
              name: note.name,
              type: note.type,
              description: note.description,
              content: note.content,
            },
            { projectId: note.projectId, targetFilename: note.filename },
          )
          if (activeProjectRef.current === targetProject) {
            await refreshNotes(targetProject)
          }
        },
      })
      if (activeProjectRef.current === targetProject) {
        await refreshNotes(targetProject)
      }
    } catch (cause) {
      setNotes(prevNotes)
      setError(errorMessage(cause))
    }
  }

  return (
    <div className={styles.tabBody}>
      {error ? (
        <p className={styles.errorBanner} role="alert">
          {error}
        </p>
      ) : null}

      <div>
        <div className={styles.groupHeadRow}>
          <span className={styles.groupLabel}>
            {notes.length} project {notes.length === 1 ? 'note' : 'notes'} ·
            shared with Threads
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={startNew}
          >
            <Plus size={13} aria-hidden="true" />
            New note
          </Button>
        </div>

        <div className={styles.memoryGrid}>
          <div className={styles.card}>
            {loading && notes.length === 0 ? (
              <p className={styles.emptyCopy}>Loading notes…</p>
            ) : notes.length === 0 ? (
              <p className={styles.emptyCopy}>No project memory notes yet.</p>
            ) : (
              <ul className={styles.noteList} aria-label="Project memory notes">
                {notes.map((note) => {
                  const key = memoryNoteKey(note)
                  const active =
                    Boolean(draft?.targetFilename) &&
                    selectedNote &&
                    memoryNoteKey(selectedNote) === key
                  return (
                    <li key={key} className={styles.noteRowWrap}>
                      <button
                        type="button"
                        className={styles.noteRowBtn}
                        aria-current={active ? 'true' : undefined}
                        onClick={() => {
                          setSavedFlash(false)
                          draftKeyRef.current = key
                          draftTokenRef.current += 1
                          editRevisionRef.current += 1
                          dirtyRef.current = false
                          setCreatingNew(false)
                          setSelectedKey(key)
                          setDraft({
                            targetFilename: note.filename,
                            name: note.name,
                            type: note.type,
                            description: note.description,
                            content: note.content,
                          })
                        }}
                      >
                        <span className={styles.noteTitle}>{note.name}</span>
                        {note.description ? (
                          <span className={styles.noteSub}>
                            {note.description}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <div className={styles.memEditorCard}>
            {draft ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  void saveDraft()
                }}
                onKeyDown={(event) => {
                  if (
                    (event.metaKey || event.ctrlKey) &&
                    event.key.toLowerCase() === 's'
                  ) {
                    event.preventDefault()
                    void saveDraft()
                  }
                }}
              >
                <div className={styles.memEditorHead}>
                  <span className={styles.noteTitle}>
                    {draft.name.trim() || 'New project note'}
                  </span>
                  <div className={styles.rowControl}>
                    {draft.targetFilename && selectedNote ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label="Delete project memory note"
                        onClick={() => void removeNote(selectedNote)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </Button>
                    ) : null}
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={
                        saving || !draft.name.trim() || !draft.content.trim()
                      }
                    >
                      {savedFlash ? '✓ Saved' : 'Save'}
                    </Button>
                  </div>
                </div>
                <div className={styles.memMetaGrid}>
                  <input
                    type="text"
                    className={styles.memInput}
                    aria-label="Project note name"
                    placeholder="Note title"
                    value={draft.name}
                    onChange={(event) => {
                      markDirty()
                      setDraft((cur) =>
                        cur ? { ...cur, name: event.target.value } : undefined,
                      )
                    }}
                  />
                  <Select
                    label="Project note type"
                    compact
                    value={draft.type}
                    options={NOTE_TYPE_OPTIONS}
                    onChange={(type) => {
                      markDirty()
                      setDraft((cur) => (cur ? { ...cur, type } : undefined))
                    }}
                  />
                  <input
                    type="text"
                    className={`${styles.memInput} ${styles.memMetaFull}`}
                    aria-label="Project note description"
                    placeholder="Short one-line summary"
                    value={draft.description}
                    onChange={(event) => {
                      markDirty()
                      setDraft((cur) =>
                        cur
                          ? { ...cur, description: event.target.value }
                          : undefined,
                      )
                    }}
                  />
                </div>
                <textarea
                  className={`${styles.memTextarea} selectable`}
                  aria-label="Project note content"
                  placeholder="Write project conventions, decisions, or context…"
                  value={draft.content}
                  onChange={(event) => {
                    markDirty()
                    setDraft((cur) =>
                      cur ? { ...cur, content: event.target.value } : undefined,
                    )
                  }}
                />
              </form>
            ) : (
              <p className={styles.emptyCopy}>
                Select a note or click New note to add durable project memory.
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
