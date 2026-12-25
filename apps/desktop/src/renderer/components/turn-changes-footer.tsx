/**
 * Calm persistent `+N −M` changed-files footer pill and expandable per-file
 * inline diff card for finished assistant turns (shared by Herdr and Projects).
 */

import { ChevronRight, FileDiff } from 'lucide-react'
import { type ReactNode, useContext, useState } from 'react'
import {
  relativeDisplayPath,
  type TurnChangesSummary,
} from '../../shared/turn-changes.ts'
import { useI18n } from '../i18n.tsx'
import { InspectorNavigation } from '../session/inspector-navigation.ts'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import {
  ImageAnnotateContext,
  type ImageAnnotateContextValue,
} from './image-annotate-context.ts'
import { EditDiffView } from './tool-card.tsx'
import {
  TurnChangesContext,
  type TurnChangesContextValue,
} from './turn-changes-context.ts'

const INITIAL_VISIBLE_FILES = 6

export function TurnChangesPill({
  summary,
  open,
  onToggle,
}: {
  summary: TurnChangesSummary
  open: boolean
  onToggle: () => void
}) {
  const { t } = useI18n()
  if (summary.files.length === 0) return null
  const aria = t('chat.turnChanges.aria', {
    count: summary.files.length,
    added: summary.totalAdded,
    removed: summary.totalRemoved,
  })
  return (
    <button
      type="button"
      data-turn-changes-pill="true"
      aria-expanded={open}
      aria-label={aria}
      title={t('chat.turnChanges.filesCount', { count: summary.files.length })}
      onClick={onToggle}
      className={cn(
        'inline-flex items-center gap-1.5 h-6 px-2 rounded-[var(--vela-radius-pill)] border border-hairline bg-paper text-[11.5px] font-mono tabular-nums cursor-default select-none transition-[background-color,border-color] duration-micro ease-standard hover:bg-fill-quiet hover:border-paper-edge focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-1',
        open && 'bg-fill-quiet border-paper-edge',
      )}
    >
      {summary.totalAdded > 0 ? (
        <span className="font-medium text-done">+{summary.totalAdded}</span>
      ) : null}
      {summary.totalRemoved > 0 ? (
        <span className="font-medium text-accent-ink">
          −{summary.totalRemoved}
        </span>
      ) : null}
      <ChevronRight
        size={11.5}
        aria-hidden="true"
        className={cn(
          'text-subtle transition-transform duration-fast ease-standard',
          open && 'rotate-90',
        )}
      />
    </button>
  )
}

export function TurnChangesPanel({
  summary,
  sessionId,
  open,
}: {
  summary: TurnChangesSummary
  sessionId: string
  open: boolean
}) {
  const { t } = useI18n()
  const turnChangesCtx = useContext(TurnChangesContext)
  const inspectorNav = useContext(InspectorNavigation)
  const [openPaths, setOpenPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [showAll, setShowAll] = useState(false)

  if (summary.files.length === 0) return null

  const openInspectorChanges = (relPath?: string) => {
    if (turnChangesCtx?.onOpenChanges) {
      turnChangesCtx.onOpenChanges(relPath)
      return
    }
    inspectorNav?.openChanges(sessionId)
  }
  const canOpenInspector = Boolean(
    turnChangesCtx?.onOpenChanges || inspectorNav,
  )
  const visibleFiles =
    showAll || summary.files.length <= INITIAL_VISIBLE_FILES + 1
      ? summary.files
      : summary.files.slice(0, INITIAL_VISIBLE_FILES)
  const hiddenCount = summary.files.length - visibleFiles.length

  const togglePath = (path: string) => {
    setOpenPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  return (
    <Collapsible open={open}>
      <div
        data-turn-changes-list="true"
        className="mt-1.5 flex flex-col overflow-hidden rounded-[10px] border border-hairline bg-paper"
      >
        <div className="flex items-center justify-between gap-2 border-b border-hairline bg-group/55 px-2.5 py-1.5 text-[11.5px] text-muted select-none">
          <span className="font-medium tabular-nums">
            {t('chat.turnChanges.filesCount', { count: summary.files.length })}
          </span>
          {canOpenInspector ? (
            <button
              type="button"
              data-turn-changes-open-inspector="true"
              onClick={() => openInspectorChanges()}
              className="inline-flex items-center gap-1 rounded-[var(--vela-radius-sm)] border-0 bg-transparent px-1.5 py-0.5 text-[11.5px] font-medium text-teal cursor-default transition-colors duration-micro ease-standard hover:bg-fill-quiet focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-1"
            >
              <FileDiff size={12} aria-hidden="true" />
              <span>{t('chat.turnChanges.openInChanges')}</span>
            </button>
          ) : null}
        </div>
        <div className="flex flex-col divide-y divide-hairline/70">
          {visibleFiles.map((file) => {
            const { rel, dir, base } = relativeDisplayPath(
              file.path,
              turnChangesCtx?.cwd,
            )
            const fileOpen = openPaths.has(file.path)
            return (
              <div key={file.path} className="flex flex-col">
                <div className="flex items-center gap-1 pr-1.5 hover:bg-fill-quiet/70 transition-colors duration-micro ease-standard">
                  <button
                    type="button"
                    aria-expanded={fileOpen}
                    onClick={() => togglePath(file.path)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent py-1.5 pl-2.5 pr-1 text-left cursor-default focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-[-2px]"
                  >
                    <ChevronRight
                      size={12}
                      aria-hidden="true"
                      className={cn(
                        'flex-none text-subtle transition-transform duration-fast ease-standard',
                        fileOpen && 'rotate-90',
                      )}
                    />
                    <span className="truncate font-mono text-[12px] font-medium text-ink">
                      {base}
                    </span>
                    {dir ? (
                      <span className="min-w-0 truncate font-mono text-[11px] text-subtle">
                        {dir}
                      </span>
                    ) : null}
                    <span className="ml-auto flex flex-none items-center gap-1.5 font-mono text-[11.5px] tabular-nums">
                      {file.added > 0 ? (
                        <span className="text-done">+{file.added}</span>
                      ) : null}
                      {file.removed > 0 ? (
                        <span className="text-accent-ink">−{file.removed}</span>
                      ) : null}
                    </span>
                  </button>
                  {canOpenInspector ? (
                    <button
                      type="button"
                      aria-label={t('chat.turnChanges.openFileDiffAria', {
                        name: base,
                      })}
                      title={t('chat.turnChanges.openInChanges')}
                      onClick={() => openInspectorChanges(rel)}
                      className="inline-grid size-6 flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent text-subtle cursor-default transition-colors duration-micro ease-standard hover:bg-fill-quiet hover:text-ink focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-1"
                    >
                      <FileDiff size={12.5} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
                <Collapsible open={fileOpen}>
                  <div className="px-2.5 pb-2.5 pt-1">
                    <EditDiffView hunks={file.hunks} showFileHeaders={false} />
                  </div>
                </Collapsible>
              </div>
            )
          })}
          {hiddenCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="flex items-center px-3 py-1.5 border-0 bg-transparent text-left text-[11.5px] text-muted cursor-default transition-colors duration-micro ease-standard hover:bg-fill-quiet hover:text-ink"
            >
              {t('chat.turnChanges.showMore', { count: hiddenCount })}
            </button>
          ) : null}
        </div>
      </div>
    </Collapsible>
  )
}

export function TurnContextsProvider({
  value,
  children,
}: {
  value: {
    turnChangesContext: TurnChangesContextValue
    imageAnnotateContext: ImageAnnotateContextValue
  }
  children: ReactNode
}) {
  return (
    <TurnChangesContext.Provider value={value.turnChangesContext}>
      <ImageAnnotateContext.Provider value={value.imageAnnotateContext}>
        {children}
      </ImageAnnotateContext.Provider>
    </TurnChangesContext.Provider>
  )
}
