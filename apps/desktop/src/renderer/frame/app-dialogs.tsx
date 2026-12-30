import type { SettingsState, ThemeAppearance } from '../../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectRecord } from '../../shared/projects.ts'
import { FastAgentLauncher } from '../herdr/fast-agent-launcher.tsx'
import {
  NewAgentDialog,
  type NewAgentPrefill,
} from '../herdr/new-agent-dialog.tsx'
import { PastArchivedDialog } from '../herdr/past-archived-dialog.tsx'
import {
  PrCheckoutDialog,
  type PrCheckoutPrefill,
} from '../herdr/pr-checkout-dialog.tsx'
import type { HerdrLaunchRequest } from '../herdr/use-herdr-launch.ts'
import {
  MoveToProjectDialog,
  NewProjectDialog,
} from '../projects/project-crud-dialogs.tsx'
import {
  ProjectSettingsDialog,
  type ProjectSettingsTab,
} from '../projects/project-settings-dialog.tsx'
import { projectRecordKey } from '../projects/projects-store.ts'
import { UndoBar } from '../ui/undo-bar.tsx'
import { CommandPalette } from './command-palette.tsx'
import type { CommandPaletteItem } from './command-palette-model.ts'
import { ThemeLivePreview } from './theme-live-preview.tsx'

export function AppDialogs({
  paletteOpen,
  paletteItems,
  agentSearch,
  onPaletteOpenChange,
  themePreviewOpen = false,
  onThemePreviewOpenChange,
  onCommitAppearance,
  projects,
  settings,
  herdrSnapshot,
  activeAgentAddress,
  isMac = false,
  creatingAgent = false,
  creatingFastAgent = false,
  checkingOutPr = false,
  pastArchived,
  prCheckoutPrefill,
  defaultHerdrAgent,
  bypassPermissionsByDefault,
  agentPrefill,
  onCreatingAgentChange,
  onCreatingFastAgentChange,
  onCheckingOutPrChange,
  onReopenArchivedChat,
  onOpenFullAgentDialog,
  onLaunchAgent,
}: {
  paletteOpen: boolean
  agentSearch?: import('./palette-agent-search.tsx').PaletteAgentSearchProps
  paletteItems: CommandPaletteItem[]
  onPaletteOpenChange: (open: boolean) => void
  themePreviewOpen?: boolean
  onThemePreviewOpenChange?: (open: boolean) => void
  onCommitAppearance?: (patch: Partial<ThemeAppearance>) => void
  projects: {
    enabled: boolean
    projects: readonly ProjectRecord[]
    creating: boolean
    creatingHostId?: string | null
    onCreatingChange: (open: boolean) => void
    onCreated: (slug: string) => void
    moveTarget: { terminal: HerdrTerminal; title: string } | null
    onCloseMoveTarget: () => void
    onAdopted: (slug: string, threadId: string) => void
    settingsTarget: { slug: string; tab: ProjectSettingsTab } | null
    onCloseSettings: () => void
    onProjectRemoved: (slug: string) => void
  }
  settings: SettingsState
  herdrSnapshot?: HerdrSnapshot
  activeAgentAddress?: string
  isMac?: boolean
  creatingAgent?: boolean
  creatingFastAgent?: boolean
  checkingOutPr?: boolean
  pastArchived?: {
    open: boolean
    onOpenChange: (open: boolean) => void
    onOpenArchivedChat: (archiveId: string) => void
    onForgottenArchivedChat?: (archiveId: string) => void
  }
  prCheckoutPrefill?: PrCheckoutPrefill
  defaultHerdrAgent?: string
  bypassPermissionsByDefault?: boolean
  agentPrefill?: NewAgentPrefill
  onCreatingAgentChange?: (open: boolean) => void
  onCreatingFastAgentChange?: (open: boolean) => void
  onCheckingOutPrChange?: (open: boolean) => void
  onReopenArchivedChat?: (terminal: HerdrTerminal, reused: boolean) => void
  onOpenFullAgentDialog?: (prefill?: NewAgentPrefill) => void
  onLaunchAgent?: (request: HerdrLaunchRequest) => void
}) {
  return (
    <>
      <CommandPalette
        open={paletteOpen}
        items={paletteItems}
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
        open={projects.creating}
        machines={herdrSnapshot?.machines}
        targetHostId={projects.creatingHostId}
        onOpenChange={projects.onCreatingChange}
        onCreated={(created) => projects.onCreated(projectRecordKey(created))}
      />
      <MoveToProjectDialog
        terminal={projects.moveTarget?.terminal ?? null}
        terminalTitle={projects.moveTarget?.title ?? ''}
        projects={projects.projects}
        onClose={projects.onCloseMoveTarget}
        onAdopted={projects.onAdopted}
      />
      <ProjectSettingsDialog
        slug={projects.settingsTarget?.slug ?? null}
        initialTab={projects.settingsTarget?.tab}
        herdrSnapshot={herdrSnapshot}
        isMac={isMac}
        onClose={projects.onCloseSettings}
        onProjectRemoved={projects.onProjectRemoved}
      />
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
      {herdrSnapshot && onCheckingOutPrChange && onLaunchAgent ? (
        <PrCheckoutDialog
          open={checkingOutPr}
          snapshot={herdrSnapshot}
          prefill={prCheckoutPrefill}
          activeAgentAddress={activeAgentAddress}
          defaultAgent={defaultHerdrAgent}
          bypassPermissionsByDefault={bypassPermissionsByDefault}
          homeDir={settings.homeDir}
          onOpenChange={onCheckingOutPrChange}
          onLaunch={onLaunchAgent}
        />
      ) : null}
      {pastArchived && onReopenArchivedChat ? (
        <PastArchivedDialog
          open={pastArchived.open}
          onOpenChange={pastArchived.onOpenChange}
          onPreview={pastArchived.onOpenArchivedChat}
          onReopened={onReopenArchivedChat}
          onForgotten={pastArchived.onForgottenArchivedChat}
        />
      ) : null}
      <UndoBar />
    </>
  )
}
