import { AnimatePresence } from 'motion/react'
import { type ReactNode, useEffect } from 'react'
import { Composer } from '../components/composer.tsx'
import { Conversation } from '../components/conversation.tsx'
import { PageError } from '../components/page-error.tsx'
import { shortHomePath } from '../format.ts'
import {
  groupStandaloneSessions,
  normalizeWorkspacePath,
  workspaceDisplayName,
} from '../frame/workspace-groups.ts'
import type { Panel } from '../panel.ts'
import styles from '../project/project-page.module.css'
import { SessionInspector } from '../session/session-inspector.tsx'
import { SessionPanel } from '../session/session-panel.tsx'
import { SessionView } from '../session/session-view.tsx'
import type { Snapshot } from '../store.ts'
import {
  createSession,
  reportPageError,
  sendInNewLocalSession,
} from '../store.ts'

/** Standalone direct-session canvas (Quick chat or a Workspace folder) + session switcher. */
export function QuickChatPage({
  snapshot,
  workspaceCwd,
  panel,
  inspectorOpen = false,
  header,
  onPanel,
  onCloseInspector,
  onOpenWorkspaceSettings,
  onUpdateKey,
}: {
  snapshot: Snapshot
  workspaceCwd?: string
  panel: Panel
  inspectorOpen?: boolean
  header?: ReactNode
  onPanel: (panel: Panel) => void
  onCloseInspector?: () => void
  onOpenWorkspaceSettings?: (cwd: string) => void
  onUpdateKey?: () => void
}) {
  const homeDir = snapshot.settings?.homeDir
  const workspacePreferences = snapshot.settings?.workspacePreferences
  const { workspaces, quickChats } = groupStandaloneSessions(
    snapshot.sessions,
    snapshot.settings?.pinnedWorkspaces ?? [],
    homeDir,
    workspacePreferences,
  )
  const normalizedTarget = workspaceCwd
    ? normalizeWorkspacePath(workspaceCwd)
    : undefined
  const sessions = normalizedTarget
    ? (workspaces.find(
        (ws) => normalizeWorkspacePath(ws.cwd) === normalizedTarget,
      )?.sessions ?? [])
    : quickChats

  // A pinned session is the one the page shows; see the project page for why (#631).
  const active = panel.sessionId
    ? sessions.find((s) => s.sessionId === panel.sessionId)
    : sessions[0]

  useEffect(() => {
    if (!panel.sessionId && active) {
      onPanel({ open: panel.open, sessionId: active.sessionId })
    }
  }, [panel.open, panel.sessionId, active, onPanel])

  const hint = workspaceCwd ? (
    <>
      Runs in <code>{shortHomePath(workspaceCwd, homeDir)}</code> on this
      computer.
    </>
  ) : (
    'Quick chat runs without linking a project folder.'
  )
  const activeWorkspaceName = workspaceCwd
    ? workspaceDisplayName(workspaceCwd, workspacePreferences)
    : ''
  const label = workspaceCwd
    ? `Message Vela in ${activeWorkspaceName}`
    : 'Quick chat'

  return (
    <div className={styles.page}>
      <div className={styles.center}>
        {header}
        <main className={styles.centerBody}>
          {active ? (
            <SessionView
              key={active.sessionId}
              snapshot={snapshot}
              place="quick"
              session={active}
              hint={hint}
              emptyCopy={
                workspaceCwd
                  ? `Start a conversation in ${activeWorkspaceName}.`
                  : 'Start a quick conversation with Vela.'
              }
              onDeleted={() => onPanel({ open: panel.open })}
              onUpdateKey={onUpdateKey}
            />
          ) : (
            <div className={styles.chat}>
              <Conversation label={label} place="quick" centered>
                <p className={styles.empty}>
                  {workspaceCwd
                    ? `Start a direct session in ${activeWorkspaceName} — no Project wrapper required.`
                    : 'Ask Vela anything right away — no project folder required.'}
                </p>
              </Conversation>
              <div className={styles.composerDock}>
                <Composer
                  key={workspaceCwd ? `ws:${normalizedTarget}` : 'quick-empty'}
                  label={label}
                  draftKey={
                    workspaceCwd
                      ? `quick:ws:${normalizedTarget}`
                      : 'quick:empty'
                  }
                  hint={hint}
                  onSend={(text) =>
                    sendInNewLocalSession(
                      null,
                      text,
                      (sessionId) => onPanel({ open: panel.open, sessionId }),
                      undefined,
                      workspaceCwd,
                    )
                  }
                />
                {snapshot.error ? (
                  <PageError
                    message={snapshot.error}
                    className={styles.error}
                  />
                ) : null}
              </div>
            </div>
          )}
        </main>
      </div>
      {inspectorOpen && active && onCloseInspector ? (
        <AnimatePresence>
          <SessionInspector
            key={active.sessionId}
            snapshot={snapshot}
            session={active}
            workspaceCwd={workspaceCwd}
            onClose={onCloseInspector}
            onOpenWorkspaceSettings={onOpenWorkspaceSettings}
          />
        </AnimatePresence>
      ) : (
        <SessionPanel
          sessions={sessions}
          open={panel.open}
          activeSessionId={active?.sessionId}
          subtitle={
            workspaceCwd
              ? shortHomePath(workspaceCwd, homeDir)
              : 'Chats without a linked folder.'
          }
          emptyCopy={
            workspaceCwd
              ? 'No sessions in this workspace yet. Start one below or click +.'
              : 'No quick chats yet. Start one below or click +.'
          }
          onNewSession={() => {
            void createSession(null, workspaceCwd ? { cwd: workspaceCwd } : {})
              .then((created) =>
                onPanel({ open: panel.open, sessionId: created.sessionId }),
              )
              .catch((cause) => reportPageError('quick', cause))
          }}
          onSelect={(sessionId) => onPanel({ open: panel.open, sessionId })}
          onClose={() => onPanel({ open: false, sessionId: active?.sessionId })}
        />
      )}
    </div>
  )
}
