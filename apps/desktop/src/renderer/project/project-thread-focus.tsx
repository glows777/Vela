import type { ReactNode } from 'react'
import type { Project, Session } from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import type { Panel } from '../panel.ts'
import { SessionView } from '../session/session-view.tsx'
import { ThreadFocus } from '../session/thread-focus.tsx'
import type { SessionBranches } from '../session/use-session-branches.ts'
import type { Snapshot } from '../store.ts'
import { reportPageError, setSessionArchived } from '../store.ts'

/** Expanded sheet modal hosting a single project Thread or Lark topic over the project view. */
export function ProjectThreadFocus({
  snapshot,
  project,
  sessions,
  focusSessionId,
  panelOpen,
  hint,
  branches,
  onClose,
  onOpenFocus,
  onPanel,
  onUpdateKey,
  onNewSession,
  onOpenPalette,
  onOpenModelsSettings,
  onOpenLarkSettings,
  onOpenInspector,
  onSessionConfigChanged,
}: {
  snapshot: Snapshot
  project: Project
  sessions: readonly Session[]
  focusSessionId?: string
  panelOpen: boolean
  hint?: (session: Session) => ReactNode
  branches?: SessionBranches
  onClose: () => void
  onOpenFocus: (sessionId: string) => void
  onPanel: (panel: Panel) => void
  onUpdateKey?: () => void
  onNewSession?: () => void
  onOpenPalette?: () => void
  onOpenModelsSettings?: () => void
  onOpenLarkSettings?: () => void
  onOpenInspector?: () => void
  onSessionConfigChanged?: () => void
}) {
  const { t } = useI18n()
  const thread = focusSessionId
    ? sessions.find((s) => s.sessionId === focusSessionId)
    : undefined

  return (
    <ThreadFocus
      open={Boolean(thread)}
      title={thread?.task || t('projects.page.newThreadFallback')}
      onClose={onClose}
    >
      {thread ? (
        <SessionView
          key={thread.sessionId}
          snapshot={snapshot}
          place={`project:${project.id}`}
          session={thread}
          project={project}
          branches={branches}
          hint={hint?.(thread)}
          emptyCopy={t('projects.page.threadEmpty')}
          threadChrome={{
            onToggleArchive:
              project.channel === 'local'
                ? (archived) => {
                    void setSessionArchived(thread.sessionId, archived).catch(
                      (cause) =>
                        reportPageError(`project:${project.id}`, cause),
                    )
                  }
                : undefined,
            onClose,
            closeLabel: t('projects.page.closeExpandedThread'),
          }}
          onDeleted={() => {
            onClose()
            onPanel({ open: panelOpen })
          }}
          onUpdateKey={onUpdateKey}
          onNewSession={onNewSession}
          onOpenPalette={onOpenPalette}
          onOpenModelsSettings={onOpenModelsSettings}
          onOpenLarkSettings={onOpenLarkSettings}
          onOpenInspector={
            onOpenInspector
              ? () => {
                  onClose()
                  onOpenInspector()
                }
              : undefined
          }
          onOpenSession={onOpenFocus}
          onSessionConfigChanged={onSessionConfigChanged}
        />
      ) : null}
    </ThreadFocus>
  )
}
