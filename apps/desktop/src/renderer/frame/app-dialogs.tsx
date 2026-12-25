import type {
  Project,
  SettingsState,
  ThemeAppearance,
} from '../../shared/bridge.ts'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import { FastAgentLauncher } from '../herdr/fast-agent-launcher.tsx'
import {
  NewAgentDialog,
  type NewAgentPrefill,
} from '../herdr/new-agent-dialog.tsx'
import type { HerdrLaunchRequest } from '../herdr/use-herdr-launch.ts'
import { NewMainSessionDialog } from '../project/new-main-session-dialog.tsx'
import {
  ProjectSettingsDialog,
  type ProjectSettingsTab,
} from '../project/project-settings.tsx'
import type { MainSessionDialogState } from '../project/use-main-session.ts'
import { UndoBar } from '../ui/undo-bar.tsx'
import { CommandPalette } from './command-palette.tsx'
import type { CommandPaletteItem } from './command-palette-model.ts'
import { NewProjectDialog } from './new-project.tsx'
import { ThemeLivePreview } from './theme-live-preview.tsx'

export function AppDialogs({
  paletteOpen,
  paletteItems,
  messageSearch,
  agentSearch,
  onPaletteOpenChange,
  themePreviewOpen = false,
  onThemePreviewOpenChange,
  onCommitAppearance,
  creatingProject,
  onCreatingProjectChange,
  onProjectCreated,
  settings,
  projectSettingsTarget,
  projects,
  onCloseProjectSettings,
  onOpenMemoryPage,
  onRemoveProject,
  mainSession,
  herdrSnapshot,
  activeAgentAddress,
  isMac = false,
  creatingAgent = false,
  creatingFastAgent = false,
  agentPrefill,
  onCreatingAgentChange,
  onCreatingFastAgentChange,
  onOpenFullAgentDialog,
  onLaunchAgent,
}: {
  paletteOpen: boolean
  messageSearch: import('./palette-message-search.tsx').PaletteMessageProps
  agentSearch?: import('./palette-agent-search.tsx').PaletteAgentSearchProps
  paletteItems: CommandPaletteItem[]
  onPaletteOpenChange: (open: boolean) => void
  themePreviewOpen?: boolean
  onThemePreviewOpenChange?: (open: boolean) => void
  onCommitAppearance?: (patch: Partial<ThemeAppearance>) => void
  creatingProject: boolean
  onCreatingProjectChange: (open: boolean) => void
  onProjectCreated: (projectId: string) => void
  settings: SettingsState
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
  herdrSnapshot?: HerdrSnapshot
  activeAgentAddress?: string
  isMac?: boolean
  creatingAgent?: boolean
  creatingFastAgent?: boolean
  agentPrefill?: NewAgentPrefill
  onCreatingAgentChange?: (open: boolean) => void
  onCreatingFastAgentChange?: (open: boolean) => void
  onOpenFullAgentDialog?: (prefill?: NewAgentPrefill) => void
  onLaunchAgent?: (request: HerdrLaunchRequest) => void
}) {
  return (
    <>
      <CommandPalette
        open={paletteOpen}
        items={paletteItems}
        messageSearch={messageSearch}
        agentSearch={agentSearch}
        onOpenChange={onPaletteOpenChange}
      />
      {onThemePreviewOpenChange && onCommitAppearance ? (
        <ThemeLivePreview
          open={themePreviewOpen}
          appearance={settings}
          onCommit={onCommitAppearance}
          onClose={() => onThemePreviewOpenChange(false)}
        />
      ) : null}
      <NewProjectDialog
        open={creatingProject}
        onOpenChange={onCreatingProjectChange}
        onCreated={(created) => onProjectCreated(created.id)}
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
      {herdrSnapshot && onCreatingAgentChange && onLaunchAgent ? (
        <NewAgentDialog
          open={creatingAgent}
          snapshot={herdrSnapshot}
          prefill={agentPrefill}
          activeAgentAddress={activeAgentAddress}
          homeDir={settings.homeDir}
          onOpenChange={onCreatingAgentChange}
          onLaunch={onLaunchAgent}
        />
      ) : null}
      {herdrSnapshot &&
      onCreatingFastAgentChange &&
      onOpenFullAgentDialog &&
      onLaunchAgent ? (
        <FastAgentLauncher
          open={creatingFastAgent}
          isMac={isMac}
          snapshot={herdrSnapshot}
          activeAgentAddress={activeAgentAddress}
          onOpenChange={onCreatingFastAgentChange}
          onLaunch={onLaunchAgent}
          onOpenFullDialog={onOpenFullAgentDialog}
        />
      ) : null}
      <UndoBar />
    </>
  )
}
