import { Paperclip } from 'lucide-react'
import type { ReactNode, Ref } from 'react'
import type { WorkspacePreference } from '../../shared/bridge.ts'
import type { EngineChoice } from '../../shared/engine.ts'
import { shortHomePath } from '../format.ts'
import {
  type WorkspaceGroup,
  workspaceDisplayName,
} from '../frame/workspace-groups.ts'
import { Select } from '../ui/select.tsx'
import { EnginePicker } from './engine-picker.tsx'

const styles = {
  cluster: 'flex flex-wrap items-center gap-0.5 min-w-0',
  iconBtn:
    'inline-flex items-center justify-center h-[25px] min-w-[26px] px-1.5 border-0 rounded-[6px] bg-transparent text-muted text-[length:var(--vela-text-sm)] font-medium cursor-default transition-[background-color,color] duration-micro ease-vela-out hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink active:not-disabled:bg-sidebar-selected aria-pressed:bg-fill-quiet aria-pressed:text-ink disabled:opacity-45',
  picker: 'max-w-[190px]',
} as const

const QUICK_OPTION = '__quick__'
const CHOOSE_FOLDER_OPTION = '__choose_folder__'

export type ComposerWorkspaceSelector = {
  activeCwd?: string
  workspaces: readonly WorkspaceGroup[]
  workspacePreferences?: Record<string, WorkspacePreference>
  homeDir?: string
  onSelectWorkspace: (cwd?: string, preserveNoWorkspace?: boolean) => void
  onChooseFolder: () => void
}

/**
 * Direct bottom-toolbar controls for the composer: attach files, open `/` commands,
 * optional workspace switcher, model selector, and thinking-level selector.
 */
export function ComposerControls({
  onAttachFiles,
  attachDisabled = false,
  slashOpen = false,
  onToggleSlash,
  targetControl,
  workspaceSelector,
  worktreeControl,
  engine,
  onEngineChange,
  modelTriggerRef,
  thinkingTriggerRef,
  environment,
  sessionId,
  handoffLabel,
}: {
  onAttachFiles?: () => void
  attachDisabled?: boolean
  slashOpen?: boolean
  onToggleSlash?: () => void
  /** Optional destination selector (e.g. Home's project/workspace picker), placed before EnginePicker. */
  targetControl?: ReactNode
  workspaceSelector?: ComposerWorkspaceSelector
  worktreeControl?: ReactNode
  engine?: EngineChoice
  onEngineChange?: (choice: EngineChoice) => Promise<void> | void
  modelTriggerRef?: Ref<HTMLButtonElement>
  thinkingTriggerRef?: Ref<HTMLButtonElement>
  environment?: string
  sessionId?: string
  handoffLabel?: string
}) {
  const wsDisplay = workspaceSelector
    ? workspaceSelector.activeCwd
      ? workspaceDisplayName(
          workspaceSelector.activeCwd,
          workspaceSelector.workspacePreferences,
        )
      : 'Quick chat'
    : undefined

  return (
    <div className={styles.cluster}>
      {onAttachFiles ? (
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="Attach files"
          title="Attach files or images"
          disabled={attachDisabled}
          onClick={onAttachFiles}
        >
          <Paperclip size={14} aria-hidden="true" />
        </button>
      ) : null}
      {onToggleSlash ? (
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="Slash commands"
          title="Slash commands (/)"
          aria-pressed={slashOpen}
          onClick={onToggleSlash}
        >
          /
        </button>
      ) : null}
      {targetControl ? (
        <div className={styles.picker}>{targetControl}</div>
      ) : null}
      {workspaceSelector ? (
        <div
          className={styles.picker}
          title={
            workspaceSelector.activeCwd
              ? shortHomePath(
                  workspaceSelector.activeCwd,
                  workspaceSelector.homeDir,
                )
              : 'Quick chat (no folder)'
          }
        >
          <Select
            compact
            dropUp
            label="Workspace"
            displayLabel={wsDisplay}
            value={workspaceSelector.activeCwd ?? QUICK_OPTION}
            options={[
              { value: QUICK_OPTION, label: 'Quick chat (no folder)' },
              ...workspaceSelector.workspaces.map((ws) => ({
                value: ws.cwd,
                label: `${ws.name} · ${shortHomePath(ws.cwd, workspaceSelector.homeDir)}`,
              })),
              { value: CHOOSE_FOLDER_OPTION, label: 'Choose folder…' },
            ]}
            onChange={(value) => {
              if (value === CHOOSE_FOLDER_OPTION) {
                workspaceSelector.onChooseFolder()
                return
              }
              if (value === QUICK_OPTION) {
                workspaceSelector.onSelectWorkspace(undefined, true)
                return
              }
              workspaceSelector.onSelectWorkspace(value)
            }}
          />
        </div>
      ) : null}
      {worktreeControl}
      {engine && onEngineChange && (
        <EnginePicker
          compact
          label="Engine and model"
          value={engine}
          sessionId={sessionId}
          environment={environment}
          triggerRef={modelTriggerRef}
          thinkingRef={thinkingTriggerRef}
          handoffLabel={handoffLabel}
          onChange={onEngineChange}
        />
      )}
    </div>
  )
}
