/**
 * Lightweight Git status tracking, `@path` composer mention insertion, and
 * compact header meta formatting for the Herdr Workspace Inspector sidebar.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import type {
  WorkspaceFileStatusCode,
  WorkspaceGitStatus,
} from '../../shared/workspace-inspector.ts'
import { composerDraft } from '../components/composer-drafts.ts'
import { getLocaleState } from '../i18n.tsx'
import { vela } from '../vela.ts'
import { type HerdrDrawerTab, pathBasename } from './view-helpers.ts'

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
export function useHerdrInspectorStatus(address: string, diffRevision: string) {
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
  }
}
