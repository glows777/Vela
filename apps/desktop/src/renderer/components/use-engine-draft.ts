import { type RefObject, useState } from 'react'
import type { EngineChoice } from '../../shared/engine.ts'

/** Draft choices belong to the selected destination until its first session is created. */
export function useEngineDraft(scope: string, defaults: EngineChoice) {
  const [saved, setSaved] = useState<{ scope: string; choice: EngineChoice }>()
  const choice = saved?.scope === scope ? saved.choice : undefined
  const value = choice ?? defaults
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
