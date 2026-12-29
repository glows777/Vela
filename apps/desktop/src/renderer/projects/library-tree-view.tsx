/**
 * Extracted Library tree-table rows, 2-column grid view, and `New folder` dialog
 * for `OverviewLibraryTab` (keeps every module cleanly under 800 lines).
 */

import { ChevronRight, FileText, Folder, MoreHorizontal } from 'lucide-react'
import { Fragment, type RefObject, useEffect, useState } from 'react'
import {
  LIBRARY_ARTIFACTS_DIR,
  type LibraryNode,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import { Field, Input } from '../components/field.tsx'
import { localFileDragProps } from '../components/file-drag.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { Dialog, DialogContent, useDialogPresence } from '../ui/dialog.tsx'
import {
  ProjectFormDialogFooter,
  useProjectDialogAsync,
} from './project-dialog-footer.tsx'
import { projectStyles } from './project-styles.ts'
import { projectsE3Styles as styles } from './projects-e3-styles.ts'
import {
  createProjectLibraryFolder,
  formatLibraryBytes,
  formatShortTimestamp,
} from './projects-resources-actions.ts'

export function isLibraryFolder(node: LibraryNode): boolean {
  return node.kind === 'directory' || node.kind === 'linked_folder'
}

export function resolveLibraryRevealPath(
  rootPath: string | undefined,
  node: LibraryNode,
  linkedHostById?: ReadonlyMap<string, string>,
): string | null {
  if (node.linkedHostPath) return node.linkedHostPath
  if (node.path.startsWith('@linked/')) {
    if (!node.linkedFolderId || !linkedHostById) return null
    const hostRoot = linkedHostById.get(node.linkedFolderId)
    if (!hostRoot) return null
    const prefix = `@linked/${node.linkedFolderId}/`
    if (!node.path.startsWith(prefix)) return null
    const rel = node.path.slice(prefix.length)
    if (!rel) return null
    return `${hostRoot.replace(/\/+$/, '')}/${rel}`
  }
  if (!rootPath) return null
  return `${rootPath.replace(/\/+$/, '')}/${node.path}`
}

export function buildLinkedHostPathMap(
  nodes: readonly LibraryNode[],
): Map<string, string> {
  const map = new Map<string, string>()
  for (const node of nodes) {
    if (
      node.kind === 'linked_folder' &&
      node.linkedFolderId &&
      node.linkedHostPath &&
      !node.broken
    ) {
      map.set(node.linkedFolderId, node.linkedHostPath)
    }
  }
  return map
}

export function NewLibraryFolderDialog({
  open,
  projectSlug,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  projectSlug: string
  onOpenChange: (open: boolean) => void
  onCreated: () => void
}) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const action = useProjectDialogAsync()

  useEffect(() => {
    if (!open) return
    setName('')
    action.reset()
  }, [open, action.reset])

  const submit = async () => {
    const clean = name.trim()
    if (!clean || action.pending) return
    const created = await action.run(() =>
      createProjectLibraryFolder(projectSlug, clean),
    )
    if (created) {
      onOpenChange(false)
      onCreated()
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('projects.v2.library.newFolderTitle')}
        description={t('projects.v2.library.newFolderDesc')}
      >
        <form
          className="flex flex-col gap-3.5"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <Field
            label={t('projects.v2.library.newFolderLabel')}
            htmlFor="lib-new-folder-name"
          >
            <Input
              id="lib-new-folder-name"
              value={name}
              autoFocus
              placeholder={t('projects.v2.library.newFolderPlaceholder')}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <ProjectFormDialogFooter
            error={action.error}
            pending={action.pending}
            submitDisabled={!name.trim()}
            submitLabel={t('projects.v2.library.newFolderCreate')}
            submitDataAttr={{ 'data-library-new-folder-submit': 'true' }}
          />
        </form>
      </DialogContent>
    </Dialog>
  )
}

function LibraryRowMenu({
  open,
  node,
  folder,
  isOpen,
  revealPath,
  canRemove,
  onClose,
  onToggleFolder,
  onPreviewFile,
  onOpenThread,
  onRevealNode,
  onRemoveNode,
}: {
  open: boolean
  node: LibraryNode
  folder: boolean
  isOpen: boolean
  revealPath: string | null
  canRemove: boolean
  onClose: () => void
  onToggleFolder: (path: string) => void
  onPreviewFile: (node: LibraryNode) => void
  onOpenThread: (threadId: string) => void
  onRevealNode: (node: LibraryNode) => void
  onRemoveNode: (node: LibraryNode) => void
}) {
  const { t } = useI18n()
  const { present, contentRef } = useDialogPresence(open, 105)
  if (!present) return null

  return (
    <div
      ref={contentRef}
      role="menu"
      data-overlay-layer="popover"
      data-state={open ? 'open' : 'closed'}
      aria-hidden={!open || undefined}
      inert={!open}
      className={cn(
        'vela-dropdown origin-top-right',
        projectStyles.dropdownMenu,
        'min-w-[172px]',
      )}
      data-library-row-popover={node.path}
    >
      <button
        type="button"
        role="menuitem"
        className={projectStyles.dropdownItem}
        onClick={() => {
          onClose()
          if (folder) onToggleFolder(node.path)
          else onPreviewFile(node)
        }}
      >
        <span>
          {folder
            ? isOpen
              ? t('projects.v2.library.collapseFolder')
              : t('projects.v2.library.expandFolder')
            : t('projects.v2.library.preview')}
        </span>
      </button>
      {node.sourceThreadId ? (
        <button
          type="button"
          role="menuitem"
          className={projectStyles.dropdownItem}
          data-library-menu-open-thread={node.sourceThreadId}
          onClick={() => {
            onClose()
            onOpenThread(node.sourceThreadId!)
          }}
        >
          <span>{t('projects.v2.library.openSourceThread')}</span>
        </button>
      ) : null}
      {revealPath ? (
        <button
          type="button"
          role="menuitem"
          className={projectStyles.dropdownItem}
          onClick={() => onRevealNode(node)}
        >
          <span>{t('projects.v2.library.revealInFinder')}</span>
        </button>
      ) : null}
      {canRemove ? (
        <>
          <hr className={projectStyles.dropdownSep} />
          <button
            type="button"
            role="menuitem"
            className={cn(projectStyles.dropdownItem, 'text-accent-ink')}
            data-library-menu-remove={node.path}
            onClick={() => onRemoveNode(node)}
          >
            <span>
              {node.kind === 'linked_folder'
                ? t('projects.v2.library.unlink')
                : t('projects.v2.library.remove')}
            </span>
          </button>
        </>
      ) : null}
    </div>
  )
}

export function LibraryTreeRows({
  nodes,
  depth = 0,
  rootPath,
  linkedHostById,
  isRemote = false,
  threads,
  expandedPaths,
  rowMenuPath,
  rowMenuRef,
  onToggleFolder,
  onPreviewFile,
  onToggleRowMenu,
  onOpenThread,
  onRevealNode,
  onRemoveNode,
}: {
  nodes: readonly LibraryNode[]
  depth?: number
  rootPath?: string
  linkedHostById?: ReadonlyMap<string, string>
  isRemote?: boolean
  threads: readonly ProjectThreadRef[]
  expandedPaths: Readonly<Record<string, boolean>>
  rowMenuPath: string | null
  rowMenuRef: RefObject<HTMLDivElement | null>
  onToggleFolder: (path: string) => void
  onPreviewFile: (node: LibraryNode) => void
  onToggleRowMenu: (path: string | null) => void
  onOpenThread: (threadId: string) => void
  onRevealNode: (node: LibraryNode) => void
  onRemoveNode: (node: LibraryNode) => void
}) {
  const { locale, t } = useI18n()
  const resolvedLinkedMap =
    linkedHostById ?? (depth === 0 ? buildLinkedHostPathMap(nodes) : undefined)

  return (
    <>
      {nodes.map((node) => {
        const folder = isLibraryFolder(node)
        const isOpen = Boolean(expandedPaths[node.path])
        const menuOpen = rowMenuPath === node.path
        const isArtifactsRoot =
          node.kind === 'directory' && node.path === LIBRARY_ARTIFACTS_DIR
        const isLinkedEntry =
          node.kind === 'linked_folder' || node.path.startsWith('@linked')
        const canRemove =
          !isArtifactsRoot &&
          !(isRemote && isLinkedEntry) &&
          (!node.readOnly || node.kind === 'linked_folder')
        const revealPath = isRemote
          ? null
          : resolveLibraryRevealPath(rootPath, node, resolvedLinkedMap)
        const dragFilePath =
          !isRemote && !folder && !node.broken ? revealPath : null
        const srcThread = node.sourceThreadId
          ? threads.find((item) => item.id === node.sourceThreadId)
          : undefined
        const rowTitle =
          node.brokenReason ||
          node.linkedHostPath ||
          (srcThread
            ? t('projects.v2.library.generatedBy', { thread: srcThread.title })
            : node.name)

        return (
          <Fragment key={node.path}>
            <div
              className={styles.libRow}
              data-library-row={node.path}
              data-library-kind={node.kind}
              title={rowTitle}
            >
              <button
                type="button"
                className="col-span-3 grid grid-cols-[minmax(0,1fr)_82px_54px] items-center gap-1.5 p-0 border-0 bg-transparent text-left text-inherit cursor-default focus-visible:outline-none"
                data-library-activate={node.path}
                {...localFileDragProps(dragFilePath)}
                onClick={() => {
                  if (folder) onToggleFolder(node.path)
                  else onPreviewFile(node)
                }}
              >
                <span
                  className={styles.libNameCell}
                  style={
                    depth > 0 ? { paddingLeft: `${depth * 20}px` } : undefined
                  }
                >
                  <span className={styles.libChevron} aria-hidden="true">
                    {folder ? (
                      <ChevronRight
                        size={12}
                        className={cn(
                          'transition-transform duration-[180ms] ease-vela-spring',
                          isOpen && 'rotate-90',
                        )}
                      />
                    ) : null}
                  </span>
                  <span className={styles.libIcon} aria-hidden="true">
                    {folder ? <Folder size={14} /> : <FileText size={14} />}
                  </span>
                  <span
                    className={cn(
                      styles.libFname,
                      folder && styles.libFnameFolder,
                    )}
                  >
                    {node.name}
                  </span>
                  {node.kind === 'linked_folder' ? (
                    <span
                      className={
                        node.broken ? styles.libBrokenTag : styles.libLinkedTag
                      }
                      data-library-linked-badge={node.path}
                    >
                      {node.broken
                        ? t('projects.v2.library.brokenLinked')
                        : t('projects.v2.library.linkedBadge')}
                    </span>
                  ) : null}
                </span>
                <span className={styles.libDate}>
                  {formatShortTimestamp(node.updatedAt, locale)}
                </span>
                <span className={styles.libSize}>
                  {folder ? '—' : formatLibraryBytes(node.sizeBytes)}
                </span>
              </button>

              <div
                ref={menuOpen ? rowMenuRef : undefined}
                className="relative justify-self-end"
              >
                <button
                  type="button"
                  className={styles.libRowMore}
                  data-open={menuOpen ? 'true' : undefined}
                  data-library-row-menu={node.path}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-label={t('projects.v2.library.rowActionsAria', {
                    name: node.name,
                  })}
                  onClick={(event) => {
                    event.stopPropagation()
                    onToggleRowMenu(menuOpen ? null : node.path)
                  }}
                >
                  <MoreHorizontal size={13} aria-hidden="true" />
                </button>
                <LibraryRowMenu
                  open={menuOpen}
                  node={node}
                  folder={folder}
                  isOpen={isOpen}
                  revealPath={revealPath}
                  canRemove={canRemove}
                  onClose={() => onToggleRowMenu(null)}
                  onToggleFolder={onToggleFolder}
                  onPreviewFile={onPreviewFile}
                  onOpenThread={onOpenThread}
                  onRevealNode={onRevealNode}
                  onRemoveNode={onRemoveNode}
                />
              </div>
            </div>

            {folder && node.children?.length ? (
              <Collapsible open={isOpen}>
                <div className="flex flex-col gap-px">
                  <LibraryTreeRows
                    nodes={node.children}
                    depth={depth + 1}
                    rootPath={rootPath}
                    linkedHostById={resolvedLinkedMap}
                    isRemote={isRemote}
                    threads={threads}
                    expandedPaths={expandedPaths}
                    rowMenuPath={rowMenuPath}
                    rowMenuRef={rowMenuRef}
                    onToggleFolder={onToggleFolder}
                    onPreviewFile={onPreviewFile}
                    onToggleRowMenu={onToggleRowMenu}
                    onOpenThread={onOpenThread}
                    onRevealNode={onRevealNode}
                    onRemoveNode={onRemoveNode}
                  />
                </div>
              </Collapsible>
            ) : null}
          </Fragment>
        )
      })}
    </>
  )
}

export function LibraryGridView({
  items,
  rootPath,
  linkedHostById,
  isRemote = false,
  onToggleFolder,
  onPreviewFile,
}: {
  items: readonly LibraryNode[]
  rootPath?: string
  linkedHostById?: ReadonlyMap<string, string>
  isRemote?: boolean
  onToggleFolder: (path: string) => void
  onPreviewFile: (node: LibraryNode) => void
}) {
  const { locale, t } = useI18n()
  return (
    <div className={styles.libGrid} data-library-grid="true">
      {items.map((node) => {
        const folder = isLibraryFolder(node)
        const dragFilePath =
          !isRemote && !folder && !node.broken
            ? resolveLibraryRevealPath(rootPath, node, linkedHostById)
            : null
        return (
          <button
            key={node.path}
            type="button"
            className={styles.libGridCard}
            data-library-grid-card={node.path}
            {...localFileDragProps(dragFilePath)}
            onClick={() => {
              if (folder) onToggleFolder(node.path)
              else onPreviewFile(node)
            }}
          >
            <div className={styles.libGridTop}>
              {folder ? (
                <Folder size={16} aria-hidden="true" />
              ) : (
                <FileText size={16} aria-hidden="true" />
              )}
              <span className={styles.libGridMeta}>
                {folder
                  ? t('projects.v2.library.folderItemCount', {
                      count: node.children?.length ?? 0,
                    })
                  : formatLibraryBytes(node.sizeBytes)}
              </span>
            </div>
            <div className={styles.libGridName}>{node.name}</div>
            <div className={styles.libGridMeta}>
              {node.kind === 'linked_folder'
                ? t('projects.v2.library.linkedFolderLabel')
                : formatShortTimestamp(node.updatedAt, locale)}
            </div>
          </button>
        )
      })}
    </div>
  )
}
