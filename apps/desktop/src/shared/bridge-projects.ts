/** Serializable project bridge types shared across main, preload, and renderer. */

import type { EngineChoice } from './engine.ts'

/** Verification checks surfaced on a new Local project's ready card. */
export type LocalProjectChecks = {
  folderExists: boolean
  hasGit: boolean
  hasAgentsMd: boolean
}

/** A folder on this computer, named by its folder. */
export type LocalProject = {
  id: string
  channel: 'local'
  cwd: string
  location?: { environment: string; cwd: string }
  checks?: LocalProjectChecks
  hubSessionId?: string
  defaultDriver?: string
  workerEngine?: EngineChoice
  defaultModel?: string | null
  defaultThinkingLevel?: string | null
  name: string
}

/** A Lark group. `id` is its chat id; a group with no readable name shows it. */
type LarkProject = {
  id: string
  channel: 'lark'
  defaultDriver?: string
  defaultModel?: string | null
  defaultThinkingLevel?: string | null
  workerEngine?: EngineChoice
  name?: string
  sessionId: string
  location?: { environment: string; cwd: string }
}

export type Project = LocalProject | LarkProject
