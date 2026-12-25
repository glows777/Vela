/**
 * Hook managing inline `@` workspace file completions (via `workspaceInspector.searchFiles`,
 * debounced and fuzzy-filtered) and `$` Codex skill completions inside `<Composer />`.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import { vela } from '../vela.ts'
import {
  applyMentionReplacement,
  type ComposerSkillItem,
  detectActiveMention,
  filterMentionFiles,
  filterMentionSkills,
  type MentionOption,
  type MentionSigil,
  type MentionTrigger,
} from './mention-trigger.ts'

const FILE_CACHE_TTL_MS = 30_000
const MAX_CACHED_TARGETS = 16
const SEARCH_DEBOUNCE_MS = 110

type CachedFileIndex = {
  paths: string[]
  truncated: boolean
  expiresAt: number
}

const fileIndexCache = new Map<string, CachedFileIndex>()

function targetCacheKey(
  target: WorkspaceInspectorTarget | null | undefined,
): string {
  if (!target) return ''
  return target.kind === 'herdr'
    ? `herdr:${target.address}`
    : `session:${target.sessionId}`
}

function readCachedIndex(key: string): CachedFileIndex | null {
  if (!key) return null
  const hit = fileIndexCache.get(key)
  if (!hit) return null
  if (hit.expiresAt <= Date.now()) {
    fileIndexCache.delete(key)
    return null
  }
  return hit
}

function writeCachedIndex(key: string, entry: CachedFileIndex): void {
  if (!key) return
  fileIndexCache.delete(key)
  fileIndexCache.set(key, entry)
  while (fileIndexCache.size > MAX_CACHED_TARGETS) {
    const oldest = fileIndexCache.keys().next().value
    if (oldest === undefined) break
    fileIndexCache.delete(oldest)
  }
}

function mergeUniquePaths(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  const seen = new Set(existing)
  let changed = false
  for (const relPath of incoming) {
    if (relPath && !seen.has(relPath)) {
      seen.add(relPath)
      changed = true
    }
  }
  return changed ? [...seen] : [...existing]
}

function resolveInspectorApi() {
  return typeof window !== 'undefined' && window.vela?.workspaceInspector
    ? window.vela.workspaceInspector
    : vela?.workspaceInspector
}

export function useComposerMentions({
  draftKey,
  text,
  caret,
  composing,
  slashOpen,
  mentionTarget,
  mentionSkills,
}: {
  draftKey: string
  text: string
  caret: number
  composing: boolean
  slashOpen: boolean
  mentionTarget?: WorkspaceInspectorTarget | null
  mentionSkills?: readonly ComposerSkillItem[]
}) {
  const targetKey = targetCacheKey(mentionTarget)
  const hasFileTarget = Boolean(
    mentionTarget && typeof resolveInspectorApi()?.searchFiles === 'function',
  )
  const hasSkills = Boolean(mentionSkills && mentionSkills.length > 0)

  const [trackedScope, setTrackedScope] = useState(`${draftKey}\0${targetKey}`)
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [filePaths, setFilePaths] = useState<readonly string[]>(
    () => readCachedIndex(targetKey)?.paths ?? [],
  )
  const [loading, setLoading] = useState(false)
  const searchSeqRef = useRef(0)

  const nextScope = `${draftKey}\0${targetKey}`
  if (trackedScope !== nextScope) {
    setTrackedScope(nextScope)
    setDismissedKey(null)
    setActiveIndex(0)
    const cached = readCachedIndex(targetKey)
    setFilePaths(cached?.paths ?? [])
    setLoading(false)
    searchSeqRef.current += 1
  }

  const trigger: MentionTrigger | null = useMemo(() => {
    if (composing || slashOpen) return null
    return detectActiveMention(text, caret, {
      file: hasFileTarget,
      skill: hasSkills,
    })
  }, [composing, slashOpen, text, caret, hasFileTarget, hasSkills])

  const triggerKey = trigger
    ? `${trigger.sigil}:${trigger.start}:${trigger.query}`
    : null
  const dismissed = dismissedKey !== null && dismissedKey === triggerKey
  const activeTrigger = dismissed ? null : trigger

  // Debounced workspace file search for `@` triggers.
  useEffect(() => {
    if (activeTrigger?.sigil !== '@' || !mentionTarget) {
      setLoading(false)
      return
    }
    const inspector = resolveInspectorApi()
    if (typeof inspector?.searchFiles !== 'function') return

    const cached = readCachedIndex(targetKey)
    const trimmedQuery = activeTrigger.query.trim()
    // Reuse a complete (non-truncated) cached index with zero extra IPC.
    if (cached && !cached.truncated) {
      setFilePaths(cached.paths)
      setLoading(false)
      return
    }
    if (cached && trimmedQuery === '') {
      setFilePaths(cached.paths)
      setLoading(false)
      return
    }

    const seq = ++searchSeqRef.current
    setLoading(true)
    const timer = setTimeout(
      () => {
        void inspector
          .searchFiles(mentionTarget, trimmedQuery)
          .then((res) => {
            if (seq !== searchSeqRef.current) return
            const fetched = (res.entries ?? [])
              .filter((entry) => entry.kind === 'file')
              .map((entry) => entry.path)
            if (trimmedQuery === '') {
              writeCachedIndex(targetKey, {
                paths: fetched,
                truncated: Boolean(res.truncated),
                expiresAt: Date.now() + FILE_CACHE_TTL_MS,
              })
              setFilePaths(fetched)
            } else {
              setFilePaths((prev) => mergeUniquePaths(prev, fetched))
            }
            setLoading(false)
          })
          .catch(() => {
            if (seq === searchSeqRef.current) setLoading(false)
          })
      },
      trimmedQuery === '' ? 50 : SEARCH_DEBOUNCE_MS,
    )

    return () => {
      clearTimeout(timer)
    }
  }, [activeTrigger, mentionTarget, targetKey])

  const items = useMemo<readonly MentionOption[]>(() => {
    if (!activeTrigger) return []
    if (activeTrigger.sigil === '@') {
      return filterMentionFiles(filePaths, activeTrigger.query)
    }
    return filterMentionSkills(mentionSkills ?? [], activeTrigger.query)
  }, [activeTrigger, filePaths, mentionSkills])

  const open = Boolean(
    activeTrigger &&
      (items.length > 0 || (activeTrigger.sigil === '@' && loading)),
  )
  const interactive = Boolean(activeTrigger && items.length > 0)

  useEffect(() => {
    if (triggerKey !== null || items.length >= 0) {
      setActiveIndex(0)
    }
  }, [triggerKey, items.length])

  const dismiss = () => {
    if (triggerKey !== null) setDismissedKey(triggerKey)
  }

  const move = (delta: 1 | -1) => {
    if (items.length === 0) return
    setActiveIndex((idx) => (idx + delta + items.length) % items.length)
  }

  const pickOption = (
    option: MentionOption,
  ): { text: string; caret: number } | null => {
    if (!activeTrigger) return null
    setDismissedKey(null)
    return applyMentionReplacement(text, activeTrigger, option.value)
  }

  const pickActive = (): { text: string; caret: number } | null => {
    if (!interactive) return null
    const picked = items[Math.min(activeIndex, items.length - 1)]
    return picked ? pickOption(picked) : null
  }

  return {
    open,
    interactive,
    loading: Boolean(activeTrigger?.sigil === '@' && loading),
    sigil: (activeTrigger?.sigil ?? '@') as MentionSigil,
    items,
    activeIndex: items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0,
    setActiveIndex,
    dismiss,
    move,
    pickOption,
    pickActive,
  }
}
