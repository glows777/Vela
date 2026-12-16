import { Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MemoryNote, MemoryNoteType } from '../../shared/bridge.ts'
import { memoryNoteKey } from '../memory/memory-model.ts'
import { useMemoryNoteEditor } from '../memory/use-memory-note-editor.tsx'
import { listMemoryNotes } from '../owner-api.ts'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Select } from '../ui/select.tsx'
import { styles } from './project-settings-styles.ts'

const NOTE_TYPE_OPTIONS: ReadonlyArray<{
  value: MemoryNoteType
  label: string
}> = [
  { value: 'project', label: 'Project · conventions & architecture' },
  { value: 'feedback', label: 'Feedback · corrections & preferences' },
  { value: 'user', label: 'User · role & working style' },
  { value: 'reference', label: 'Reference · external docs & links' },
]

export function ProjectSettingsMemory({
  projectId,
  onDirtyChange,
}: {
  projectId: string
  onDirtyChange?: (dirty: boolean) => void
}) {
  const [loadedNotes, setNotes] = useState<MemoryNote[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const loadReqRef = useRef(0)
  const activeProjectRef = useRef(projectId)
  activeProjectRef.current = projectId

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

  const notes = loadedNotes.filter((note) => note.projectId === projectId)
  const {
    draft,
    selectedNote,
    selectNote,
    resetEditor,
    startNew,
    changeDraft,
    canSave,
    saveDraft,
    saving,
    savedFlash,
    removeNote,
    discardDialog,
  } = useMemoryNoteEditor({
    visibleNotes: notes,
    setNotes,
    activeScope: activeProjectRef,
    refresh: refreshNotes,
    setError,
    onDirtyChange,
  })
  useEffect(() => {
    resetEditor()
    void refreshNotes(projectId)
  }, [projectId, refreshNotes, resetEditor])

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
            onClick={(event) =>
              startNew(projectId, 'project', event.currentTarget)
            }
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
                        onClick={(event) =>
                          selectNote(note, event.currentTarget)
                        }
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
                      disabled={saving || !canSave}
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
                    onChange={(event) =>
                      changeDraft({ name: event.target.value })
                    }
                  />
                  <Select
                    label="Project note type"
                    compact
                    value={draft.type}
                    options={NOTE_TYPE_OPTIONS}
                    onChange={(type) => changeDraft({ type })}
                  />
                  <input
                    type="text"
                    className={`${styles.memInput} ${styles.memMetaFull}`}
                    aria-label="Project note description"
                    placeholder="Short one-line summary"
                    value={draft.description}
                    onChange={(event) =>
                      changeDraft({ description: event.target.value })
                    }
                  />
                </div>
                <textarea
                  className={`${styles.memTextarea} selectable`}
                  aria-label="Project note content"
                  placeholder="Write project conventions, decisions, or context…"
                  value={draft.content}
                  onChange={(event) =>
                    changeDraft({ content: event.target.value })
                  }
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
      {discardDialog}
    </div>
  )
}
