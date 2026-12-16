import { type RefObject, useState } from 'react'
import type { Project, SettingsState } from '../../shared/bridge.ts'
import type { EngineChoice } from '../../shared/engine.ts'
import { QUICK_PICK } from '../format.ts'
import { normalizeWorkspacePath } from '../frame/workspace-groups.ts'
import { shallowEqual, useStoreSelector } from '../store.ts'

const HOME_WORKSPACE_PREFIX = 'ws:'

/** Applies the saved global default external engine when a Home or Quick chat scope has no explicit override. */
export function resolveDraftDefaults(
  scope: string,
  defaults: EngineChoice,
  settings:
    | Pick<SettingsState, 'defaultDriver' | 'workspacePreferences'>
    | undefined,
  projects: readonly Pick<Project, 'id'>[],
): EngineChoice {
  const globalDriver = settings?.defaultDriver
  if (!globalDriver || globalDriver === 'vela') return defaults
  if (defaults.driver !== 'vela' || defaults.model) return defaults
  if (projects.some((project) => project.id === scope)) return defaults
  const workspaceCwd =
    scope === QUICK_PICK || scope === ''
      ? undefined
      : scope.startsWith(HOME_WORKSPACE_PREFIX)
        ? scope.slice(HOME_WORKSPACE_PREFIX.length)
        : scope
  if (workspaceCwd) {
    const pref =
      settings.workspacePreferences?.[normalizeWorkspacePath(workspaceCwd)]
    if (pref?.defaultDriver) return defaults
  }
  return { ...defaults, driver: globalDriver }
}

/** Draft choices belong to the selected destination until its first session is created. */
export function useEngineDraft(scope: string, defaults: EngineChoice) {
  const { settings, projects } = useStoreSelector(
    (state) => ({ settings: state.settings, projects: state.projects }),
    shallowEqual,
  )
  const [saved, setSaved] = useState<{ scope: string; choice: EngineChoice }>()
  const choice = saved?.scope === scope ? saved.choice : undefined
  const value =
    choice ?? resolveDraftDefaults(scope, defaults, settings, projects)
  const set = (next: EngineChoice) => setSaved({ scope, choice: next })
  return {
    value,
    choice,
    set,
    setModel: (model?: string) => set({ ...value, model }),
    setThinking: (thinkingLevel?: string) => set({ ...value, thinkingLevel }),
  }
}

/** A rejected send keeps the composer draft intact while the ordinary picker opens. */
export function standaloneEngineSetup(
  required: boolean | undefined,
  value: EngineChoice,
  picker: RefObject<HTMLButtonElement | null>,
) {
  if (!required || value.driver !== 'vela' || value.model) return
  return {
    hint: 'Choose an installed agent in Engine and model, or set up Vela in Settings → Models.',
    async choose() {
      picker.current?.click()
      return false
    },
  }
}
