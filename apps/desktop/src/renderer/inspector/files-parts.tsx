import {
  ChevronDown,
  ChevronRight,
  File as FileIcon,
  Folder,
  FolderOpen,
} from 'lucide-react'
import type { RefObject } from 'react'
import type {
  WorkspaceFileEntry,
  WorkspaceFilePreview,
  WorkspaceFileStatusCode,
} from '../../shared/workspace-inspector.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import {
  dirHasDirtyDescendant,
  type HighlightedLine,
  type HighlightedSpan,
} from './files-helpers.ts'
import {
  inspectorStatusBadgeClass,
  SYNTAX_TOKEN_CLASS,
  splitRelPath,
  inspectorStyles as styles,
} from './inspector-styles.ts'

export function CodeLineSpans({
  spans,
  emptyFallback = ' ',
}: {
  spans: readonly HighlightedSpan[]
  emptyFallback?: string
}) {
  if (spans.length === 0) return emptyFallback
  return spans.map((span) =>
    span.kind === 'plain' ? (
      <span key={span.key}>{span.text}</span>
    ) : (
      <span key={span.key} className={SYNTAX_TOKEN_CLASS[span.kind]}>
        {span.text}
      </span>
    ),
  )
}

export function FlatFileRow({
  path,
  kind,
  active,
  statusCode,
  onClick,
}: {
  path: string
  kind: 'dir' | 'file'
  active: boolean
  statusCode?: WorkspaceFileStatusCode
  onClick: () => void
}) {
  const { t } = useI18n()
  const { name, dir } = splitRelPath(path)
  return (
    <li className={cn(styles.row, active && styles.rowActive)}>
      <button
        type="button"
        className={styles.rowBtn}
        aria-pressed={active}
        title={path}
        onClick={onClick}
      >
        {kind === 'dir' ? (
          <Folder
            size={12}
            className="flex-none text-muted"
            aria-hidden="true"
          />
        ) : (
          <FileIcon
            size={12}
            className="flex-none text-subtle"
            aria-hidden="true"
          />
        )}
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span className={styles.fileName}>{name}</span>
          {dir ? <span className={styles.fileDir}>{dir}</span> : null}
        </span>
        {statusCode ? (
          <span
            className={inspectorStatusBadgeClass(statusCode)}
            title={t('inspector.files.gitStatusTitle', { status: statusCode })}
          >
            {statusCode}
          </span>
        ) : null}
      </button>
    </li>
  )
}

export function FilesCodePreview({
  preview,
  lines,
  scrollRef,
  onScroll,
}: {
  preview: WorkspaceFilePreview
  lines: readonly HighlightedLine[]
  scrollRef: RefObject<HTMLDivElement | null>
  onScroll: () => void
}) {
  const { t } = useI18n()
  return (
    <>
      {preview.truncated ? (
        <div className={styles.statusBanner} role="status">
          {t('inspector.files.fileTruncated', { count: preview.lineCount })}
        </div>
      ) : null}
      <div ref={scrollRef} onScroll={onScroll} className={styles.codeScroll}>
        <table
          className={styles.codeTable}
          aria-label={t('inspector.files.sourceCodeAria', {
            path: preview.path,
          })}
        >
          <tbody>
            {lines.map((line) => (
              <tr key={line.lineNumber}>
                <td className={styles.gutter} aria-hidden="true">
                  {line.lineNumber}
                </td>
                <td className={styles.codeCell}>
                  <CodeLineSpans spans={line.spans} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}

export function FilesTreeBranch({
  dir,
  depth,
  dirEntries,
  dirErrors,
  loadingDirs,
  expandedDirs,
  selectedPath,
  gitStatusMap,
  onToggleDir,
  onSelectFile,
}: {
  dir: string
  depth: number
  dirEntries: Record<string, WorkspaceFileEntry[]>
  dirErrors: Record<string, string>
  loadingDirs: ReadonlySet<string>
  expandedDirs: ReadonlySet<string>
  selectedPath?: string
  gitStatusMap?: ReadonlyMap<string, WorkspaceFileStatusCode>
  onToggleDir: (dirPath: string) => void
  onSelectFile: (filePath: string) => void
}) {
  const { t } = useI18n()
  const entries = dirEntries[dir]
  const error = dirErrors[dir]
  if (error) {
    return (
      <div className={styles.alert} role="alert">
        <span>{error}</span>
      </div>
    )
  }
  if (!entries) {
    return loadingDirs.has(dir) ? (
      <div
        className="px-3 py-1.5 text-[11px] text-subtle"
        style={{ paddingLeft: `${12 + depth * 14}px` }}
        role="status"
      >
        {t('common.status.loading')}
      </div>
    ) : null
  }
  if (entries.length === 0 && depth === 0) {
    return (
      <div className={styles.emptyState}>
        {t('inspector.files.emptyWorkspace')}
      </div>
    )
  }
  return (
    <ul
      className="m-0 list-none p-0"
      aria-label={
        depth === 0 ? t('inspector.files.workspaceFilesAria') : undefined
      }
    >
      {entries.map((entry) => {
        if (entry.kind === 'dir') {
          const expanded = expandedDirs.has(entry.path)
          const hasDirty = dirHasDirtyDescendant(entry.path, gitStatusMap)
          return (
            <li key={entry.path}>
              <div className={styles.row}>
                <button
                  type="button"
                  className={styles.rowBtn}
                  style={{ paddingLeft: `${8 + depth * 14}px` }}
                  aria-expanded={expanded}
                  title={entry.path}
                  onClick={() => onToggleDir(entry.path)}
                >
                  {expanded ? (
                    <ChevronDown
                      size={12}
                      className="flex-none text-subtle"
                      aria-hidden="true"
                    />
                  ) : (
                    <ChevronRight
                      size={12}
                      className="flex-none text-subtle"
                      aria-hidden="true"
                    />
                  )}
                  {expanded ? (
                    <FolderOpen
                      size={13}
                      className="flex-none text-teal"
                      aria-hidden="true"
                    />
                  ) : (
                    <Folder
                      size={13}
                      className="flex-none text-muted"
                      aria-hidden="true"
                    />
                  )}
                  <span className={styles.fileName}>{entry.name}</span>
                  {hasDirty ? (
                    <span
                      className="ml-auto size-1.5 flex-none rounded-[var(--vela-radius-round)] bg-live-dot"
                      title={t('inspector.files.containsModified')}
                    />
                  ) : null}
                </button>
              </div>
              {expanded ? (
                <FilesTreeBranch
                  dir={entry.path}
                  depth={depth + 1}
                  dirEntries={dirEntries}
                  dirErrors={dirErrors}
                  loadingDirs={loadingDirs}
                  expandedDirs={expandedDirs}
                  selectedPath={selectedPath}
                  gitStatusMap={gitStatusMap}
                  onToggleDir={onToggleDir}
                  onSelectFile={onSelectFile}
                />
              ) : null}
            </li>
          )
        }

        const active = entry.path === selectedPath
        const statusCode = gitStatusMap?.get(entry.path)
        return (
          <li
            key={entry.path}
            className={cn(styles.row, active && styles.rowActive)}
          >
            <button
              type="button"
              className={styles.rowBtn}
              style={{ paddingLeft: `${22 + depth * 14}px` }}
              aria-pressed={active}
              title={entry.path}
              onClick={() => onSelectFile(entry.path)}
            >
              <FileIcon
                size={12}
                className="flex-none text-subtle"
                aria-hidden="true"
              />
              <span className={cn(styles.fileName, 'flex-1')}>
                {entry.name}
              </span>
              {statusCode ? (
                <span
                  className={inspectorStatusBadgeClass(statusCode)}
                  title={t('inspector.files.gitStatusTitle', {
                    status: statusCode,
                  })}
                >
                  {statusCode}
                </span>
              ) : null}
            </button>
          </li>
        )
      })}
    </ul>
  )
}
