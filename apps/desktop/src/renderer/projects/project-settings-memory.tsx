/**
 * Borderless unified `Memory` tab for `Project Settings` (Instructions + Auto memory):
 * - Top `Project instructions` (`instructions.md`, monospace, `char / 16,000`,
 *   showing `Save changes ⌘↵` / `Discard` ONLY when modified, `⌘↵` keyboard save)
 * - Hairline divider -> Bottom `Auto memory`: `Use account memory` toggle,
 *   `Read every thread` clickable `MEMORY.md` row, `Memory files` clickable topic `.md` rows
 * - Clicking ANY file drills in-place into `← Memory` sub-view to inspect & delete entries
 * - Fixed rounded bottom quick-add note bar (`Add a project memory note…` + `↑`)
 */

import { ArrowLeft, ArrowUp, X } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  PROJECT_INSTRUCTIONS_MAX_CHARS,
  PROJECT_MEMORY_INDEX_FILE,
  type ProjectMemoryFileDetail,
  type ProjectMemoryFileSummary,
  type ProjectRecord,
} from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaFadeSlide } from '../ui/motion.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { Switch } from '../ui/switch.tsx'
import { projectStyles } from './project-styles.ts'
import { updateProjectV2 } from './projects-actions.ts'
import { projectsE3Styles as styles } from './projects-e3-styles.ts'
import {
  deleteProjectMemoryEntry,
  formatShortTimestamp,
  listProjectMemoryFiles,
  quickAddProjectMemoryNote,
  readProjectInstructions,
  readProjectMemoryFile,
  writeProjectInstructions,
} from './projects-resources-actions.ts'
import { projectRecordKey } from './projects-store.ts'

export function ProjectSettingsMemoryTab({
  project,
  initialInstructions,
  isMac,
  activeFile,
  onActiveFileChange,
}: {
  project: ProjectRecord
  initialInstructions: string
  isMac: boolean
  activeFile: string | null
  onActiveFileChange: (filename: string | null) => void
}) {
  const { locale, t } = useI18n()
  const projectKey = projectRecordKey(project)
  const reduced = useReducedMotion() ?? false
  const prevActiveFileRef = useRef<string | null>(activeFile)
  const shouldAnimateDrill =
    !reduced && prevActiveFileRef.current !== activeFile
  useEffect(() => {
    prevActiveFileRef.current = activeFile
  }, [activeFile])
  const [savedInst, setSavedInst] = useState(initialInstructions)
  const [instDraft, setInstDraft] = useState(initialInstructions)
  const [savingInst, setSavingInst] = useState(false)

  const [files, setFiles] = useState<ProjectMemoryFileSummary[]>([])
  const [loadingFiles, setLoadingFiles] = useState(true)
  const [detail, setDetail] = useState<ProjectMemoryFileDetail | null>(null)
  const [indexEntries, setIndexEntries] = useState<ProjectMemoryFileDetail[]>(
    [],
  )
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [quickNote, setQuickNote] = useState('')
  const [addingNote, setAddingNote] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadInstructions = useCallback(async () => {
    try {
      const content = await readProjectInstructions(projectKey)
      setSavedInst(content)
      setInstDraft(content)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }, [projectKey])

  const loadFiles = useCallback(async () => {
    try {
      const list = await listProjectMemoryFiles({
        layer: 'project',
        projectSlug: projectKey,
        includeAccount: false,
      })
      setFiles(list.filter((item) => item.layer === 'project'))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoadingFiles(false)
    }
  }, [projectKey])

  useEffect(() => {
    setLoadingFiles(true)
    setError(null)
    void Promise.all([loadInstructions(), loadFiles()])
  }, [loadInstructions, loadFiles])

  const topicFiles = files.filter((item) => item.kind === 'topic')
  const indexSummary = files.find((item) => item.kind === 'index')
  const topicFilenamesKey = topicFiles.map((f) => f.filename).join('\0')

  const loadActiveFileDetail = useCallback(async () => {
    if (!activeFile) {
      setDetail(null)
      setIndexEntries([])
      return
    }
    setLoadingDetail(true)
    setError(null)
    try {
      const isIndex = activeFile === PROJECT_MEMORY_INDEX_FILE
      if (isIndex) {
        const list = await listProjectMemoryFiles({
          layer: 'project',
          projectSlug: projectKey,
          includeAccount: false,
        })
        const topics = list.filter(
          (item) => item.layer === 'project' && item.kind === 'topic',
        )
        const details = await Promise.all(
          topics.map((item) =>
            readProjectMemoryFile({
              layer: 'project',
              projectSlug: projectKey,
              filename: item.filename,
            }),
          ),
        )
        setIndexEntries(
          details.filter((d): d is ProjectMemoryFileDetail => d !== null),
        )
        const indexDoc = await readProjectMemoryFile({
          layer: 'project',
          projectSlug: projectKey,
          filename: PROJECT_MEMORY_INDEX_FILE,
        })
        setDetail(indexDoc)
      } else {
        const doc = await readProjectMemoryFile({
          layer: 'project',
          projectSlug: projectKey,
          filename: activeFile,
        })
        setDetail(doc)
        setIndexEntries([])
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoadingDetail(false)
    }
  }, [activeFile, projectKey])

  useEffect(() => {
    void topicFilenamesKey
    void loadActiveFileDetail()
  }, [loadActiveFileDetail, topicFilenamesKey])

  const instDirty = instDraft !== savedInst
  const shortcutHint = isMac ? '⌘↵' : 'Ctrl+↵'

  const saveInstructions = async () => {
    if (!instDirty || savingInst) return
    const submitted = instDraft
    setSavingInst(true)
    setError(null)
    try {
      await writeProjectInstructions(projectKey, submitted)
      setSavedInst(submitted)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSavingInst(false)
    }
  }

  const handleToggleAccountMemory = async (enabled: boolean) => {
    setError(null)
    try {
      await updateProjectV2(projectKey, { useAccountMemory: enabled })
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const handleQuickAdd = async () => {
    const clean = quickNote.trim()
    if (!clean || addingNote) return
    setAddingNote(true)
    setError(null)
    try {
      await quickAddProjectMemoryNote({
        layer: 'project',
        projectSlug: projectKey,
        text: clean,
      })
      setQuickNote('')
      await loadFiles()
      if (activeFile === PROJECT_MEMORY_INDEX_FILE) {
        await loadActiveFileDetail()
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setAddingNote(false)
    }
  }

  const handleDeleteEntry = async (
    filename: string,
    returnToOverview = false,
  ) => {
    setError(null)
    try {
      await deleteProjectMemoryEntry({
        layer: 'project',
        projectSlug: projectKey,
        filename,
      })
      await loadFiles()
      if (returnToOverview) {
        onActiveFileChange(null)
      } else {
        await loadActiveFileDetail()
      }
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  return (
    <div
      className="flex-1 min-h-0 flex flex-col"
      data-settings-tab-panel="memory"
    >
      <div className={styles.settingsContent}>
        {error ? (
          <div
            className="mb-3 px-3 py-2 rounded-[9px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
            role="alert"
          >
            {error}
          </div>
        ) : null}

        <motion.div
          key={activeFile ?? '__overview__'}
          {...velaFadeSlide(reduced, {
            x: activeFile ? 10 : -8,
            animateEnter: shouldAnimateDrill,
          })}
        >
          {activeFile ? (
            <section
              className={cn(styles.setSection, 'gap-3')}
              data-settings-memory-drilldown={activeFile}
            >
              <button
                type="button"
                className={styles.memBackBtn}
                data-settings-memory-back="true"
                onClick={() => onActiveFileChange(null)}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                <span>{t('projects.v2.settings.memoryBack')}</span>
              </button>

              <div>
                <div className={styles.memDocMeta}>
                  {activeFile} ·{' '}
                  {activeFile === PROJECT_MEMORY_INDEX_FILE
                    ? t('projects.v2.settings.memoryReadEveryThread')
                    : formatShortTimestamp(detail?.updatedAt, locale)}
                </div>
                <h4 className={styles.memDocTitle}>
                  {activeFile === PROJECT_MEMORY_INDEX_FILE
                    ? t('projects.v2.settings.memoryIndexSubtitle')
                    : detail?.entry?.name || activeFile}
                </h4>
              </div>

              {loadingDetail ? (
                <div className="flex items-center gap-2 py-6 text-[12.5px] text-subtle">
                  <StatusMark state="loading" size={14} />
                  <span>{t('projects.settings.memory.loading')}</span>
                </div>
              ) : activeFile === PROJECT_MEMORY_INDEX_FILE ? (
                indexEntries.length === 0 ? (
                  <p className="m-0 py-4 text-[12.5px] text-subtle">
                    {t('projects.v2.settings.memoryEmptyEntries')}
                  </p>
                ) : (
                  <div className={styles.setFlatList}>
                    {indexEntries.map((item) => (
                      <div
                        key={item.filename}
                        className={styles.setFlatRow}
                        data-settings-memory-entry={item.filename}
                      >
                        <div className="flex-1 min-w-0">
                          <div className="text-[13.5px] leading-[1.55] text-ink select-text">
                            {item.entry?.content || item.rawContent}
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] text-subtle">
                            {item.filename}
                            {item.entry?.sourceThreadId
                              ? ` · ${item.entry.sourceThreadId}`
                              : ''}
                            {item.updatedAt
                              ? ` · ${formatShortTimestamp(item.updatedAt, locale)}`
                              : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          className={projectStyles.iconBtn}
                          aria-label={t(
                            'projects.v2.settings.memoryDeleteEntry',
                          )}
                          title={t('projects.v2.settings.memoryDeleteEntry')}
                          data-settings-memory-delete={item.filename}
                          onClick={() => void handleDeleteEntry(item.filename)}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                )
              ) : (
                <div className="flex flex-col gap-3">
                  {detail?.entry?.description ? (
                    <p className="m-0 text-[13px] text-muted">
                      {detail.entry.description}
                    </p>
                  ) : null}
                  <div className={styles.setFlatList}>
                    <div className={styles.setFlatRow}>
                      <div className="flex-1 min-w-0 whitespace-pre-wrap text-[13.5px] leading-[1.6] text-ink select-text">
                        {detail?.entry?.content ?? detail?.rawContent ?? ''}
                      </div>
                    </div>
                  </div>
                  <div className="pt-1 flex justify-end">
                    <button
                      type="button"
                      className={styles.btnDangerOutline}
                      data-settings-memory-delete={activeFile}
                      onClick={() => void handleDeleteEntry(activeFile, true)}
                    >
                      {t('projects.v2.settings.memoryDeleteEntry')}
                    </button>
                  </div>
                </div>
              )}
            </section>
          ) : (
            <>
              <section className={styles.setSection}>
                <div className={styles.setFieldBlock}>
                  <div>
                    <label
                      htmlFor="settings-v2-instructions"
                      className={styles.setRowTitle}
                    >
                      {t('projects.v2.settings.instructionsTitle')}
                    </label>
                    <div className={styles.setRowDesc}>
                      {t('projects.v2.settings.instructionsDesc')}
                    </div>
                  </div>

                  <textarea
                    id="settings-v2-instructions"
                    className={cn(styles.setTextarea, styles.setTextareaMono)}
                    value={instDraft}
                    maxLength={PROJECT_INSTRUCTIONS_MAX_CHARS}
                    placeholder={t(
                      'projects.v2.settings.instructionsPlaceholder',
                    )}
                    data-settings-instructions-input="true"
                    onChange={(e) => setInstDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        (e.metaKey || e.ctrlKey) &&
                        e.key === 'Enter' &&
                        instDirty
                      ) {
                        e.preventDefault()
                        void saveInstructions()
                      }
                    }}
                  />

                  <div className="flex items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2">
                      {instDirty ? (
                        <>
                          <button
                            type="button"
                            className={cn(
                              projectStyles.btnPrimary,
                              'h-[30px] px-3 text-[12.5px]',
                            )}
                            disabled={savingInst}
                            data-settings-instructions-save="true"
                            onClick={() => void saveInstructions()}
                          >
                            {t('projects.v2.settings.saveChanges', {
                              shortcut: shortcutHint,
                            })}
                          </button>
                          <button
                            type="button"
                            className={cn(
                              projectStyles.quietChip,
                              'h-[30px] px-2.5',
                            )}
                            disabled={savingInst}
                            data-settings-instructions-discard="true"
                            onClick={() => setInstDraft(savedInst)}
                          >
                            {t('projects.v2.settings.discardChanges')}
                          </button>
                        </>
                      ) : (
                        <span className="font-mono text-[11px] text-subtle">
                          ~/.vela/projects/{project.slug}/instructions.md
                        </span>
                      )}
                    </div>
                    <span
                      className={styles.setCharCount}
                      data-settings-instructions-count="true"
                    >
                      {t('projects.v2.settings.charCount', {
                        count: instDraft.length.toLocaleString(),
                        max: PROJECT_INSTRUCTIONS_MAX_CHARS.toLocaleString(),
                      })}
                    </span>
                  </div>
                </div>
              </section>

              <section className={styles.setSection}>
                <div>
                  <div className={styles.setSectionTitle}>
                    {t('projects.v2.settings.autoMemoryTitle')}
                  </div>
                  <div className={styles.setRowDesc}>
                    {t('projects.v2.settings.autoMemoryDesc')}
                  </div>
                </div>

                <div className={styles.setRow}>
                  <div className={styles.setRowInfo}>
                    <div className={styles.setRowTitle}>
                      {t('projects.v2.settings.useAccountMemoryTitle')}
                    </div>
                    <div className={styles.setRowDesc}>
                      {t('projects.v2.settings.useAccountMemoryDesc')}
                    </div>
                  </div>
                  <Switch
                    checked={project.useAccountMemory}
                    aria-label={t('projects.v2.settings.useAccountMemoryTitle')}
                    data-settings-account-memory-toggle="true"
                    onCheckedChange={(checked) =>
                      void handleToggleAccountMemory(checked)
                    }
                  />
                </div>

                <div className={styles.memSubLabel}>
                  {t('projects.v2.settings.memoryReadEveryThread')}
                </div>
                <div className={styles.setFlatList}>
                  <button
                    type="button"
                    className={cn(
                      styles.setFlatRow,
                      styles.setFlatRowClickable,
                    )}
                    data-settings-open-memory-file={PROJECT_MEMORY_INDEX_FILE}
                    onClick={() =>
                      onActiveFileChange(PROJECT_MEMORY_INDEX_FILE)
                    }
                  >
                    <span className={styles.memFileLink}>
                      {PROJECT_MEMORY_INDEX_FILE}
                    </span>
                    <span className="flex-1 px-4 text-[12.5px] text-muted truncate">
                      {t('projects.v2.memory.indexMeta', {
                        count: indexSummary?.entryCount ?? topicFiles.length,
                      })}
                    </span>
                    <span className="text-[12px] text-subtle flex-none tabular-nums">
                      {formatShortTimestamp(indexSummary?.updatedAt, locale)}
                    </span>
                  </button>
                </div>

                <div className={styles.memSubLabel}>
                  {t('projects.v2.settings.memoryFilesLabel')}
                </div>
                <div className={styles.setFlatList}>
                  {loadingFiles && topicFiles.length === 0 ? (
                    <div className="py-2 text-[12.5px] text-subtle">
                      {t('projects.settings.memory.loading')}
                    </div>
                  ) : topicFiles.length === 0 ? (
                    <div className="py-2 text-[12.5px] text-subtle">
                      {t('projects.v2.settings.memoryEmptyFiles')}
                    </div>
                  ) : (
                    topicFiles.map((file) => (
                      <button
                        key={file.filename}
                        type="button"
                        className={cn(
                          styles.setFlatRow,
                          styles.setFlatRowClickable,
                        )}
                        data-settings-open-memory-file={file.filename}
                        onClick={() => onActiveFileChange(file.filename)}
                      >
                        <span className={styles.memFileLink}>
                          {file.filename}
                        </span>
                        <span className="flex-1 px-4 text-[12.5px] text-muted truncate">
                          {file.description || file.name}
                        </span>
                        <span className="text-[12px] text-subtle flex-none tabular-nums">
                          {formatShortTimestamp(file.updatedAt, locale)}
                        </span>
                      </button>
                    ))
                  )}
                </div>
              </section>
            </>
          )}
        </motion.div>
      </div>

      <div className={styles.memQuickBar}>
        <div className={styles.memQuickBox}>
          <input
            type="text"
            className={styles.memQuickInput}
            aria-label={t('projects.v2.settings.memoryQuickAddAria')}
            placeholder={t('projects.v2.settings.memoryQuickAddPlaceholder')}
            value={quickNote}
            disabled={addingNote}
            data-settings-memory-quick-input="true"
            onChange={(e) => setQuickNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleQuickAdd()
              }
            }}
          />
          <button
            type="button"
            className={styles.memQuickSend}
            disabled={!quickNote.trim() || addingNote}
            aria-label={t('projects.v2.settings.memoryQuickAddSubmitAria')}
            title={t('projects.v2.settings.memoryQuickAddSubmitAria')}
            data-settings-memory-quick-submit="true"
            onClick={() => void handleQuickAdd()}
          >
            {addingNote ? (
              <StatusMark state="loading" size={13} className="text-current" />
            ) : (
              <ArrowUp size={14} aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
