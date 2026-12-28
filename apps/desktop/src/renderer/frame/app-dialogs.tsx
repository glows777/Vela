import type { SettingsState, ThemeAppearance } from '../../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectRecord } from '../../shared/projects.ts'
import { FastAgentLauncher } from '../herdr/fast-agent-launcher.tsx'
import {
  NewAgentDialog,
  type NewAgentPrefill,
} from '../herdr/new-agent-dialog.tsx'
import {
  PrCheckoutDialog,
  type PrCheckoutPrefill,
} from '../herdr/pr-checkout-dialog.tsx'
import type { HerdrLaunchRequest } from '../herdr/use-herdr-launch.ts'
import {
  MoveToProjectDialog,
  NewProjectV2Dialog,
} from '../projects/project-crud-dialogs.tsx'
import {
  ProjectSettingsV2Dialog,
  type ProjectSettingsV2Tab,
} from '../projects/project-settings-dialog.tsx'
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
  projectsV2,
  settings,
  herdrSnapshot,
  activeAgentAddress,
  isMac = false,
  creatingAgent = false,
  creatingFastAgent = false,
  checkingOutPr = false,
  prCheckoutPrefill,
  defaultHerdrAgent,
  bypassPermissionsByDefault,
  agentPrefill,
  onCreatingAgentChange,
  onCreatingFastAgentChange,
  onCheckingOutPrChange,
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
  projectsV2: {
    enabled: boolean
    projects: readonly ProjectRecord[]
    creating: boolean
    onCreatingChange: (open: boolean) => void
    onCreated: (slug: string) => void
    moveTarget: { terminal: HerdrTerminal; title: string } | null
    onCloseMoveTarget: () => void
    onAdopted: (slug: string, threadId: string) => void
    settingsTarget: { slug: string; tab: ProjectSettingsV2Tab } | null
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
  prCheckoutPrefill?: PrCheckoutPrefill
  defaultHerdrAgent?: string
  bypassPermissionsByDefault?: boolean
  agentPrefill?: NewAgentPrefill
  onCreatingAgentChange?: (open: boolean) => void
  onCreatingFastAgentChange?: (open: boolean) => void
  onCheckingOutPrChange?: (open: boolean) => void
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
      <NewProjectV2Dialog
        open={projectsV2.creating}
        machines={herdrSnapshot?.machines}
        onOpenChange={projectsV2.onCreatingChange}
        onCreated={(created) => projectsV2.onCreated(created.slug)}
      />
      <MoveToProjectDialog
        terminal={projectsV2.moveTarget?.terminal ?? null}
        terminalTitle={projectsV2.moveTarget?.title ?? ''}
        projects={projectsV2.projects}
        onClose={projectsV2.onCloseMoveTarget}
        onAdopted={projectsV2.onAdopted}
      />
      <ProjectSettingsV2Dialog
        slug={projectsV2.settingsTarget?.slug ?? null}
        initialTab={projectsV2.settingsTarget?.tab}
        herdrSnapshot={herdrSnapshot}
        isMac={isMac}
        onClose={projectsV2.onCloseSettings}
        onProjectRemoved={projectsV2.onProjectRemoved}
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
      <UndoBar />
    </>
  )
}
