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
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import { useSessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import { localFileDragProps } from '../components/file-drag.ts'
import { useI18n } from '../i18n.tsx'
import { formatByteSize } from '../inspector/files-helpers.ts'
import { inspectorTargetKey } from '../inspector/inspector-styles.ts'
import { vela } from '../vela.ts'

type DeliverableKind =
  | 'pdf'
  | 'spreadsheet'
  | 'presentation'
  | 'document'
  | 'archive'
  | 'media'
  | 'report'

export type DeliverableCandidate = {
  relPath: string
  name: string
  kind: DeliverableKind
}

const MAX_CARDS_PER_MESSAGE = 6
const EXISTENCE_TTL_MS = 20_000
const MAX_CACHE_ENTRIES = 128

const DELIVERABLE_EXT_KINDS: Readonly<Record<string, DeliverableKind>> = {
  pdf: 'pdf',
  xlsx: 'spreadsheet',
  xls: 'spreadsheet',
  ods: 'spreadsheet',
  csv: 'spreadsheet',
  tsv: 'spreadsheet',
  pptx: 'presentation',
  ppt: 'presentation',
  key: 'presentation',
  odp: 'presentation',
  docx: 'document',
  doc: 'document',
  rtf: 'document',
  epub: 'document',
  zip: 'archive',
  tar: 'archive',
  gz: 'archive',
  tgz: 'archive',
  '7z': 'archive',
  bz2: 'archive',
  xz: 'archive',
  mp4: 'media',
  mov: 'media',
  webm: 'media',
  mkv: 'media',
  mp3: 'media',
  wav: 'media',
  m4a: 'media',
  ogg: 'media',
  png: 'media',
  jpg: 'media',
  jpeg: 'media',
  webp: 'media',
  gif: 'media',
  svg: 'media',
}

const REPORT_EXTS = new Set(['html', 'htm', 'md', 'markdown', 'txt'])
const REPORT_DIR_RE =
  /(?:^|\/)(?:reports?|outputs?|exports?|dist|artifacts?|deliverables?|builds?)\//i
const REPORT_NAME_RE =
  /(?:report|summary|export|output|brief|audit|analysis|proposal|invoice|memo|changelog|release[-_ ]?notes|benchmark|metrics|results|deck|slides|digest)/i

const CODE_FENCE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g
const BACKTICK_PATH_RE = /`([^`\r\n]{2,260})`/g
const MD_LINK_PATH_RE = /\[[^\]]{1,120}\]\(([^)\r\n]{2,260})\)/g
const PLAIN_PATH_RE =
  /(?:^|[\s([{"'])((?:\.\/|\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:tar\.gz|pdf|xlsx|xls|ods|csv|tsv|pptx|ppt|key|odp|docx|doc|rtf|epub|zip|tgz|tar|7z|mp4|mov|webm|mp3|wav|m4a|png|jpe?g|webp|gif|svg|html?|markdown|md|txt))(?=$|[\s)\]}"'.,;:!?])/gim

function normalizeSlash(value: string): string {
  return value.replaceAll('\\', '/').replace(/\/+/g, '/').trim()
}

function stripDecorators(raw: string): string {
  let clean = raw.trim()
  if (
    (clean.startsWith('"') && clean.endsWith('"')) ||
    (clean.startsWith("'") && clean.endsWith("'"))
  ) {
    clean = clean.slice(1, -1).trim()
  }
  clean = clean.replace(/^file:\/\//i, '')
  clean = clean.replace(/[.,;:!?]+$/, '')
  // Strip trailing :line or :line:col references (e.g. report.pdf:12)
  clean = clean.replace(/:\d+(?::\d+)?$/, '')
  return clean.trim()
}

function basenameOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx >= 0 ? relPath.slice(idx + 1) : relPath
}

function extensionOf(relPath: string): string {
  const base = basenameOf(relPath).toLowerCase()
  if (base.endsWith('.tar.gz')) return 'gz'
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1)
}

/** Classifies a workspace-relative path as a user deliverable kind, or `null` if regular code/text. */
export function classifyDeliverableKind(
  relPath: string,
): DeliverableKind | null {
  const ext = extensionOf(relPath)
  if (!ext) return null
  const direct = DELIVERABLE_EXT_KINDS[ext]
  if (direct) return direct
  if (REPORT_EXTS.has(ext)) {
    const base = basenameOf(relPath)
    if (REPORT_DIR_RE.test(relPath) || REPORT_NAME_RE.test(base)) {
      return 'report'
    }
  }
  return null
}

function normalizeCandidateToRelative(
  raw: string,
  workspaceCwd?: string,
): string | null {
  const cleaned = stripDecorators(raw)
  if (!cleaned || cleaned.includes('\0') || /[\r\n]/.test(cleaned)) return null
  if (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned) ||
    cleaned.startsWith('mailto:')
  ) {
    return null
  }
  if (/^[A-Za-z]:[\\/]/.test(cleaned)) return null
  const norm = normalizeSlash(cleaned)
  if (!norm) return null

  let rel: string
  if (norm.startsWith('/')) {
    const cleanCwd = workspaceCwd
      ? normalizeSlash(workspaceCwd).replace(/\/+$/, '')
      : ''
    if (!cleanCwd || !norm.startsWith(`${cleanCwd}/`)) return null
    rel = norm.slice(cleanCwd.length + 1)
  } else {
    rel = norm.replace(/^\.\//, '')
  }

  if (!rel || rel.endsWith('/')) return null
  const segments = rel.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      return null
    }
  }
  return segments.join('/')
}

/** Extracts unique, workspace-relative deliverable file candidates mentioned in settled assistant prose. */
export function extractDeliverablePaths(
  text: string,
  workspaceCwd?: string,
): DeliverableCandidate[] {
  if (!text.trim()) return []
  const prose = text.replace(CODE_FENCE_RE, ' ')
  const rawMatches: Array<{ index: number; raw: string }> = []

  for (const regex of [BACKTICK_PATH_RE, MD_LINK_PATH_RE, PLAIN_PATH_RE]) {
    regex.lastIndex = 0
    let match = regex.exec(prose)
    while (match) {
      if (match[1]) rawMatches.push({ index: match.index, raw: match[1] })
      match = regex.exec(prose)
    }
  }
  rawMatches.sort((a, b) => a.index - b.index)

  const out: DeliverableCandidate[] = []
  const seen = new Set<string>()
  for (const { raw } of rawMatches) {
    const relPath = normalizeCandidateToRelative(raw, workspaceCwd)
    if (!relPath || seen.has(relPath)) continue
    const kind = classifyDeliverableKind(relPath)
    if (!kind) continue
    seen.add(relPath)
    out.push({
      relPath,
      name: basenameOf(relPath),
      kind,
    })
    if (out.length >= MAX_CARDS_PER_MESSAGE) break
  }
  return out
}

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
    () =>
      extractDeliverablePaths(text, cwd).filter(
        (item) => !existingArtifactPaths.has(item.relPath),
      ),
    [text, cwd, existingArtifactPaths],
  )

  const [verified, setVerified] = useState<VerifiedDeliverable[]>([])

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
    void vela.revealPath(`${cleanCwd}/${relPath}`).catch(() => {})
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
    </section>
  )
}
