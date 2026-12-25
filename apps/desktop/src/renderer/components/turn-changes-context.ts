import { createContext } from 'react'

export type TurnChangesContextValue = {
  /** Workspace directory for stripping absolute path prefixes in per-turn change summaries. */
  cwd?: string
  /** Opens the Workspace Inspector `Changes` panel, optionally focusing a relative path. */
  onOpenChanges?: (relPath?: string) => void
}

export const TurnChangesContext = createContext<TurnChangesContextValue | null>(
  null,
)
