/**
 * Compact clickable Paper & Ink deliverable file cards rendered below settled
 * Herdr assistant replies when the assistant mentions workspace deliverables
 * (PDFs, spreadsheets, presentations, documents, archives, media, or generated reports).
 */

import {
  FileArchive,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  Presentation,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  classifyDeliverableKind,
  type DeliverableCandidate,
  type DeliverableKind,
  extractDeliverablePaths,
} from '../../shared/display-projection/artifact-deliverables.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import { useSessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import { localFileDragProps } from '../components/file-drag.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { formatByteSize } from '../inspector/files-helpers.ts'
import { inspectorTargetKey } from '../inspector/inspector-styles.ts'
import { vela } from '../vela.ts'

export { classifyDeliverableKind, extractDeliverablePaths }

const EXISTENCE_TTL_MS = 20_000
const MAX_CACHE_ENTRIES = 128

type CachedCheck = {
  exists: boolean
  size: number
  expiresAtMs: number
}

const existenceCache = new Map<string, CachedCheck>()

function readCachedCheck(key: string): CachedCheck | null {
  const hit = existenceCache.get(key)
  if (!hit) return null
  if (hit.expiresAtMs <= Date.now()) {
    existenceCache.delete(key)
    return null
  }
  return hit
}

function writeCachedCheck(key: string, exists: boolean, size: number): void {
  existenceCache.delete(key)
  existenceCache.set(key, {
    exists,
    size,
    expiresAtMs: Date.now() + EXISTENCE_TTL_MS,
  })
  while (existenceCache.size > MAX_CACHE_ENTRIES) {
    const oldest = existenceCache.keys().next().value
    if (oldest === undefined) break
    existenceCache.delete(oldest)
  }
}

function DeliverableIcon({ kind }: { kind: DeliverableKind }) {
  switch (kind) {
    case 'spreadsheet':
      return <FileSpreadsheet size={16} aria-hidden="true" />
    case 'presentation':
      return <Presentation size={16} aria-hidden="true" />
    case 'archive':
      return <FileArchive size={16} aria-hidden="true" />
    case 'media':
      return <Film size={16} aria-hidden="true" />
    case 'pdf':
    case 'document':
    case 'report':
      return <FileText size={16} aria-hidden="true" />
  }
}

function deliverableKindLabel(kind: DeliverableKind, t: TranslateFn): string {
  switch (kind) {
    case 'pdf':
      return t('herdr.fileCards.kind.pdf')
    case 'spreadsheet':
      return t('herdr.fileCards.kind.spreadsheet')
    case 'presentation':
      return t('herdr.fileCards.kind.presentation')
    case 'document':
      return t('herdr.fileCards.kind.document')
    case 'archive':
      return t('herdr.fileCards.kind.archive')
    case 'media':
      return t('herdr.fileCards.kind.media')
    case 'report':
      return t('herdr.fileCards.kind.report')
  }
}

export type HerdrFileCardsProps = {
  messageId: string
  mergedMessageIds?: readonly string[]
  text: string
  target: WorkspaceInspectorTarget
  cwd: string
  isLocal: boolean
  onOpenWorkspaceFile?: (relPath: string) => void
}

type VerifiedDeliverable = DeliverableCandidate & { size: number }

export async function revealDeliverableFile(options: {
  relPath: string
  fullPath: string
  cacheKey: string
  revealPath: (path: string) => Promise<void>
  fallbackMessage: string
}): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    await options.revealPath(options.fullPath)
    return { ok: true }
  } catch (cause) {
    existenceCache.delete(options.cacheKey)
    const detail = errorMessage(cause)
    return { ok: false, message: detail || options.fallbackMessage }
  }
}

export function HerdrFileCards({
  messageId,
  mergedMessageIds,
  text,
  target,
  cwd,
  isLocal,
  onOpenWorkspaceFile,
}: HerdrFileCardsProps) {
  const { t } = useI18n()
  const artifactsCtx = useSessionArtifactsContext()
  const targetKey = inspectorTargetKey(target)

  const existingArtifactPaths = useMemo(() => {
    const set = new Set<string>()
    for (const item of artifactsCtx?.workspaceArtifactsForMessage(
      messageId,
      mergedMessageIds,
    ) ?? []) {
      if (item.source.kind === 'workspace') set.add(item.source.path)
    }
    return set
  }, [artifactsCtx, messageId, mergedMessageIds])

  const candidates = useMemo(
    () => extractDeliverablePaths(text, cwd, existingArtifactPaths),
    [text, cwd, existingArtifactPaths],
  )

  const [verified, setVerified] = useState<VerifiedDeliverable[]>([])
  const [revealError, setRevealError] = useState<{
    scope: string
    relPath: string
    message: string
  } | null>(null)
  const revealScope = `${messageId}\0${targetKey}`
  const activeRevealError =
    revealError?.scope === revealScope ? revealError : null

  useEffect(() => {
    if (candidates.length === 0) {
      setVerified([])
      return
    }
    const readFile = vela?.workspaceInspector?.readFile
    if (typeof readFile !== 'function') {
      setVerified([])
      return
    }
    let cancelled = false
    const checkAll = async () => {
      const results = await Promise.all(
        candidates.map(async (item): Promise<VerifiedDeliverable | null> => {
          const cacheKey = `${targetKey}\0${item.relPath}`
          const cached = readCachedCheck(cacheKey)
          if (cached) {
            return cached.exists ? { ...item, size: cached.size } : null
          }
          try {
            const preview = await readFile(target, item.relPath)
            writeCachedCheck(cacheKey, true, preview.size)
            return { ...item, size: preview.size }
          } catch {
            writeCachedCheck(cacheKey, false, 0)
            return null
          }
        }),
      )
      if (!cancelled) {
        setVerified(
          results.filter(
            (entry): entry is VerifiedDeliverable => entry !== null,
          ),
        )
      }
    }
    void checkAll()
    return () => {
      cancelled = true
    }
  }, [candidates, target, targetKey])

  if (verified.length === 0) return null

  const cleanCwd = cwd.replace(/\/+$/, '')

  const handleOpen = (relPath: string) => {
    const matchingArtifact = artifactsCtx?.artifacts.find(
      (item) =>
        item.source.kind === 'workspace' && item.source.path === relPath,
    )
    if (matchingArtifact) {
      artifactsCtx?.openArtifact(matchingArtifact.id)
      return
    }
    onOpenWorkspaceFile?.(relPath)
  }

  const handleReveal = (relPath: string) => {
    if (!isLocal || !cleanCwd || typeof vela?.revealPath !== 'function') return
    setRevealError(null)
    void revealDeliverableFile({
      relPath,
      fullPath: `${cleanCwd}/${relPath}`,
      cacheKey: `${targetKey}\0${relPath}`,
      revealPath: (path) => vela.revealPath(path),
      fallbackMessage: t('herdr.fileCards.revealFailed'),
    }).then((result) => {
      if (!result.ok) {
        setRevealError({
          scope: revealScope,
          relPath,
          message: result.message,
        })
      }
    })
  }

  return (
    <section
      className="mt-2.5 flex flex-wrap gap-2"
      data-herdr-file-cards="true"
      aria-label={t('herdr.fileCards.sectionAria')}
    >
      {verified.map((item) => {
        const sizeText = item.size > 0 ? formatByteSize(item.size) : ''
        const meta = [deliverableKindLabel(item.kind, t), sizeText]
          .filter(Boolean)
          .join(' · ')
        const localFilePath =
          isLocal && cleanCwd ? `${cleanCwd}/${item.relPath}` : undefined
        return (
          <div
            key={item.relPath}
            data-herdr-file-card={item.relPath}
            data-deliverable-kind={item.kind}
            className="group/fcard flex max-w-[340px] min-w-[200px] items-stretch overflow-hidden rounded-[11px] border border-paper-edge bg-paper shadow-paper transition-[border-color] duration-micro ease-standard hover:border-border-strong"
          >
            <button
              type="button"
              onClick={() => handleOpen(item.relPath)}
              {...localFileDragProps(localFilePath)}
              aria-label={t('herdr.fileCards.openAria', { name: item.name })}
              title={item.relPath}
              className="flex min-w-0 flex-1 items-center gap-2.5 border-0 bg-transparent px-2.5 py-2 text-left cursor-default focus-visible:outline-[2px] focus-visible:outline-focus-ring focus-visible:outline-offset-[-2px]"
            >
              <span className="grid size-8 flex-none place-items-center rounded-[8px] border border-hairline bg-surface-subtle text-muted group-hover/fcard:text-teal transition-colors duration-micro ease-standard">
                <DeliverableIcon kind={item.kind} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[12.5px] font-medium leading-[1.3] text-ink">
                  {item.name}
                </span>
                <span className="truncate font-mono text-[11px] leading-[1.3] text-subtle tabular-nums">
                  {meta}
                </span>
              </span>
            </button>
            {isLocal && cleanCwd ? (
              <button
                type="button"
                onClick={() => handleReveal(item.relPath)}
                aria-label={t('herdr.fileCards.revealInFinder')}
                title={t('herdr.fileCards.revealInFinder')}
                className="grid w-8 flex-none place-items-center border-0 border-l border-hairline bg-transparent text-subtle hover:bg-menu-hover hover:text-ink transition-colors duration-micro ease-standard"
              >
                <FolderOpen size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        )
      })}
      {activeRevealError ? (
        <div
          role="alert"
          data-herdr-file-card-error={activeRevealError.relPath}
          className="w-full text-[11.5px] text-accent-ink"
        >
          {activeRevealError.message}
        </div>
      ) : null}
    </section>
  )
}
