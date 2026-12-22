import { Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MemoryNote, MemoryNoteType } from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import { memoryNoteKey } from '../memory/memory-model.ts'
import { useMemoryNoteEditor } from '../memory/use-memory-note-editor.tsx'
import { listMemoryNotes } from '../owner-api.ts'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Select } from '../ui/select.tsx'
import { styles } from './project-settings-styles.ts'

export function ProjectSettingsMemory({
  projectId,
  onDirtyChange,
}: {
  projectId: string
  onDirtyChange?: (dirty: boolean) => void
}) {
  const { t } = useI18n()
  const [loadedNotes, setNotes] = useState<MemoryNote[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const noteTypeOptions = useMemo<
    ReadonlyArray<{ value: MemoryNoteType; label: string }>
  >(
    () => [
      { value: 'project', label: t('projects.settings.memory.typeProject') },
      { value: 'feedback', label: t('projects.settings.memory.typeFeedback') },
      { value: 'user', label: t('projects.settings.memory.typeUser') },
      {
        value: 'reference',
        label: t('projects.settings.memory.typeReference'),
      },
    ],
    [t],
  )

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
            {t('projects.settings.memory.countHeader', {
              count: notes.length,
            })}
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
            {t('projects.memory.newNote')}
          </Button>
        </div>

        <div className={styles.memoryGrid}>
          <div className={styles.card}>
            {loading && notes.length === 0 ? (
              <p className={styles.emptyCopy}>
                {t('projects.settings.memory.loading')}
              </p>
            ) : notes.length === 0 ? (
              <p className={styles.emptyCopy}>
                {t('projects.settings.memory.emptyList')}
              </p>
            ) : (
              <ul
                className={styles.noteList}
                aria-label={t('projects.settings.memory.listAria')}
              >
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
                    {draft.name.trim() ||
                      t('projects.settings.memory.newTitle')}
                  </span>
                  <div className={styles.rowControl}>
                    {draft.targetFilename && selectedNote ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t('projects.settings.memory.deleteAria')}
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
                      {savedFlash
                        ? t('projects.settings.savedBadge')
                        : t('common.action.save')}
                    </Button>
                  </div>
                </div>
                <div className={styles.memMetaGrid}>
                  <input
                    type="text"
                    className={styles.memInput}
                    aria-label={t('projects.settings.memory.nameAria')}
                    placeholder={t('projects.settings.memory.namePlaceholder')}
                    value={draft.name}
                    onChange={(event) =>
                      changeDraft({ name: event.target.value })
                    }
                  />
                  <Select
                    label={t('projects.settings.memory.typeAria')}
                    compact
                    value={draft.type}
                    options={noteTypeOptions}
                    onChange={(type) => changeDraft({ type })}
                  />
                  <input
                    type="text"
                    className={`${styles.memInput} ${styles.memMetaFull}`}
                    aria-label={t('projects.settings.memory.descriptionAria')}
                    placeholder={t(
                      'projects.settings.memory.descriptionPlaceholder',
                    )}
                    value={draft.description}
                    onChange={(event) =>
                      changeDraft({ description: event.target.value })
                    }
                  />
                </div>
                <textarea
                  className={`${styles.memTextarea} selectable`}
                  aria-label={t('projects.settings.memory.contentAria')}
                  placeholder={t('projects.settings.memory.contentPlaceholder')}
                  value={draft.content}
                  onChange={(event) =>
                    changeDraft({ content: event.target.value })
                  }
                />
              </form>
            ) : (
              <p className={styles.emptyCopy}>
                {t('projects.settings.memory.emptyEditor')}
              </p>
            )}
          </div>
        </div>
      </div>
      {discardDialog}
    </div>
  )
}
