import { useState } from 'react'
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
