import { AnimatePresence } from 'motion/react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Composer } from '../components/composer.tsx'
import {
  ComposerControls,
  type ComposerWorkspaceSelector,
} from '../components/composer-controls.tsx'
import { hasComposerDraft } from '../components/composer-drafts.ts'
import { Conversation } from '../components/conversation.tsx'
import { PageError } from '../components/page-error.tsx'
import { buildDesktopSlashCommands } from '../components/slash-commands.ts'
import {
  standaloneEngineSetup,
  useEngineDraft,
} from '../components/use-engine-draft.ts'
import { executeDesktopSlashCommand } from '../components/use-slash-executor.ts'
import { sessionProjectId } from '../format.ts'
import {
  groupStandaloneSessions,
  isSessionArchivePending,
  normalizeWorkspacePath,
  workspaceDisplayName,
} from '../frame/workspace-groups.ts'
import type { Panel } from '../panel.ts'
import { styles } from '../project/project-page-styles.ts'
import { SessionInspector } from '../session/session-inspector.tsx'
import { SessionView } from '../session/session-view.tsx'
import { useSessionBranches } from '../session/use-session-branches.ts'
import type { Snapshot } from '../store.ts'
import {
  pinWorkspace,
  reportPageError,
  sendInNewLocalSession,
} from '../store.ts'
import { vela } from '../vela.ts'

/** Standalone 2-column direct-session canvas (Quick chat or a Workspace folder) + on-demand Inspector. */
export function QuickChatPage({
  snapshot,
  focusSessionId,
  emptyFocusSignal = 0,
  onComposerFocused,
  workspaceCwd,
  panel,
  inspectorOpen = false,
  header,
  onPanel,
  onSelectWorkspace,
  onCloseInspector,
  onOpenInspector,
  onOpenWorkspaceSettings,
  onUpdateKey,
  onNewSession,
  onOpenPalette,
  onOpenModelsSettings,
  onOpenLarkSettings,
}: {
  snapshot: Snapshot
  focusSessionId?: string
  emptyFocusSignal?: number
  onComposerFocused?: () => void
  workspaceCwd?: string
  panel: Panel
  inspectorOpen?: boolean
  header?: ReactNode
  onPanel: (panel: Panel) => void
  onSelectWorkspace: (cwd?: string, preserveNoWorkspace?: boolean) => void
  onCloseInspector?: () => void
  onOpenInspector?: () => void
  onOpenWorkspaceSettings?: (cwd: string) => void
  onUpdateKey?: () => void
  onNewSession?: () => void
  onOpenPalette?: () => void
  onOpenModelsSettings?: () => void
  onOpenLarkSettings?: () => void
}) {
  const homeDir = snapshot.settings?.homeDir
  const workspacePreferences = snapshot.settings?.workspacePreferences
  const { workspaces, quickChats } = groupStandaloneSessions(
    snapshot.sessions,
    snapshot.settings?.pinnedWorkspaces ?? [],
    homeDir,
    workspacePreferences,
    panel.sessionId,
  )
  const normalizedTarget = workspaceCwd
    ? normalizeWorkspacePath(workspaceCwd)
    : undefined
  const sessions = normalizedTarget
    ? (workspaces.find(
        (ws) => normalizeWorkspacePath(ws.cwd) === normalizedTarget,
      )?.sessions ?? [])
    : quickChats

  const emptyDraftKey = workspaceCwd
    ? `quick:ws:${normalizedTarget}`
    : 'quick:empty'
  // A background creation must not cover input in the empty composer.
  // Keep an open standalone session visible while its own archive RPC is still in flight
  // so the optimistic sidebar hide does not flash the empty Quick chat draft.
  const pendingArchive =
    panel.sessionId && isSessionArchivePending(panel.sessionId)
      ? snapshot.sessions[panel.sessionId]
      : undefined
  const active = panel.sessionId
    ? (sessions.find((s) => s.sessionId === panel.sessionId) ??
      (pendingArchive &&
      pendingArchive.channel === 'local' &&
      sessionProjectId(pendingArchive) === null
        ? pendingArchive
        : undefined))
    : hasComposerDraft(emptyDraftKey)
      ? undefined
      : sessions[0]

  useEffect(() => {
    if (focusSessionId && active?.sessionId === focusSessionId) {
      onComposerFocused?.()
    }
  }, [focusSessionId, active?.sessionId, onComposerFocused])

  useEffect(() => {
    if (!panel.sessionId && active) {
      onPanel({ open: panel.open, sessionId: active.sessionId })
    }
  }, [panel.open, panel.sessionId, active, onPanel])

  const pref = normalizedTarget
    ? workspacePreferences?.[normalizedTarget]
    : undefined
  const draft = useEngineDraft(workspaceCwd ?? '', {
    driver: pref?.defaultDriver ?? 'vela',
    model: pref?.defaultModel,
    thinkingLevel: pref?.defaultThinkingLevel,
  })
  const [inspectorRefreshKey, setInspectorRefreshKey] = useState(0)
  const branches = useSessionBranches(
    active,
    snapshot.connections.local?.connected !== false,
  )
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const thinkingTriggerRef = useRef<HTMLButtonElement>(null)
  const setup = standaloneEngineSetup(
    snapshot.settings?.setup.required,
    draft.value,
    modelTriggerRef,
  )

  const slashCommands = useMemo(
    () => buildDesktopSlashCommands(undefined, { hasSession: false }),
    [],
  )

  const workspaceSelector: ComposerWorkspaceSelector = {
    activeCwd: workspaceCwd,
    workspaces,
    workspacePreferences,
    homeDir,
    onSelectWorkspace,
    onChooseFolder: () => {
      void vela
        .chooseFolder()
        .then(async (picked) => {
          if (!picked) return
          const canonical = await pinWorkspace(picked)
          onSelectWorkspace(canonical)
        })
        .catch((cause) => reportPageError('quick', cause))
    },
  }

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
              focusSignal={focusSessionId === active.sessionId ? 1 : 0}
              branches={branches}
              hideTopbar
              emptyCopy={
                workspaceCwd
                  ? `Start a conversation in ${activeWorkspaceName}.`
                  : 'Start a quick conversation with Vela.'
              }
              workspaceSelector={workspaceSelector}
              onDeleted={() => onPanel({ open: panel.open })}
              onUpdateKey={onUpdateKey}
              onNewSession={onNewSession}
              onOpenPalette={onOpenPalette}
              onOpenModelsSettings={onOpenModelsSettings}
              onOpenLarkSettings={onOpenLarkSettings}
              onOpenInspector={onOpenInspector}
              onOpenSession={(sessionId) =>
                onPanel({ open: panel.open, sessionId })
              }
              onSessionConfigChanged={() =>
                setInspectorRefreshKey((cur) => cur + 1)
              }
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
                  hint={setup?.hint}
                  draftKey={emptyDraftKey}
                  focusSignal={emptyFocusSignal}
                  slashCommands={slashCommands}
                  onSlashCommand={(rawText) =>
                    executeDesktopSlashCommand({
                      rawText,
                      modelTriggerRef,
                      thinkingTriggerRef,
                      onNewSession,
                      onOpenPalette,
                      onOpenModelsSettings,
                      onOpenLarkSettings,
                      onOpenInspector,
                      onSetPendingModel: draft.setModel,
                      onSetPendingThinking: draft.setThinking,
                    })
                  }
                  renderToolbar={({ slashOpen, toggleSlash, pickFiles }) => (
                    <ComposerControls
                      onAttachFiles={pickFiles}
                      slashOpen={slashOpen}
                      onToggleSlash={toggleSlash}
                      workspaceSelector={workspaceSelector}
                      engine={draft.value}
                      onEngineChange={draft.set}
                      modelTriggerRef={modelTriggerRef}
                      thinkingTriggerRef={thinkingTriggerRef}
                    />
                  )}
                  onSend={(text, attachments, isCurrent) => {
                    if (setup) return setup.choose()
                    return sendInNewLocalSession(
                      null,
                      text,
                      (sessionId) => {
                        if (isCurrent())
                          onPanel({ open: panel.open, sessionId })
                      },
                      undefined,
                      workspaceCwd,
                      {
                        emptyDraftKey,
                        attachments,
                        ...draft.choice,
                      },
                    )
                  }}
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
      <AnimatePresence>
        {inspectorOpen && active && onCloseInspector ? (
          <SessionInspector
            key={active.sessionId}
            snapshot={snapshot}
            session={active}
            branches={branches}
            workspaceCwd={workspaceCwd}
            refreshKey={inspectorRefreshKey}
            onClose={onCloseInspector}
            onOpenWorkspaceSettings={onOpenWorkspaceSettings}
          />
        ) : null}
      </AnimatePresence>
    </div>
  )
}
