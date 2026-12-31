/**
 * Claude-style standalone tactile Paper & Ink Artifact card (Approved v3 Style A).
 * Bounded `max-width: 408px`, left `56px` quiet tinted icon slab, crisp title &
 * concise human subtitle (`Interactive · Click to view` / `· Open` live dot).
 * Strictly no Settings-style grouped lists, no `›` chevrons, no full-row green wash.
 */

import {
  AppWindow,
  Code2,
  FileArchive,
  FileSpreadsheet,
  FileText,
  GitBranch,
  Image as ImageIcon,
  Presentation,
  Shapes,
} from 'lucide-react'
import type { ArtifactKind } from '../../shared/artifacts.ts'
import { localFileDragProps } from '../components/file-drag.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useSessionArtifactsContext } from './artifact-context.tsx'
import {
  localizeArtifactKindLabel,
  type SessionArtifactItem,
} from './artifact-types.ts'

export function ArtifactKindIcon({
  kind,
  size = 18,
  className,
}: {
  kind: ArtifactKind
  size?: number
  className?: string
}) {
  switch (kind) {
    case 'html':
    case 'open-artifacts':
    case 'mcp-app':
      return <AppWindow size={size} className={className} aria-hidden="true" />
    case 'svg':
      return <Shapes size={size} className={className} aria-hidden="true" />
    case 'mermaid':
      return <GitBranch size={size} className={className} aria-hidden="true" />
    case 'image':
      return <ImageIcon size={size} className={className} aria-hidden="true" />
    case 'jsx':
      return <Code2 size={size} className={className} aria-hidden="true" />
    case 'spreadsheet':
      return (
        <FileSpreadsheet size={size} className={className} aria-hidden="true" />
      )
    case 'presentation':
      return (
        <Presentation size={size} className={className} aria-hidden="true" />
      )
    case 'archive':
      return (
        <FileArchive size={size} className={className} aria-hidden="true" />
      )
    case 'markdown':
    case 'document':
    case 'pdf':
      return <FileText size={size} className={className} aria-hidden="true" />
  }
}

export type ArtifactCardProps = {
  artifact: SessionArtifactItem
  isOpen?: boolean
  onOpen: () => void
  className?: string
  dataSource?: unknown
  localDragPath?: string
}

export function ArtifactCard({
  artifact,
  isOpen = false,
  onOpen,
  className,
  dataSource,
  localDragPath,
}: ArtifactCardProps) {
  const { t } = useI18n()
  return (
    <button
      type="button"
      data-artifact-card={artifact.id}
      data-artifact-kind={artifact.kind}
      data-artifact-open={isOpen ? 'true' : undefined}
      data-source={typeof dataSource === 'string' ? dataSource : undefined}
      {...localFileDragProps(localDragPath)}
      aria-pressed={isOpen}
      onClick={onOpen}
      className={cn(
        'group/acard relative flex w-full max-w-[408px] min-h-[64px] items-stretch overflow-hidden rounded-[14px] border bg-paper p-0 text-left shadow-paper select-none cursor-default',
        'transition-[border-color,box-shadow,transform] duration-micro ease-standard active:scale-[0.99] motion-reduce:transition-none motion-reduce:active:scale-100',
        'focus-visible:outline-[2px] focus-visible:outline-focus-ring focus-visible:outline-offset-[2px]',
        isOpen
          ? 'border-border-strong ring-1 ring-focus-ring'
          : 'border-paper-edge hover:border-border-strong',
        className,
      )}
    >
      <span
        className={cn(
          'grid w-[56px] flex-none place-items-center border-r border-hairline bg-surface-subtle transition-colors duration-micro ease-standard',
          isOpen ? 'text-teal' : 'text-muted group-hover/acard:text-teal',
        )}
        aria-hidden="true"
      >
        <ArtifactKindIcon kind={artifact.kind} size={20} />
      </span>

      <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 px-3.5 py-2.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[13.5px] font-semibold leading-[1.3] tracking-[-0.01em] text-ink">
            {artifact.title}
          </span>
          {artifact.versionCount > 1 ? (
            <span
              className="inline-flex flex-none items-center rounded-[var(--vela-radius-pill)] bg-fill-quiet px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-muted tabular-nums"
              data-artifact-version={`v${artifact.version}`}
            >
              v{artifact.version}
            </span>
          ) : null}
        </span>

        <span className="flex min-w-0 items-center gap-1.5 text-[12px] leading-[1.35] text-muted">
          <span className="truncate">
            {localizeArtifactKindLabel(artifact.kind, t)}
          </span>
          <span className="flex-none text-subtle" aria-hidden="true">
            ·
          </span>
          {isOpen ? (
            <span className="inline-flex flex-none items-center gap-1.5 font-medium text-ink">
              <span
                className="size-1.5 flex-none rounded-[var(--vela-radius-round)] bg-live-dot"
                aria-hidden="true"
              />
              <span>{t('artifacts.card.open')}</span>
            </span>
          ) : (
            <span className="flex-none text-subtle group-hover/acard:text-muted">
              {t('artifacts.card.clickToView')}
            </span>
          )}
        </span>
      </span>
    </button>
  )
}

/**
 * Renders horizontal-wrapping Claude-style standalone cards for workspace deliverables
 * created or edited in an assistant turn (placed below the turn body, outside collapsed rollups).
 */
export function MessageArtifactCards({
  messageId,
  mergedMessageIds,
}: {
  messageId: string
  mergedMessageIds?: readonly string[]
}) {
  const { t } = useI18n()
  const ctx = useSessionArtifactsContext()
  if (!ctx) return null
  const items = ctx.workspaceArtifactsForMessage(messageId, mergedMessageIds)
  if (items.length === 0) return null

  const cleanCwd = ctx.workspaceCwd?.replace(/\/+$/, '') ?? ''
  const resolveLocalPath = (item: SessionArtifactItem): string | undefined => {
    if (!ctx.isLocalWorkspace) return undefined
    if (item.source.kind === 'project-library') {
      return item.source.revealPath
    }
    if (item.source.kind !== 'workspace') {
      return undefined
    }
    if (item.source.revealPath) return item.source.revealPath
    const raw = item.source.path
    if (raw.startsWith('/')) return raw
    return cleanCwd ? `${cleanCwd}/${raw}` : undefined
  }

  return (
    <section
      className="flex flex-wrap gap-2.5 my-2.5"
      data-artifact-card-row="true"
      aria-label={t('artifacts.switcher.sessionAria')}
    >
      {items.map((item) => (
        <ArtifactCard
          key={item.id}
          artifact={item}
          isOpen={ctx.panelOpen && ctx.activeArtifactId === item.id}
          localDragPath={resolveLocalPath(item)}
          onOpen={() => ctx.openArtifact(item.id)}
          className={
            items.length > 1 ? 'min-w-[260px] flex-1 basis-[280px]' : undefined
          }
        />
      ))}
    </section>
  )
}
