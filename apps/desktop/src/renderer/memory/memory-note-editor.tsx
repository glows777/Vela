import { useEffect } from 'react'
import type {
  MemoryNote,
  MemoryNoteType,
  Project,
} from '../../shared/bridge.ts'
import { Button } from '../ui/button.tsx'
import { Select } from '../ui/select.tsx'
import { formatMemoryScopeLabel } from './memory-model.ts'
import styles from './memory-page.module.css'

export type MemoryDraftNote = {
  targetFilename?: string
  projectId: string | null
  name: string
  type: MemoryNoteType
  description: string
  content: string
}

export function MemoryNoteEditor({
  draft,
  draftNote,
  projects,
  noteTypeOptions,
  targetScopeOptions,
  canSave,
  saving,
  savedFlash,
  isMac,
  onChangeDraft,
  onSave,
  onDelete,
}: {
  draft: MemoryDraftNote
  draftNote?: MemoryNote
  projects: readonly Project[]
  noteTypeOptions: ReadonlyArray<{ value: MemoryNoteType; label: string }>
  targetScopeOptions: ReadonlyArray<{ value: string; label: string }>
  canSave: boolean
  saving: boolean
  savedFlash: boolean
  isMac: boolean
  onChangeDraft: (
    updater: (cur: MemoryDraftNote | undefined) => MemoryDraftNote | undefined,
  ) => void
  onSave: () => void
  onDelete: (note: MemoryNote) => void
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (isMac ? event.metaKey : event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 's'
      ) {
        if (document.querySelector('[role="dialog"][data-state="open"]')) return
        event.preventDefault()
        if (canSave && !saving) onSave()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isMac, canSave, saving, onSave])

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (canSave) onSave()
      }}
    >
      <div className={styles.editorHead}>
        <div>
          <div className={styles.editorEyebrow}>
            {draft.type} · {formatMemoryScopeLabel(draft.projectId, projects)}
          </div>
          <div className={styles.editorTitle}>
            {draft.name.trim() || 'New memory note'}
          </div>
        </div>
        <div className={styles.editorActions}>
          {draftNote ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => onDelete(draftNote)}
            >
              Delete
            </Button>
          ) : null}
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={!canSave || saving}
            onClick={onSave}
          >
            {saving
              ? 'Saving…'
              : savedFlash
                ? '✓ Saved'
                : `Save  ${isMac ? '⌘S' : 'Ctrl+S'}`}
          </Button>
        </div>
      </div>

      <div className={styles.metaGrid}>
        <input
          type="text"
          className={styles.metaInput}
          aria-label="Note name"
          placeholder="Note name (e.g. Testing conventions)"
          value={draft.name}
          onChange={(event) =>
            onChangeDraft((cur) =>
              cur ? { ...cur, name: event.target.value } : undefined,
            )
          }
        />
        <Select
          label="Note type"
          compact
          value={draft.type}
          options={noteTypeOptions}
          onChange={(type) =>
            onChangeDraft((cur) => (cur ? { ...cur, type } : undefined))
          }
        />
        {!draft.targetFilename && projects.length > 0 ? (
          <div className={styles.metaFull}>
            <Select
              label="Target scope"
              compact
              value={draft.projectId ?? '__global__'}
              options={targetScopeOptions}
              onChange={(value) =>
                onChangeDraft((cur) =>
                  cur
                    ? {
                        ...cur,
                        projectId: value === '__global__' ? null : value,
                      }
                    : undefined,
                )
              }
            />
          </div>
        ) : null}
        <input
          type="text"
          className={`${styles.metaInput} ${styles.metaFull}`}
          aria-label="Note description"
          placeholder="Short one-line summary"
          value={draft.description}
          onChange={(event) =>
            onChangeDraft((cur) =>
              cur ? { ...cur, description: event.target.value } : undefined,
            )
          }
        />
      </div>

      <textarea
        className={`${styles.textarea} selectable`}
        aria-label="Note content"
        placeholder="Write durable facts, decisions, or preferences…"
        value={draft.content}
        onChange={(event) =>
          onChangeDraft((cur) =>
            cur ? { ...cur, content: event.target.value } : undefined,
          )
        }
      />
      <div className={styles.editorFoot}>
        <span>
          Saved privately for{' '}
          {draft.projectId
            ? formatMemoryScopeLabel(draft.projectId, projects)
            : 'all projects'}
          .
        </span>
      </div>
    </form>
  )
}
