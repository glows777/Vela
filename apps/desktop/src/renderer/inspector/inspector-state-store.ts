/**
 * In-memory per-scope LRU store (max 64 scopes) preserving ephemeral right-sidebar
 * and inner workspace-inspector state across Herdr tab switches and Project view/session
 * switches without persisting ephemeral UI state to `localStorage`.
 */

import { type RefObject, useCallback, useEffect, useRef } from 'react'

export const INSPECTOR_STATE_MAX_SCOPES = 64

export type InspectorHerdrDrawerTab =
  | 'artifacts'
  | 'change'
  | 'commit'
  | 'files'
export type InspectorHerdrViewMode = 'chat' | 'terminal'
type InspectorFileViewMode = 'preview' | 'code'
type InspectorChangeScope = 'working' | 'branch'

export interface HerdrTabState {
  drawer: InspectorHerdrDrawerTab | null
  maximized: boolean
  viewMode: InspectorHerdrViewMode
  selectedAddress: string | null
  lastSpaceTerminalAddress: string | null
}

export interface FilesPanelState {
  selectedPath?: string
  expandedDirs: string[]
  fileViewMode: InspectorFileViewMode
  dirtyOnly: boolean
  query: string
  treeScrollTop: number
  codeScrollTop: number
}

export interface ChangePanelState {
  selectedKey?: string
  scope: InspectorChangeScope
  listScrollTop: number
  diffScrollTop: number
}

export interface CommitPanelState {
  selectedSha?: string
  selectedFilePath?: string
  listScrollTop: number
  diffScrollTop: number
}

interface ScopedInspectorEntry {
  herdr?: HerdrTabState
  projectOpen?: boolean
  projectMaximized?: boolean
  files?: FilesPanelState
  change?: ChangePanelState
  commit?: CommitPanelState
}

const HERDR_SCOPE_PREFIX = 'herdr:'

const DEFAULT_FILES_STATE: FilesPanelState = {
  expandedDirs: [],
  fileViewMode: 'preview',
  dirtyOnly: false,
  query: '',
  treeScrollTop: 0,
  codeScrollTop: 0,
}

const DEFAULT_CHANGE_STATE: ChangePanelState = {
  scope: 'working',
  listScrollTop: 0,
  diffScrollTop: 0,
}

const DEFAULT_COMMIT_STATE: CommitPanelState = {
  listScrollTop: 0,
  diffScrollTop: 0,
}

const scopes = new Map<string, ScopedInspectorEntry>()

function normalizeScrollTop(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function upsertScope(
  scopeKey: string,
  update: (current: ScopedInspectorEntry) => ScopedInspectorEntry,
): void {
  if (!scopeKey) return
  const existing = scopes.get(scopeKey)
  if (existing) scopes.delete(scopeKey)
  scopes.set(scopeKey, update(existing ?? {}))
  while (scopes.size > INSPECTOR_STATE_MAX_SCOPES) {
    const oldest = scopes.keys().next().value
    if (oldest === undefined) break
    scopes.delete(oldest)
  }
}

export function herdrScopeKey(address: string): string {
  return `${HERDR_SCOPE_PREFIX}${address}`
}

export function touchInspectorScope(scopeKey: string): void {
  if (!scopeKey) return
  const existing = scopes.get(scopeKey)
  if (!existing) return
  scopes.delete(scopeKey)
  scopes.set(scopeKey, existing)
}

export function evictInspectorScope(scopeKey: string): boolean {
  if (!scopeKey) return false
  return scopes.delete(scopeKey)
}

/**
 * Safely prunes cached `herdr:<address>` entries absent from a connected, non-empty
 * Herdr snapshot. Skips pruning when disconnected or empty so transient startup/reload
 * states never wipe preserved tab state.
 */
export function pruneHerdrInspectorScopes(
  snapshot:
    | {
        connection: string
        terminals: readonly { address: string }[]
        machines?: readonly { name: string; state: string }[]
      }
    | undefined,
  keepAddresses?: readonly (string | undefined)[],
): number {
  if (snapshot?.connection !== 'connected' || snapshot.terminals.length === 0) {
    return 0
  }
  const live = new Set<string>()
  for (const terminal of snapshot.terminals) live.add(terminal.address)
  if (keepAddresses) {
    for (const address of keepAddresses) {
      if (address) live.add(address)
    }
  }
  const disconnectedMachines = new Set<string>()
  if (snapshot.machines) {
    for (const machine of snapshot.machines) {
      if (machine.name && machine.state !== 'connected') {
        disconnectedMachines.add(machine.name)
      }
    }
  }
  let removed = 0
  for (const key of Array.from(scopes.keys())) {
    if (!key.startsWith(HERDR_SCOPE_PREFIX)) continue
    const address = key.slice(HERDR_SCOPE_PREFIX.length)
    if (live.has(address)) continue
    const slash = address.indexOf('/')
    if (slash > 0 && disconnectedMachines.has(address.slice(0, slash))) {
      continue
    }
    scopes.delete(key)
    removed += 1
  }
  return removed
}

export function getHerdrTabState(scopeKey: string): HerdrTabState | undefined {
  const state = scopes.get(scopeKey)?.herdr
  return state ? { ...state } : undefined
}

export function setHerdrTabState(scopeKey: string, state: HerdrTabState): void {
  upsertScope(scopeKey, (entry) => ({
    ...entry,
    herdr: { ...state },
  }))
}

export function resolveInitialHerdrTabState(
  address: string,
  initialViewMode: InspectorHerdrViewMode,
  initialDrawer: InspectorHerdrDrawerTab | null,
): HerdrTabState & { autoFocus: boolean } {
  const saved = getHerdrTabState(herdrScopeKey(address))
  if (saved) {
    return { ...saved, autoFocus: false }
  }
  return {
    drawer: initialDrawer,
    maximized: false,
    viewMode: initialViewMode,
    selectedAddress: null,
    lastSpaceTerminalAddress: null,
    autoFocus: initialViewMode === 'terminal',
  }
}

export function getProjectInspectorOpen(scopeKey: string): boolean | undefined {
  return scopes.get(scopeKey)?.projectOpen
}

export function setProjectInspectorOpen(scopeKey: string, open: boolean): void {
  upsertScope(scopeKey, (entry) => ({
    ...entry,
    projectOpen: open,
    ...(open ? {} : { projectMaximized: false }),
  }))
}

export function getProjectInspectorMaximized(scopeKey: string): boolean {
  return scopes.get(scopeKey)?.projectMaximized ?? false
}

export function setProjectInspectorMaximized(
  scopeKey: string,
  maximized: boolean,
): void {
  upsertScope(scopeKey, (entry) => ({
    ...entry,
    projectMaximized: maximized,
  }))
}

export function getFilesPanelState(
  scopeKey: string,
): FilesPanelState | undefined {
  const state = scopes.get(scopeKey)?.files
  return state ? { ...state, expandedDirs: [...state.expandedDirs] } : undefined
}

export function resolveInitialFilesPanelState(
  scopeKey: string,
  initialPath?: string,
  initialAncestors?: readonly string[],
): FilesPanelState {
  const saved = getFilesPanelState(scopeKey)
  if (initialPath) {
    const expanded = new Set(saved?.expandedDirs ?? [])
    if (initialAncestors) {
      for (const dir of initialAncestors) expanded.add(dir)
    }
    const sameAsSaved = saved?.selectedPath === initialPath
    return {
      selectedPath: initialPath,
      expandedDirs: Array.from(expanded),
      fileViewMode: sameAsSaved
        ? (saved?.fileViewMode ?? 'preview')
        : 'preview',
      dirtyOnly: saved?.dirtyOnly ?? false,
      query: saved?.query ?? '',
      treeScrollTop: saved?.treeScrollTop ?? 0,
      codeScrollTop: sameAsSaved ? (saved?.codeScrollTop ?? 0) : 0,
    }
  }
  return saved ?? { ...DEFAULT_FILES_STATE, expandedDirs: [] }
}

export function patchFilesPanelState(
  scopeKey: string,
  patch: Partial<FilesPanelState>,
): void {
  upsertScope(scopeKey, (entry) => {
    const current = entry.files ?? DEFAULT_FILES_STATE
    return {
      ...entry,
      files: {
        ...current,
        ...patch,
        expandedDirs: patch.expandedDirs
          ? [...patch.expandedDirs]
          : [...current.expandedDirs],
        treeScrollTop: normalizeScrollTop(
          patch.treeScrollTop ?? current.treeScrollTop,
        ),
        codeScrollTop: normalizeScrollTop(
          patch.codeScrollTop ?? current.codeScrollTop,
        ),
      },
    }
  })
}

export function getChangePanelState(
  scopeKey: string,
): ChangePanelState | undefined {
  const state = scopes.get(scopeKey)?.change
  return state ? { ...state } : undefined
}

export function patchChangePanelState(
  scopeKey: string,
  patch: Partial<ChangePanelState>,
): void {
  upsertScope(scopeKey, (entry) => {
    const current = entry.change ?? DEFAULT_CHANGE_STATE
    return {
      ...entry,
      change: {
        ...current,
        ...patch,
        listScrollTop: normalizeScrollTop(
          patch.listScrollTop ?? current.listScrollTop,
        ),
        diffScrollTop: normalizeScrollTop(
          patch.diffScrollTop ?? current.diffScrollTop,
        ),
      },
    }
  })
}

export function getCommitPanelState(
  scopeKey: string,
): CommitPanelState | undefined {
  const state = scopes.get(scopeKey)?.commit
  return state ? { ...state } : undefined
}

export function patchCommitPanelState(
  scopeKey: string,
  patch: Partial<CommitPanelState>,
): void {
  upsertScope(scopeKey, (entry) => {
    const current = entry.commit ?? DEFAULT_COMMIT_STATE
    return {
      ...entry,
      commit: {
        ...current,
        ...patch,
        listScrollTop: normalizeScrollTop(
          patch.listScrollTop ?? current.listScrollTop,
        ),
        diffScrollTop: normalizeScrollTop(
          patch.diffScrollTop ?? current.diffScrollTop,
        ),
      },
    }
  })
}

/**
 * Restores `scrollTop` once per `(restoreKey, element)` after content finishes loading,
 * and records subsequent user scroll updates without fighting user scrolling.
 */
export function useScrollRestore({
  elementRef,
  restoreKey,
  ready,
  getSavedScrollTop,
  onSaveScrollTop,
}: {
  elementRef: RefObject<HTMLElement | null>
  restoreKey: string
  ready: boolean
  getSavedScrollTop: () => number
  onSaveScrollTop: (scrollTop: number) => void
}): () => void {
  const appliedKeyRef = useRef<string | null>(null)
  const appliedElRef = useRef<HTMLElement | null>(null)
  const getSavedRef = useRef(getSavedScrollTop)
  getSavedRef.current = getSavedScrollTop
  const onSaveRef = useRef(onSaveScrollTop)
  onSaveRef.current = onSaveScrollTop

  useEffect(() => {
    if (!ready) return
    const el = elementRef.current
    if (
      !el ||
      (appliedKeyRef.current === restoreKey && appliedElRef.current === el)
    ) {
      return
    }
    appliedKeyRef.current = restoreKey
    appliedElRef.current = el
    const saved = normalizeScrollTop(getSavedRef.current())
    if (el.scrollTop !== saved) {
      el.scrollTop = saved
    }
  }, [elementRef, restoreKey, ready])

  return useCallback(() => {
    const el = elementRef.current
    if (
      !el ||
      appliedKeyRef.current !== restoreKey ||
      appliedElRef.current !== el
    ) {
      return
    }
    onSaveRef.current(normalizeScrollTop(el.scrollTop))
  }, [elementRef, restoreKey])
}

export function getInspectorScopeKeysForTest(): string[] {
  return Array.from(scopes.keys())
}

export function resetInspectorStateStoreForTest(): void {
  scopes.clear()
}
