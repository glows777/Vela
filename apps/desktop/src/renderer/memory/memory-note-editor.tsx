import { useEffect } from 'react'
import type { MemoryNote, MemoryNoteType } from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Select } from '../ui/select.tsx'
import {
  formatMemoryScopeLabel,
  type MemoryProjectTarget,
} from './memory-model.ts'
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
  projects: readonly MemoryProjectTarget[]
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
  const { t } = useI18n()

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

  const globalShort = t('projects.v2.memory.accountShort')
  const typeLabel =
    noteTypeOptions.find((item) => item.value === draft.type)?.label ??
    draft.type
  const privateScope = draft.projectId
    ? formatMemoryScopeLabel(draft.projectId, projects, globalShort)
    : t('projects.memory.editor.allProjectsScope')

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
            {typeLabel} ·{' '}
            {formatMemoryScopeLabel(draft.projectId, projects, globalShort)}
          </div>
          <div className={styles.editorTitle}>
            {draft.name.trim() || t('projects.memory.editor.newTitle')}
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
              {t('common.action.delete')}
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
              ? t('projects.memory.editor.saving')
              : savedFlash
                ? t('projects.memory.editor.savedBadge')
                : t('projects.memory.editor.saveShortcut', {
                    shortcut: isMac ? '⌘S' : 'Ctrl+S',
                  })}
          </Button>
        </div>
      </div>

      <div className={styles.metaGrid}>
        <input
          type="text"
          className={styles.metaInput}
          aria-label={t('projects.memory.editor.nameAria')}
          placeholder={t('projects.memory.editor.namePlaceholder')}
          value={draft.name}
          onChange={(event) => onChangeDraft({ name: event.target.value })}
        />
        <Select
          label={t('projects.memory.editor.typeAria')}
          compact
          value={draft.type}
          options={noteTypeOptions}
          onChange={(type) => onChangeDraft({ type })}
        />
        {!draft.targetFilename && projects.length > 0 ? (
          <div className={styles.metaFull}>
            <Select
              label={t('projects.memory.editor.targetScopeAria')}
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
          aria-label={t('projects.memory.editor.descriptionAria')}
          placeholder={t('projects.memory.editor.descriptionPlaceholder')}
          value={draft.description}
          onChange={(event) =>
            onChangeDraft({ description: event.target.value })
          }
        />
      </div>

      <textarea
        className={`${styles.textarea} selectable`}
        aria-label={t('projects.memory.editor.contentAria')}
        placeholder={t('projects.memory.editor.contentPlaceholder')}
        value={draft.content}
        onChange={(event) => onChangeDraft({ content: event.target.value })}
      />
      <div className={styles.editorFoot}>
        <span role="status">
          {saving
            ? t('projects.memory.editor.saving')
            : dirty
              ? t('projects.memory.editor.statusUnsaved')
              : draft.targetFilename
                ? t('projects.memory.editor.statusSaved')
                : t('projects.memory.editor.statusNotSaved')}
        </span>
        <span>
          {t('projects.memory.editor.privateTo', { scope: privateScope })}
        </span>
      </div>
    </form>
  )
}
