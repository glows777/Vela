import { Paperclip } from 'lucide-react'
import type { Ref } from 'react'
import {
  type SettingsState,
  THINKING_LEVELS,
  type ThinkingLevel,
  type WorkspacePreference,
} from '../../shared/bridge.ts'
import { shortHomePath } from '../format.ts'
import {
  type WorkspaceGroup,
  workspaceDisplayName,
} from '../frame/workspace-groups.ts'
import { Select, type SelectOption } from '../ui/select.tsx'
import styles from './composer-controls.module.css'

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

function buildAvailableModelOptions(
  settings: SettingsState | undefined,
  currentModel?: string,
): SelectOption<string>[] {
  const seen = new Set<string>()
  const opts: SelectOption<string>[] = []
  if (settings) {
    const activeProvider = settings.model?.split('/')[0]
    for (const provider of settings.providers) {
      if (!provider.credential && provider.name !== activeProvider) continue
      for (const model of provider.models) {
        const ref = `${provider.name}/${model.id}`
        if (seen.has(ref)) continue
        seen.add(ref)
        opts.push({ value: ref, label: ref })
      }
    }
  }
  if (currentModel && !seen.has(currentModel)) {
    opts.unshift({ value: currentModel, label: currentModel })
  }
  return opts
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
  workspaceSelector,
  settings,
  model,
  onModelChange,
  modelTriggerRef,
  thinkingLevel,
  availableThinkingLevels,
  onThinkingChange,
  thinkingTriggerRef,
}: {
  onAttachFiles?: () => void
  attachDisabled?: boolean
  slashOpen?: boolean
  onToggleSlash?: () => void
  workspaceSelector?: ComposerWorkspaceSelector
  settings?: SettingsState
  model?: string
  onModelChange?: (modelRef: string) => void
  modelTriggerRef?: Ref<HTMLButtonElement>
  thinkingLevel?: string
  availableThinkingLevels?: readonly string[]
  onThinkingChange?: (level: ThinkingLevel) => void
  thinkingTriggerRef?: Ref<HTMLButtonElement>
}) {
  const modelOptions = onModelChange
    ? buildAvailableModelOptions(settings, model)
    : []
  const thinkingOptions: SelectOption<ThinkingLevel>[] = (
    availableThinkingLevels?.length ? availableThinkingLevels : THINKING_LEVELS
  )
    .filter((lvl): lvl is ThinkingLevel =>
      (THINKING_LEVELS as readonly string[]).includes(lvl),
    )
    .map((lvl) => ({ value: lvl, label: lvl }))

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
      {onModelChange && modelOptions.length > 0 ? (
        <div className={styles.picker}>
          <Select
            compact
            dropUp
            triggerRef={modelTriggerRef}
            label="Model"
            value={model ?? modelOptions[0]!.value}
            options={modelOptions}
            onChange={onModelChange}
          />
        </div>
      ) : null}
      {onThinkingChange && thinkingOptions.length > 0 ? (
        <Select
          compact
          dropUp
          hideDot
          triggerRef={thinkingTriggerRef}
          label="Thinking level"
          displayPrefix="Thinking:"
          value={
            thinkingOptions.some((o) => o.value === thinkingLevel)
              ? (thinkingLevel as ThinkingLevel)
              : 'medium'
          }
          options={thinkingOptions}
          onChange={onThinkingChange}
        />
      ) : null}
    </div>
  )
}
