import { Plus, Search } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  MemoryLintReport,
  MemoryNote,
  MemoryNoteType,
  Project,
} from '../../shared/bridge.ts'
import { projectName } from '../format.ts'
import {
  deleteMemoryNote,
  lintMemoryNotes,
  listMemoryNotes,
  saveMemoryNote,
} from '../owner-api.ts'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { Select } from '../ui/select.tsx'
import {
  collectSettledMemoryScopes,
  filterMemoryNotes,
  flattenMemoryLintIssues,
  formatMemoryScopeLabel,
  type MemoryCategoryFilter,
  type MemoryScopeFilter,
  memoryNoteKey,
  shouldSyncMemoryDraft,
} from './memory-model.ts'
import styles from './memory-page.module.css'

const CATEGORY_TABS: ReadonlyArray<{
  id: MemoryCategoryFilter
  label: string
}> = [
  { id: 'all', label: 'All' },
  { id: 'project', label: 'Project' },
  { id: 'feedback', label: 'Feedback' },
  { id: 'user', label: 'User' },
  { id: 'reference', label: 'Reference' },
]

const NOTE_TYPE_OPTIONS: ReadonlyArray<{
  value: MemoryNoteType
  label: string
}> = [
  { value: 'project', label: 'project' },
  { value: 'feedback', label: 'feedback' },
  { value: 'user', label: 'user' },
  { value: 'reference', label: 'reference' },
]

type DraftNote = {
  targetFilename?: string
  projectId: string | null
  name: string
  type: MemoryNoteType
  description: string
  content: string
}

const isMac = navigator.platform.startsWith('Mac')

/** Warm-canvas Memory browser & flush editor wired to `runtime.memory.*`. */
export function MemoryPage({
  projects,
  requestedScope,
}: {
  projects: readonly Project[]
  requestedScope?: { scope: MemoryScopeFilter; seq: number }
}) {
  const [scope, setScope] = useState<MemoryScopeFilter>(
    () => requestedScope?.scope ?? 'all',
  )
  const [category, setCategory] = useState<MemoryCategoryFilter>('all')
  const [query, setQuery] = useState('')
  const [notes, setNotes] = useState<MemoryNote[]>([])
  const [lintReports, setLintReports] = useState<MemoryLintReport[]>([])
  const [selectedKey, setSelectedKey] = useState<string | undefined>()
  const [creatingNew, setCreatingNew] = useState(false)
  const [draft, setDraft] = useState<DraftNote | undefined>()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState<{
    note: MemoryNote
    trigger: HTMLButtonElement
  }>()
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const dirtyRef = useRef(false)
  const draftKeyRef = useRef<string | undefined>(undefined)
  const draftTokenRef = useRef(0)
  const editRevisionRef = useRef(0)
  const activeScopeRef = useRef<MemoryScopeFilter>(scope)
  const loadRequestIdRef = useRef(0)
  const appliedScopeSeqRef = useRef(requestedScope?.seq ?? 0)
  activeScopeRef.current = scope

  useEffect(() => {
    if (!requestedScope || requestedScope.seq === appliedScopeSeqRef.current) {
      return
    }
    appliedScopeSeqRef.current = requestedScope.seq
    const next = requestedScope.scope
    activeScopeRef.current = next
    loadRequestIdRef.current += 1
    draftKeyRef.current = undefined
    draftTokenRef.current += 1
    dirtyRef.current = false
    editRevisionRef.current += 1
    setCreatingNew(false)
    setSelectedKey(undefined)
    setDraft(undefined)
    setScope(next)
  }, [requestedScope])

  const markDirty = () => {
    setSavedFlash(false)
    dirtyRef.current = true
    editRevisionRef.current += 1
  }

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    }
  }, [])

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
            listMemoryNotes(null),
            lintMemoryNotes(null),
          ])
          if (!isCurrentLoad()) return
          setNotes(list)
          setLintReports(lint)
          return
        }
        if (targetScope !== 'all') {
          const [list, lint] = await Promise.all([
            listMemoryNotes(targetScope),
            lintMemoryNotes(targetScope),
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
          Promise.allSettled(targets.map((id) => listMemoryNotes(id))),
          Promise.allSettled(targets.map((id) => lintMemoryNotes(id))),
        ])
        if (!isCurrentLoad()) return
        const combinedNotes = collectSettledMemoryScopes(
          targets.map((id, idx) => ({
            scopeLabel: formatMemoryScopeLabel(id, projects),
            result: noteResults[idx]!,
          })),
          errorMessage,
        )
        const combinedLint = collectSettledMemoryScopes(
          targets.map((id, idx) => ({
            scopeLabel: `${formatMemoryScopeLabel(id, projects)} lint`,
            result: lintResults[idx]!,
          })),
          errorMessage,
        )
        setNotes(combinedNotes.items)
        setLintReports(combinedLint.items)
        const scopeErrors = [...combinedNotes.errors, ...combinedLint.errors]
        if (scopeErrors.length > 0) {
          setError(`Failed to load memory: ${scopeErrors.join('; ')}`)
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
    [projects],
  )

  useEffect(() => {
    void loadScope(scope)
  }, [loadScope, scope])

  const filtered = useMemo(
    () => filterMemoryNotes(notes, { scope, category, query }),
    [notes, scope, category, query],
  )

  const selectedNote = useMemo(() => {
    if (creatingNew) return undefined
    if (selectedKey) {
      const match = filtered.find((n) => memoryNoteKey(n) === selectedKey)
      if (match) return match
    }
    return filtered[0]
  }, [creatingNew, filtered, selectedKey])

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
    const nextNoteKey = memoryNoteKey(selectedNote)
    if (draftKeyRef.current !== nextNoteKey) {
      draftTokenRef.current += 1
      editRevisionRef.current += 1
    }
    draftKeyRef.current = nextNoteKey
    dirtyRef.current = false
    setDraft({
      targetFilename: selectedNote.filename,
      projectId: selectedNote.projectId,
      name: selectedNote.name,
      type: selectedNote.type,
      description: selectedNote.description,
      content: selectedNote.content,
    })
  }, [creatingNew, selectedNote])

  const startNewNote = () => {
    setSavedFlash(false)
    setError('')
    const defaultProjectId =
      scope === 'all' || scope === 'global' ? null : scope
    draftKeyRef.current = undefined
    draftTokenRef.current += 1
    dirtyRef.current = false
    editRevisionRef.current += 1
    setCreatingNew(true)
    setSelectedKey(undefined)
    setDraft({
      projectId: defaultProjectId,
      name: '',
      type: category === 'all' ? 'project' : category,
      description: '',
      content: '',
    })
  }

  const saveDraft = useCallback(async () => {
    if (!draft || saving) return
    const submittedToken = draftTokenRef.current
    const submittedRevision = editRevisionRef.current
    const submittedProjectId = draft.projectId
    const submittedTargetFilename = draft.targetFilename
    const submittedName = draft.name.trim()
    const submittedType = draft.type
    const submittedDescription = draft.description.trim()
    const submittedContent = draft.content
    const submittedScope = activeScopeRef.current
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
          projectId: submittedProjectId,
          ...(submittedTargetFilename
            ? { targetFilename: submittedTargetFilename }
            : {}),
        },
      )
      const priorKey = submittedTargetFilename
        ? memoryNoteKey({
            projectId: submittedProjectId,
            filename: submittedTargetFilename,
          })
        : undefined
      const nextKey = memoryNoteKey({
        projectId: submittedProjectId,
        filename: savedFilename,
      })
      const affectsActiveScope =
        activeScopeRef.current === submittedScope ||
        activeScopeRef.current === 'all' ||
        activeScopeRef.current === (submittedProjectId ?? 'global')
      if (affectsActiveScope) {
        setNotes((cur) => {
          const existing = cur.find((item) => {
            const key = memoryNoteKey(item)
            return (
              key === nextKey || (priorKey !== undefined && key === priorKey)
            )
          })
          const optimistic: MemoryNote = {
            ...(existing ?? { filePath: '' }),
            filename: savedFilename,
            projectId: submittedProjectId,
            name: submittedName,
            type: submittedType,
            description: submittedDescription,
            content: submittedContent,
            lastWriteAt: Date.now(),
          }
          return [
            optimistic,
            ...cur.filter((item) => {
              const key = memoryNoteKey(item)
              return key !== nextKey && key !== priorKey
            }),
          ]
        })
      }
      const stillSameDraftBeforeLoad = draftTokenRef.current === submittedToken
      const noNewerEditsBeforeLoad =
        stillSameDraftBeforeLoad &&
        editRevisionRef.current === submittedRevision
      if (stillSameDraftBeforeLoad) {
        draftKeyRef.current = nextKey
        if (noNewerEditsBeforeLoad) {
          dirtyRef.current = false
        }
        setCreatingNew(false)
        setSelectedKey(nextKey)
        setDraft((cur) =>
          cur && cur.projectId === submittedProjectId
            ? { ...cur, targetFilename: savedFilename }
            : cur,
        )
      }
      if (affectsActiveScope) {
        await loadScope(activeScopeRef.current)
      }
      const stillSameDraft = draftTokenRef.current === submittedToken
      const noNewerEdits =
        stillSameDraft && editRevisionRef.current === submittedRevision
      if (stillSameDraft) {
        draftKeyRef.current = nextKey
        if (noNewerEdits) {
          dirtyRef.current = false
        }
        setCreatingNew(false)
        setSelectedKey(nextKey)
        setDraft((cur) =>
          cur && cur.projectId === submittedProjectId
            ? { ...cur, targetFilename: savedFilename }
            : cur,
        )
      }
      if (noNewerEdits) {
        setSavedFlash(true)
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
        savedTimerRef.current = setTimeout(() => setSavedFlash(false), 1800)
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSaving(false)
    }
  }, [draft, loadScope, saving])

  const removeNote = async (note: MemoryNote) => {
    const submittedToken = draftTokenRef.current
    const submittedScope = activeScopeRef.current
    const deletingKey = memoryNoteKey(note)
    setError('')
    try {
      await deleteMemoryNote(note.filename, note.projectId)
      setNotes((cur) => cur.filter((n) => memoryNoteKey(n) !== deletingKey))
      setLintReports((cur) =>
        cur.filter((report) => memoryNoteKey(report.entry) !== deletingKey),
      )
      if (
        draftTokenRef.current === submittedToken &&
        draftKeyRef.current === deletingKey
      ) {
        draftKeyRef.current = undefined
        draftTokenRef.current += 1
        dirtyRef.current = false
        editRevisionRef.current += 1
        setSelectedKey(undefined)
        setDraft(undefined)
      }
      if (
        activeScopeRef.current === submittedScope ||
        activeScopeRef.current === 'all' ||
        activeScopeRef.current === (note.projectId ?? 'global')
      ) {
        await loadScope(activeScopeRef.current)
      }
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const lintIssues = useMemo(
    () => flattenMemoryLintIssues(lintReports),
    [lintReports],
  )

  const scopeOptions = useMemo(
    () => [
      { value: 'all', label: 'All projects' },
      { value: 'global', label: 'Global (~/.vela/memory)' },
      ...projects.map((p) => ({ value: p.id, label: projectName(p) })),
    ],
    [projects],
  )

  const targetScopeOptions = useMemo(
    () => [
      { value: '__global__', label: 'Global (~/.vela/memory)' },
      ...projects.map((p) => ({ value: p.id, label: projectName(p) })),
    ],
    [projects],
  )

  const canSave = Boolean(
    draft && draft.name.trim().length > 0 && draft.content.trim().length > 0,
  )

  return (
    <div className={styles.page}>
      <div className={styles.column}>
        <div className={styles.head}>
          <div>
            <h2 className={styles.headline}>Memory</h2>
            <p className={styles.sub}>
              Shared across Main session and every Thread in a project.
            </p>
          </div>
          <div className={styles.headControls}>
            <Select
              id="memory-scope-select"
              label="Memory scope"
              value={scope}
              options={scopeOptions}
              onChange={(next) => {
                activeScopeRef.current = next
                loadRequestIdRef.current += 1
                draftKeyRef.current = undefined
                draftTokenRef.current += 1
                dirtyRef.current = false
                editRevisionRef.current += 1
                setCreatingNew(false)
                setSelectedKey(undefined)
                setDraft(undefined)
                setScope(next)
              }}
            />
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={startNewNote}
            >
              <Plus size={14} aria-hidden="true" />
              New note
            </Button>
          </div>
        </div>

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
              placeholder="Search memories…"
              aria-label="Search memories"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className={styles.tabs} role="tablist" aria-label="Memory types">
            {CATEGORY_TABS.map((tab, index) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                tabIndex={category === tab.id ? 0 : -1}
                aria-selected={category === tab.id}
                className={styles.tab}
                onClick={() => setCategory(tab.id)}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
                    return
                  }
                  event.preventDefault()
                  const delta = event.key === 'ArrowRight' ? 1 : -1
                  const nextIndex =
                    (index + delta + CATEGORY_TABS.length) %
                    CATEGORY_TABS.length
                  const nextTab = CATEGORY_TABS[nextIndex]!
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
        </div>

        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}

        {lintIssues.length > 0 ? (
          <div className={styles.lintNote} role="status">
            <strong>Memory lint ({lintIssues.length})</strong>
            <ul className={styles.lintList}>
              {lintIssues.slice(0, 5).map((issue) => (
                <li key={issue.key}>
                  <code>{issue.name}</code>: {issue.message}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className={styles.grid}>
          <div className={styles.card}>
            <ul className={styles.noteList} aria-label="Memory notes">
              {loading && notes.length === 0 ? (
                <li className={styles.emptyRow}>Loading memory notes…</li>
              ) : filtered.length === 0 ? (
                <li className={styles.emptyRow}>No matching memory notes.</li>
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
                        onClick={() => {
                          setSavedFlash(false)
                          draftKeyRef.current = key
                          draftTokenRef.current += 1
                          dirtyRef.current = false
                          editRevisionRef.current += 1
                          setCreatingNew(false)
                          setSelectedKey(key)
                          setDraft({
                            targetFilename: note.filename,
                            projectId: note.projectId,
                            name: note.name,
                            type: note.type,
                            description: note.description,
                            content: note.content,
                          })
                        }}
                      >
                        <span className={styles.noteTitle}>{note.name}</span>
                        <span className={styles.noteMeta}>
                          {note.type} ·{' '}
                          {formatMemoryScopeLabel(note.projectId, projects)}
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
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  if (canSave) void saveDraft()
                }}
                onKeyDown={(event) => {
                  if (
                    (isMac ? event.metaKey : event.ctrlKey) &&
                    !event.altKey &&
                    !event.shiftKey &&
                    event.key.toLowerCase() === 's'
                  ) {
                    event.preventDefault()
                    if (canSave) void saveDraft()
                  }
                }}
              >
                <div className={styles.editorHead}>
                  <div>
                    <div className={styles.editorEyebrow}>
                      {draft.type} ·{' '}
                      {formatMemoryScopeLabel(draft.projectId, projects)}
                    </div>
                    <div className={styles.editorTitle}>
                      {draft.targetFilename ?? 'New memory note'}
                    </div>
                  </div>
                  <div className={styles.editorActions}>
                    {draft.targetFilename && selectedNote ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={saving}
                        onClick={(event) =>
                          setConfirmDelete({
                            note: selectedNote,
                            trigger: event.currentTarget,
                          })
                        }
                      >
                        Delete
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={!canSave || saving}
                      onClick={() => void saveDraft()}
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
                    onChange={(event) => {
                      markDirty()
                      setDraft((cur) =>
                        cur ? { ...cur, name: event.target.value } : undefined,
                      )
                    }}
                  />
                  <Select
                    label="Note type"
                    compact
                    value={draft.type}
                    options={NOTE_TYPE_OPTIONS}
                    onChange={(type) => {
                      markDirty()
                      setDraft((cur) => (cur ? { ...cur, type } : undefined))
                    }}
                  />
                  {!draft.targetFilename && projects.length > 0 ? (
                    <div className={styles.metaFull}>
                      <Select
                        label="Target scope"
                        compact
                        value={draft.projectId ?? '__global__'}
                        options={targetScopeOptions}
                        onChange={(value) => {
                          markDirty()
                          setDraft((cur) =>
                            cur
                              ? {
                                  ...cur,
                                  projectId:
                                    value === '__global__' ? null : value,
                                }
                              : undefined,
                          )
                        }}
                      />
                    </div>
                  ) : null}
                  <input
                    type="text"
                    className={`${styles.metaInput} ${styles.metaFull}`}
                    aria-label="Note description"
                    placeholder="Short one-line summary for MEMORY.md index"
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
                  className={`${styles.textarea} selectable`}
                  aria-label="Note content"
                  placeholder="Write durable facts, decisions, or preferences…"
                  value={draft.content}
                  onChange={(event) => {
                    markDirty()
                    setDraft((cur) =>
                      cur ? { ...cur, content: event.target.value } : undefined,
                    )
                  }}
                />
                <div className={styles.editorFoot}>
                  <span>
                    Stored in 0600 markdown file under{' '}
                    {draft.projectId
                      ? 'project memory directory'
                      : '~/.vela/memory'}
                    .
                  </span>
                </div>
              </form>
            ) : (
              <div className={styles.emptyRow}>
                Select a memory note to inspect or create a new note.
              </div>
            )}
          </div>
        </div>
      </div>

      {confirmDelete ? (
        <ConfirmDialog
          title="Delete memory note"
          description={`Delete “${confirmDelete.note.name}” (${confirmDelete.note.filename})?`}
          trigger={confirmDelete.trigger}
          onCancel={() => setConfirmDelete(undefined)}
          onConfirm={() => {
            const target = confirmDelete.note
            setConfirmDelete(undefined)
            void removeNote(target)
          }}
        />
      ) : null}
    </div>
  )
}
