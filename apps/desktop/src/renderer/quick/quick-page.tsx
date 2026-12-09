import { AnimatePresence } from 'motion/react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { ThinkingLevel } from '../../shared/bridge.ts'
import { Composer } from '../components/composer.tsx'
import {
  ComposerControls,
  type ComposerWorkspaceSelector,
} from '../components/composer-controls.tsx'
import { Conversation } from '../components/conversation.tsx'
import { PageError } from '../components/page-error.tsx'
import { buildDesktopSlashCommands } from '../components/slash-commands.ts'
import { executeDesktopSlashCommand } from '../components/use-slash-executor.ts'
import {
  groupStandaloneSessions,
  normalizeWorkspacePath,
  workspaceDisplayName,
} from '../frame/workspace-groups.ts'
import type { Panel } from '../panel.ts'
import styles from '../project/project-page.module.css'
import { SessionInspector } from '../session/session-inspector.tsx'
import { SessionView } from '../session/session-view.tsx'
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

  const workspaceDefaultModel = normalizedTarget
    ? (workspacePreferences?.[normalizedTarget]?.defaultModel ??
      (workspaceCwd
        ? workspacePreferences?.[workspaceCwd]?.defaultModel
        : undefined))
    : undefined
  const scopeKey = workspaceCwd ?? ''
  const [pendingOverrides, setPendingOverrides] = useState<{
    scope: string
    model?: string
    thinking?: ThinkingLevel
  }>({ scope: '' })
  const pendingModel =
    pendingOverrides.scope === scopeKey ? pendingOverrides.model : undefined
  const pendingThinking =
    pendingOverrides.scope === scopeKey ? pendingOverrides.thinking : undefined
  const setPendingModel = (model: string | undefined) =>
    setPendingOverrides((cur) => ({
      scope: scopeKey,
      model,
      thinking: cur.scope === scopeKey ? cur.thinking : undefined,
    }))
  const setPendingThinking = (thinking: ThinkingLevel | undefined) =>
    setPendingOverrides((cur) => ({
      scope: scopeKey,
      model: cur.scope === scopeKey ? cur.model : undefined,
      thinking,
    }))
  const [inspectorRefreshKey, setInspectorRefreshKey] = useState(0)
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const thinkingTriggerRef = useRef<HTMLButtonElement>(null)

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

  const effectiveModel =
    pendingModel ?? workspaceDefaultModel ?? snapshot.settings?.model
  const effectiveThinking =
    pendingThinking ?? snapshot.settings?.thinkingLevel ?? 'medium'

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
                  draftKey={
                    workspaceCwd
                      ? `quick:ws:${normalizedTarget}`
                      : 'quick:empty'
                  }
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
                      onSetPendingModel: setPendingModel,
                      onSetPendingThinking: setPendingThinking,
                    })
                  }
                  renderToolbar={({ slashOpen, toggleSlash, pickFiles }) => (
                    <ComposerControls
                      onAttachFiles={pickFiles}
                      slashOpen={slashOpen}
                      onToggleSlash={toggleSlash}
                      workspaceSelector={workspaceSelector}
                      settings={snapshot.settings}
                      model={effectiveModel}
                      modelTriggerRef={modelTriggerRef}
                      onModelChange={setPendingModel}
                      thinkingLevel={effectiveThinking}
                      thinkingTriggerRef={thinkingTriggerRef}
                      onThinkingChange={setPendingThinking}
                    />
                  )}
                  onSend={(text, attachments) =>
                    sendInNewLocalSession(
                      null,
                      text,
                      (sessionId) => onPanel({ open: panel.open, sessionId }),
                      undefined,
                      workspaceCwd,
                      {
                        attachments,
                        model: pendingModel,
                        thinkingLevel: pendingThinking,
                      },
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
      <AnimatePresence>
        {inspectorOpen && active && onCloseInspector ? (
          <SessionInspector
            key={active.sessionId}
            snapshot={snapshot}
            session={active}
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
