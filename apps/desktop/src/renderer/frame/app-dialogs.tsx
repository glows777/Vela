import type { Project, Session, SettingsState } from '../../shared/bridge.ts'
import { NewMainSessionDialog } from '../project/new-main-session-dialog.tsx'
import {
  ProjectSettingsDialog,
  type ProjectSettingsTab,
} from '../project/project-settings.tsx'
import type { MainSessionDialogState } from '../project/use-main-session.ts'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { UndoBar } from '../ui/undo-bar.tsx'
import { AddWorkspaceDialog } from './add-workspace.tsx'
import { CommandPalette } from './command-palette.tsx'
import type { CommandPaletteItem } from './command-palette-model.ts'
import { NewProjectDialog } from './new-project.tsx'
import { RenameSessionDialog } from './rename-session-dialog.tsx'
import { normalizeWorkspacePath } from './workspace-groups.ts'
import { WorkspaceSettingsDialog } from './workspace-settings.tsx'

export type SessionDeleteTarget = {
  session: Session
  trigger?: HTMLButtonElement
}

export function AppDialogs({
  paletteOpen,
  paletteItems,
  messageSearch,
  onPaletteOpenChange,
  creatingProject,
  onCreatingProjectChange,
  onProjectCreated,
  addingWorkspace,
  onAddingWorkspaceChange,
  onWorkspaceAdded,
  editingWorkspaceCwd,
  pinnedWorkspaces,
  settings,
  onCloseWorkspaceSettings,
  onUnpinWorkspace,
  projectSettingsTarget,
  projects,
  onCloseProjectSettings,
  onOpenMemoryPage,
  onRemoveProject,
  mainSession,
  renamingSession,
  onCloseRenameSession,
  deleteTarget,
  onCloseDeleteSession,
  onConfirmDeleteSession,
}: {
  paletteOpen: boolean
  messageSearch: import('./palette-message-search.tsx').PaletteMessageProps
  paletteItems: CommandPaletteItem[]
  onPaletteOpenChange: (open: boolean) => void
  creatingProject: boolean
  onCreatingProjectChange: (open: boolean) => void
  onProjectCreated: (projectId: string) => void
  addingWorkspace: boolean
  onAddingWorkspaceChange: (open: boolean) => void
  onWorkspaceAdded: (cwd: string) => void
  editingWorkspaceCwd?: string
  pinnedWorkspaces: readonly string[]
  settings: SettingsState
  onCloseWorkspaceSettings: () => void
  onUnpinWorkspace: (cwd: string) => void
  projectSettingsTarget?: {
    projectId: string
    tab: ProjectSettingsTab
    seq: number
  }
  projects: readonly Project[]
  onCloseProjectSettings: () => void
  onOpenMemoryPage: (projectId: string) => void
  onRemoveProject: (projectId: string) => Promise<void>
  mainSession?: MainSessionDialogState
  renamingSession?: Session
  onCloseRenameSession: () => void
  deleteTarget?: SessionDeleteTarget
  onCloseDeleteSession: () => void
  onConfirmDeleteSession: (sessionId: string) => void
}) {
  return (
    <>
      <CommandPalette
        open={paletteOpen}
        items={paletteItems}
        messageSearch={messageSearch}
        onOpenChange={onPaletteOpenChange}
      />
      <NewProjectDialog
        open={creatingProject}
        onOpenChange={onCreatingProjectChange}
        onCreated={(created) => onProjectCreated(created.id)}
      />
      <AddWorkspaceDialog
        open={addingWorkspace}
        onOpenChange={onAddingWorkspaceChange}
        onAdded={onWorkspaceAdded}
      />
      <WorkspaceSettingsDialog
        open={Boolean(editingWorkspaceCwd)}
        cwd={editingWorkspaceCwd}
        pinned={
          editingWorkspaceCwd
            ? pinnedWorkspaces.some(
                (item) =>
                  normalizeWorkspacePath(item) ===
                  normalizeWorkspacePath(editingWorkspaceCwd),
              )
            : false
        }
        settings={settings}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onCloseWorkspaceSettings()
        }}
        onUnpin={onUnpinWorkspace}
      />
      <ProjectSettingsDialog
        open={Boolean(projectSettingsTarget)}
        project={
          projectSettingsTarget
            ? projects.find(
                (item) => item.id === projectSettingsTarget.projectId,
              )
            : undefined
        }
        initialTab={projectSettingsTarget?.tab}
        tabSeq={projectSettingsTarget?.seq}
        settings={settings}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onCloseProjectSettings()
        }}
        onOpenMemoryPage={onOpenMemoryPage}
        onRemoveProject={onRemoveProject}
        onNewMainSession={mainSession?.openDialog}
      />
      {mainSession ? (
        <NewMainSessionDialog
          target={mainSession.dialogTarget}
          onClose={mainSession.closeDialog}
          getResetCount={mainSession.getResetCount}
          onRestarted={mainSession.handleRestarted}
          onRefreshAfterFailure={mainSession.handleRefreshAfterFailure}
        />
      ) : null}
      <RenameSessionDialog
        open={Boolean(renamingSession)}
        session={renamingSession}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onCloseRenameSession()
        }}
      />
      {deleteTarget ? (
        <ConfirmDialog
          title="Delete session"
          description={`Delete “${deleteTarget.session.task || 'New session'}”? Its messages will be removed.`}
          trigger={deleteTarget.trigger}
          onCancel={onCloseDeleteSession}
          onConfirm={() => {
            onCloseDeleteSession()
            onConfirmDeleteSession(deleteTarget.session.sessionId)
          }}
        />
      ) : null}
      <UndoBar />
    </>
  )
}
