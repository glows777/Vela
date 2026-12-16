import { useEffect } from 'react'
import type {
  MemoryNote,
  MemoryNoteType,
  Project,
} from '../../shared/bridge.ts'
import { Button } from '../ui/button.tsx'
import { Select } from '../ui/select.tsx'
import { formatMemoryScopeLabel } from './memory-model.ts'
import { styles } from './memory-page-styles.ts'
import type { MemoryDraftNote } from './use-memory-note-editor.tsx'

export function MemoryNoteEditor({
  draft,
  draftNote,
  projects,
  noteTypeOptions,
  targetScopeOptions,
  canSave,
  saving,
  savedFlash,
  dirty,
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
  dirty: boolean
  isMac: boolean
  onChangeDraft: (patch: Partial<MemoryDraftNote>) => void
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
          onChange={(event) => onChangeDraft({ name: event.target.value })}
        />
        <Select
          label="Note type"
          compact
          value={draft.type}
          options={noteTypeOptions}
          onChange={(type) => onChangeDraft({ type })}
        />
        {!draft.targetFilename && projects.length > 0 ? (
          <div className={styles.metaFull}>
            <Select
              label="Target scope"
              compact
              value={draft.projectId ?? '__global__'}
              options={targetScopeOptions}
              onChange={(value) =>
                onChangeDraft({
                  projectId: value === '__global__' ? null : value,
                })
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
            onChangeDraft({ description: event.target.value })
          }
        />
      </div>

      <textarea
        className={`${styles.textarea} selectable`}
        aria-label="Note content"
        placeholder="Write durable facts, decisions, or preferences…"
        value={draft.content}
        onChange={(event) => onChangeDraft({ content: event.target.value })}
      />
      <div className={styles.editorFoot}>
        <span role="status">
          {saving
            ? 'Saving…'
            : dirty
              ? 'Unsaved changes'
              : draft.targetFilename
                ? 'Saved'
                : 'Not saved yet'}
        </span>
        <span>
          Private to{' '}
          {draft.projectId
            ? formatMemoryScopeLabel(draft.projectId, projects)
            : 'all projects'}
          .
        </span>
      </div>
    </form>
  )
}
