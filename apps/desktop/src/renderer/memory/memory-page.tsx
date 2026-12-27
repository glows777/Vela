import { Plus, Search } from 'lucide-react'
import {
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import recallUrl from '../../assets/vela-recall.webp'
import type {
  MemoryLintReport,
  MemoryNote,
  MemoryNoteType,
  Project,
} from '../../shared/bridge.ts'
import { PageHero } from '../components/page-hero.tsx'
import { projectName } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Select } from '../ui/select.tsx'
import { MemoryLintBanner } from './memory-lint-banner.tsx'
import {
  collectSettledMemoryScopes,
  filterMemoryNotes,
  flattenMemoryLintIssues,
  formatMemoryScopeLabel,
  type MemoryCategoryFilter,
  type MemoryScopeFilter,
  memoryNoteKey,
} from './memory-model.ts'
import { MemoryNoteEditor } from './memory-note-editor.tsx'
import { styles } from './memory-page-styles.ts'
import {
  legacyMemoryBackend,
  projectsV2MemoryBackend,
  useProjectsV2MemoryTargets,
} from './projects-v2-memory-backend.ts'
import { useMemoryNoteEditor } from './use-memory-note-editor.tsx'

const CATEGORY_IDS: readonly MemoryCategoryFilter[] = [
  'all',
  'project',
  'feedback',
  'user',
  'reference',
]

const NOTE_TYPE_IDS: readonly MemoryNoteType[] = [
  'project',
  'feedback',
  'user',
  'reference',
]

const isMac = navigator.platform.startsWith('Mac')

/** Vela, eyes closed, hands together: holding on to something. */
const RECALL_CROP = { x: 0.16, y: 0.16, width: 0.72, height: 0.43 }

/** Warm-canvas Memory browser & flush editor wired to `ProjectRuntime` (v2) or legacy `runtime.memory.*`. */
export function MemoryPage({
  projects: legacyProjects,
  projectsV2Enabled = false,
  requestedScope,
  navigationGuard,
}: {
  projects: readonly Project[]
  projectsV2Enabled?: boolean
  requestedScope?: { scope: MemoryScopeFilter; seq: number }
  navigationGuard?: RefObject<((proceed: () => void) => void) | undefined>
}) {
  const { t } = useI18n()
  const v2Projects = useProjectsV2MemoryTargets(projectsV2Enabled)
  const projects = projectsV2Enabled ? v2Projects : legacyProjects
  const backend = projectsV2Enabled
    ? projectsV2MemoryBackend
    : legacyMemoryBackend
  const [scope, setScope] = useState<MemoryScopeFilter>(
    () => requestedScope?.scope ?? 'all',
  )
  const [category, setCategory] = useState<MemoryCategoryFilter>('all')
  const [query, setQuery] = useState('')
  const [notes, setNotes] = useState<MemoryNote[]>([])
  const [lintReports, setLintReports] = useState<MemoryLintReport[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const activeScopeRef = useRef<MemoryScopeFilter>(scope)
  const loadRequestIdRef = useRef(0)
  const appliedScopeSeqRef = useRef(requestedScope?.seq ?? 0)
  activeScopeRef.current = scope

  const loadScope = useCallback(
    async (targetScope: MemoryScopeFilter) => {
      if (targetScope !== activeScopeRef.current) return
      const requestId = ++loadRequestIdRef.current
      const isCurrentLoad = () =>
        loadRequestIdRef.current === requestId &&
        activeScopeRef.current === targetScope
      setLoading(true)
      setError('')
      try {
        if (targetScope === 'global') {
          const [list, lint] = await Promise.all([
            backend.listNotes(null),
            backend.lintNotes(null),
          ])
          if (!isCurrentLoad()) return
          setNotes(list)
          setLintReports(lint)
          return
        }
        if (targetScope !== 'all') {
          const [list, lint] = await Promise.all([
            backend.listNotes(targetScope),
            backend.lintNotes(targetScope),
          ])
          if (!isCurrentLoad()) return
          setNotes(list)
          setLintReports(lint)
          return
        }
        const targets: Array<string | null> = [
          null,
          ...projects.map((p) => p.id),
        ]
        const [noteResults, lintResults] = await Promise.all([
          Promise.allSettled(targets.map((id) => backend.listNotes(id))),
          Promise.allSettled(targets.map((id) => backend.lintNotes(id))),
        ])
        if (!isCurrentLoad()) return
        const globalShort = projectsV2Enabled
          ? t('projects.v2.memory.accountShort')
          : t('projects.memory.scopeGlobalShort')
        const combinedNotes = collectSettledMemoryScopes(
          targets.map((id, idx) => ({
            scopeLabel: formatMemoryScopeLabel(id, projects, globalShort),
            result: noteResults[idx]!,
          })),
          errorMessage,
        )
        const combinedLint = collectSettledMemoryScopes(
          targets.map((id, idx) => ({
            scopeLabel: t('projects.memory.scopeLintLabel', {
              scope: formatMemoryScopeLabel(id, projects, globalShort),
            }),
            result: lintResults[idx]!,
          })),
          errorMessage,
        )
        setNotes(combinedNotes.items)
        setLintReports(combinedLint.items)
        const scopeErrors = [...combinedNotes.errors, ...combinedLint.errors]
        if (scopeErrors.length > 0) {
          setError(
            t('projects.memory.loadFailed', {
              errors: scopeErrors.join('; '),
            }),
          )
        }
      } catch (cause) {
        if (!isCurrentLoad()) return
        setError(errorMessage(cause))
      } finally {
        if (isCurrentLoad()) {
          setLoading(false)
        }
      }
    },
    [backend, projects, projectsV2Enabled, t],
  )

  useEffect(() => {
    void loadScope(scope)
  }, [loadScope, scope])

  const filtered = useMemo(
    () => filterMemoryNotes(notes, { scope, category, query }),
    [notes, scope, category, query],
  )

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
    dirty,
    removeNote,
    guardDiscard,
    discardDialog,
  } = useMemoryNoteEditor({
    visibleNotes: filtered,
    setNotes,
    activeScope: activeScopeRef,
    refresh: loadScope,
    setError,
    followScope: (next) => {
      activeScopeRef.current = next
      setScope(next)
    },
    onRemove: (key) =>
      setLintReports((cur) =>
        cur.filter((report) => memoryNoteKey(report.entry) !== key),
      ),
    backend,
  })

  useImperativeHandle(navigationGuard ?? null, () => guardDiscard, [
    guardDiscard,
  ])

  const changeScope = useCallback(
    (next: MemoryScopeFilter) => {
      activeScopeRef.current = next
      loadRequestIdRef.current++
      resetEditor()
      setScope(next)
    },
    [resetEditor],
  )

  useEffect(() => {
    if (!requestedScope || requestedScope.seq === appliedScopeSeqRef.current)
      return
    appliedScopeSeqRef.current = requestedScope.seq
    guardDiscard(() => changeScope(requestedScope.scope))
  }, [changeScope, requestedScope, guardDiscard])

  const lintIssues = useMemo(
    () => flattenMemoryLintIssues(lintReports),
    [lintReports],
  )

  const categoryTabs = useMemo(
    () =>
      CATEGORY_IDS.map((id) => ({
        id,
        label: t(`projects.memory.category.${id}`),
      })),
    [t],
  )

  const noteTypeOptions = useMemo(
    () =>
      NOTE_TYPE_IDS.map((value) => ({
        value,
        label: t(`projects.memory.noteType.${value}`),
      })),
    [t],
  )

  const globalShort = projectsV2Enabled
    ? t('projects.v2.memory.accountShort')
    : t('projects.memory.scopeGlobalShort')
  const globalAllLabel = projectsV2Enabled
    ? t('projects.v2.memory.scopeAccount')
    : t('projects.memory.scopeGlobalAll')

  const scopeOptions = useMemo(
    () => [
      { value: 'all', label: t('projects.memory.scopeAllProjects') },
      { value: 'global', label: globalAllLabel },
      ...projects.map((p) => ({ value: p.id, label: projectName(p) })),
    ],
    [globalAllLabel, projects, t],
  )

  const targetScopeOptions = useMemo(
    () => [
      { value: '__global__', label: globalAllLabel },
      ...projects.map((p) => ({ value: p.id, label: projectName(p) })),
    ],
    [globalAllLabel, projects],
  )

  const empty = !loading && !error && notes.length === 0 && !draft
  const newNoteButton = (
    <Button
      type="button"
      variant="primary"
      size={empty ? undefined : 'sm'}
      onClick={(event) =>
        startNew(
          scope === 'all' || scope === 'global' ? null : scope,
          category === 'all' ? 'project' : category,
          event.currentTarget,
        )
      }
    >
      <Plus size={14} aria-hidden="true" />
      {t('projects.memory.newNote')}
    </Button>
  )

  return (
    <div
      className={styles.page}
      data-memory-page-v2={projectsV2Enabled ? 'true' : undefined}
      data-update-blocked={dirty || saving || undefined}
    >
      <div className={styles.column}>
        <PageHero
          art={recallUrl}
          crop={RECALL_CROP}
          title={
            empty
              ? t('projects.memory.heroEmptyTitle')
              : t('projects.memory.heroTitle')
          }
          meta={
            empty
              ? t('projects.memory.heroEmptyMeta')
              : t('projects.memory.heroMeta', { count: notes.length })
          }
        >
          {empty ? newNoteButton : null}
        </PageHero>

        {empty ? null : (
          <div className={styles.filterBar}>
            <div className={styles.searchWrap}>
              <Search
                size={14}
                className={styles.searchIcon}
                aria-hidden="true"
              />
              <input
                type="search"
                className={styles.searchInput}
                placeholder={t('projects.memory.searchPlaceholder')}
                aria-label={t('projects.memory.searchAria')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <div
              className={styles.tabs}
              role="tablist"
              aria-label={t('projects.memory.typesAria')}
            >
              {categoryTabs.map((tab, index) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  tabIndex={category === tab.id ? 0 : -1}
                  aria-selected={category === tab.id}
                  className={styles.tab}
                  onClick={() => setCategory(tab.id)}
                  onKeyDown={(event) => {
                    if (
                      event.key !== 'ArrowLeft' &&
                      event.key !== 'ArrowRight'
                    ) {
                      return
                    }
                    event.preventDefault()
                    const delta = event.key === 'ArrowRight' ? 1 : -1
                    const nextIndex =
                      (index + delta + categoryTabs.length) %
                      categoryTabs.length
                    const nextTab = categoryTabs[nextIndex]!
                    setCategory(nextTab.id)
                    const buttons =
                      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                        '[role="tab"]',
                      )
                    buttons?.[nextIndex]?.focus()
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className={styles.headControls}>
              <Select
                id="memory-scope-select"
                label={t('projects.memory.scopeAria')}
                value={scope}
                options={scopeOptions}
                onChange={(next) => guardDiscard(() => changeScope(next))}
              />
              {newNoteButton}
            </div>
          </div>
        )}

        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}

        <MemoryLintBanner
          issues={lintIssues}
          onSelectNote={(name) => {
            const match = notes.find((n) => n.name === name)
            if (match) selectNote(match)
          }}
        />

        {empty ? null : (
          <div className={styles.grid}>
            <div className={styles.card}>
              <ul
                className={styles.noteList}
                aria-label={t('projects.memory.notesAria')}
              >
                {loading && notes.length === 0 ? (
                  <li className={styles.emptyRow}>
                    {t('projects.memory.loading')}
                  </li>
                ) : filtered.length === 0 ? (
                  <li className={styles.emptyRow}>
                    {notes.length === 0
                      ? t('projects.memory.emptyList')
                      : t('projects.memory.emptyFiltered')}
                  </li>
                ) : (
                  filtered.map((note) => {
                    const key = memoryNoteKey(note)
                    const active =
                      Boolean(draft?.targetFilename) &&
                      selectedNote &&
                      memoryNoteKey(selectedNote) === key
                    return (
                      <li key={key} className={styles.noteListItem}>
                        <button
                          type="button"
                          className={styles.noteItem}
                          aria-current={active ? 'true' : undefined}
                          onClick={(event) =>
                            selectNote(note, event.currentTarget)
                          }
                        >
                          <span className={styles.noteTitle}>{note.name}</span>
                          <span className={styles.noteMeta}>
                            {t(`projects.memory.noteType.${note.type}`)} ·{' '}
                            {formatMemoryScopeLabel(
                              note.projectId,
                              projects,
                              globalShort,
                            )}
                          </span>
                          {note.description ? (
                            <span className={styles.noteDesc}>
                              {note.description}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    )
                  })
                )}
              </ul>
            </div>

            <div className={styles.card}>
              {draft ? (
                <MemoryNoteEditor
                  draft={draft}
                  draftNote={
                    draft.targetFilename
                      ? notes.find(
                          (n) =>
                            n.filename === draft.targetFilename &&
                            n.projectId === draft.projectId,
                        )
                      : undefined
                  }
                  projects={projects}
                  noteTypeOptions={noteTypeOptions}
                  targetScopeOptions={targetScopeOptions}
                  canSave={canSave}
                  saving={saving}
                  savedFlash={savedFlash}
                  dirty={dirty}
                  isMac={isMac}
                  onChangeDraft={changeDraft}
                  onSave={() => void saveDraft()}
                  onDelete={(note) => void removeNote(note)}
                />
              ) : (
                <div className={styles.emptyRow}>
                  {notes.length === 0
                    ? t('projects.memory.emptyEditorNoNotes')
                    : t('projects.memory.emptyEditorSelect')}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {discardDialog}
    </div>
  )
}
