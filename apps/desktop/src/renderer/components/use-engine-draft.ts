import { type RefObject, useState } from 'react'
import type { Project, SettingsState } from '../../shared/bridge.ts'
import type { EngineChoice } from '../../shared/engine.ts'
import { createTranslator } from '../../shared/i18n/index.ts'
import { getLocaleState } from '../i18n.tsx'
import { shallowEqual, useStoreSelector } from '../store.ts'

/** Applies the saved global default external engine when a Home scope has no explicit override. */
export function resolveDraftDefaults(
  scope: string,
  defaults: EngineChoice,
  settings: Pick<SettingsState, 'defaultDriver'> | undefined,
  projects: readonly Pick<Project, 'id'>[],
): EngineChoice {
  const globalDriver = settings?.defaultDriver
  if (!globalDriver || globalDriver === 'vela') return defaults
  if (defaults.driver !== 'vela' || defaults.model) return defaults
  if (projects.some((project) => project.id === scope)) return defaults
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
    hint: createTranslator(getLocaleState().locale)(
      'chat.enginePicker.setupHint',
    ),
    async choose() {
      picker.current?.click()
      return false
    },
  }
}
