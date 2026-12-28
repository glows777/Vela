/**
 * Lightweight Git status tracking, `@path` composer mention insertion, and
 * compact header meta formatting for the Herdr Workspace Inspector sidebar.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import type {
  WorkspaceFileStatusCode,
  WorkspaceGitStatus,
} from '../../shared/workspace-inspector.ts'
import { composerDraft } from '../components/composer-drafts.ts'
import { readyFile } from '../components/draft-files.ts'
import type { ImageAnnotateContextValue } from '../components/image-annotate-context.ts'
import type { TurnChangesContextValue } from '../components/turn-changes-context.ts'
import { getLocaleState } from '../i18n.tsx'
import type { DiffQuotePayload } from '../inspector/diff-quote.ts'
import { vela } from '../vela.ts'
import { type HerdrDrawerTab, pathBasename } from './view-helpers.ts'

/** Provides Herdr turn-changes inspector navigation, `@path` mentions, and annotated-image composer attachment. */
function useHerdrTurnContexts({
  address,
  cwd,
  canAttach,
  openDrawer,
  setViewMode,
  focusComposer,
}: {
  address: string
  cwd: string
  canAttach: boolean
  openDrawer: (tab: HerdrDrawerTab) => void
  setViewMode: (mode: 'chat' | 'terminal') => void
  focusComposer: () => void
}): {
  requestedChangePath: { path?: string; seq: number } | null
  requestedFilePath: { path: string; seq: number } | null
  onOpenWorkspaceFile: (relPath: string) => void
  turnChangesContext: TurnChangesContextValue
  imageAnnotateContext: ImageAnnotateContextValue
  handleMentionFile: (relPath: string) => void
  handleQuoteDiff: (quote: DiffQuotePayload) => void
} {
  const [requestedChangePath, setRequestedChangePath] = useState<{
    path?: string
    seq: number
  } | null>(null)
  const [requestedFilePath, setRequestedFilePath] = useState<{
    path: string
    seq: number
  } | null>(null)
  const onOpenChanges = useCallback(
    (relPath?: string) => {
      setRequestedChangePath((prev) => ({
        path: relPath,
        seq: (prev?.seq ?? 0) + 1,
      }))
      openDrawer('change')
    },
    [openDrawer],
  )
  const onOpenWorkspaceFile = useCallback(
    (relPath: string) => {
      setRequestedFilePath((prev) => ({
        path: relPath,
        seq: (prev?.seq ?? 0) + 1,
      }))
      openDrawer('files')
    },
    [openDrawer],
  )
  const turnChangesContext = useMemo<TurnChangesContextValue>(
    () => ({ cwd, onOpenChanges }),
    [cwd, onOpenChanges],
  )
  const onAttachAnnotatedImage = useCallback(
    (attachment: ComposerAttachment) => {
      composerDraft(`herdr:${address}`).add([readyFile(attachment)])
      setViewMode('chat')
      focusComposer()
    },
    [address, setViewMode, focusComposer],
  )
  const imageAnnotateContext = useMemo<ImageAnnotateContextValue>(
    () => (canAttach ? { onAttachAnnotatedImage } : {}),
    [canAttach, onAttachAnnotatedImage],
  )
  const handleMentionFile = useCallback(
    (relPath: string) => {
      appendHerdrFileMention(address, relPath)
      setViewMode('chat')
      focusComposer()
    },
    [address, setViewMode, focusComposer],
  )
  const handleQuoteDiff = useCallback(
    (quote: DiffQuotePayload) => {
      appendHerdrDiffQuote(address, quote.markdown)
      setViewMode('chat')
      focusComposer()
    },
    [address, setViewMode, focusComposer],
  )
  return {
    requestedChangePath,
    requestedFilePath,
    onOpenWorkspaceFile,
    turnChangesContext,
    imageAnnotateContext,
    handleMentionFile,
    handleQuoteDiff,
  }
}

/** Appends a formatted diff quote markdown block into the Herdr composer draft without clobbering existing text. */
export function appendHerdrDiffQuote(address: string, markdown: string): void {
  const trimmed = markdown.trim()
  if (!trimmed) return
  const draft = composerDraft(`herdr:${address}`)
  const existing = draft.text.trimEnd()
  draft.write(existing ? `${existing}\n\n${trimmed}\n\n` : `${trimmed}\n\n`)
}

/** Appends `@<relPath> ` into the Herdr composer draft without clobbering existing text. */
export function appendHerdrFileMention(address: string, relPath: string): void {
  const trimmed = relPath.trim()
  if (!trimmed) return
  const mention = `@${trimmed} `
  const draft = composerDraft(`herdr:${address}`)
  const existing = draft.text
  if (!existing) {
    draft.write(mention)
    return
  }
  const needsSpace = !/\s$/.test(existing)
  draft.write(needsSpace ? `${existing} ${mention}` : `${existing}${mention}`)
}

/**
 * Builds a deduplicated `relPath -> status` map for `FilesPanel` git indicators
 * and topbar dirty-file badge counts. Unstaged status wins over staged when a
 * file has both index and working-tree edits.
 */
export function buildWorkspaceGitStatusMap(
  status: WorkspaceGitStatus | null,
): ReadonlyMap<string, WorkspaceFileStatusCode> {
  const map = new Map<string, WorkspaceFileStatusCode>()
  if (!status?.isRepo) return map
  for (const file of status.files) {
    if (!map.has(file.path) || !file.staged) {
      map.set(file.path, file.status)
    }
  }
  return map
}

/** Formats the compact single-line meta summary shown beside the right drawer title. */
export function formatHerdrDrawerMeta(
  drawer: HerdrDrawerTab,
  gitStatus: WorkspaceGitStatus | null,
  cwd: string,
  fallbackBranch?: string,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  if (drawer === 'artifacts') {
    return ''
  }
  if (drawer === 'files') {
    return pathBasename(cwd)
  }
  const branch = gitStatus?.isRepo
    ? gitStatus.branch || fallbackBranch || ''
    : fallbackBranch || ''
  if (drawer === 'change') {
    const parts: string[] = []
    if (branch) parts.push(branch)
    if (
      gitStatus?.isRepo &&
      (gitStatus.totalAdditions > 0 || gitStatus.totalDeletions > 0)
    ) {
      parts.push(`+${gitStatus.totalAdditions} −${gitStatus.totalDeletions}`)
    }
    return parts.join(' · ')
  }
  const parts: string[] = []
  if (branch) parts.push(branch)
  if (gitStatus?.isRepo && gitStatus.ahead > 0) {
    parts.push(t('herdr.drawer.ahead', { count: gitStatus.ahead }))
  }
  return parts.join(' · ')
}

/**
 * Fetches lightweight `workspaceInspector.gitStatus` for the active Herdr terminal
 * on terminal change / `diffRevision` updates (gracefully ignoring non-repo or
 * offline errors) and merges live updates emitted by `ChangePanel`.
 */
export function useHerdrInspectorStatus(
  address: string,
  diffRevision: string,
  turnOptions: {
    cwd: string
    canAttach: boolean
    openDrawer: (tab: HerdrDrawerTab) => void
    setViewMode: (mode: 'chat' | 'terminal') => void
    focusComposer: () => void
  },
) {
  const turnContexts = useHerdrTurnContexts({ address, ...turnOptions })
  const [gitStatus, setGitStatus] = useState<WorkspaceGitStatus | null>(null)
  const [trackedAddress, setTrackedAddress] = useState(address)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const seqRef = useRef(0)
  const activeAddressRef = useRef(address)
  activeAddressRef.current = address

  if (trackedAddress !== address) {
    setTrackedAddress(address)
    setGitStatus(null)
    seqRef.current += 1
  }

  useEffect(() => {
    void diffRevision
    void refreshNonce
    const bridge = vela?.workspaceInspector
    if (!bridge?.gitStatus) return
    const seq = ++seqRef.current
    void bridge.gitStatus({ kind: 'herdr', address }).then(
      (result) => {
        if (seq !== seqRef.current || activeAddressRef.current !== address) {
          return
        }
        setGitStatus(result)
      },
      () => {
        // Ignore non-repo, disconnected, or transient inspection errors in background badge fetch.
      },
    )
  }, [address, diffRevision, refreshNonce])

  const handleStatusChange = useCallback(
    (expectedAddress: string, next: WorkspaceGitStatus) => {
      if (activeAddressRef.current !== expectedAddress) return
      seqRef.current += 1
      setGitStatus(next)
    },
    [],
  )

  const refreshStatus = useCallback(() => {
    setRefreshNonce((n) => n + 1)
  }, [])

  const gitStatusMap = useMemo(
    () => buildWorkspaceGitStatusMap(gitStatus),
    [gitStatus],
  )

  return {
    gitStatus,
    gitStatusMap,
    changedCount: gitStatusMap.size,
    handleStatusChange,
    refreshStatus,
    ...turnContexts,
  }
}
