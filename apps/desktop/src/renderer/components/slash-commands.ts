import type { SessionInspectionSummary } from '../../shared/bridge.ts'
import { UI_SLASH_COMMAND } from '../intelligent-ui/ui-command.ts'

type SlashCommandCategory =
  | 'session'
  | 'model'
  | 'info'
  | 'skill'
  | 'prompt'
  | 'extension'
  | 'app'
  | 'builtin'
  | 'terminal'

export type SlashCommandItem = {
  name: string
  description: string
  category: SlashCommandCategory
  argumentHint?: string
  takesArgs?: boolean
  submitAsPrompt?: boolean
  requiresSession?: boolean
  localOnly?: boolean
  /** When true, only match by command name prefix (never substring or description). */
  prefixOnly?: boolean
}

export type SlashCommandContext = {
  hasSession?: boolean
  isLark?: boolean
}

const BUILTIN_DESKTOP_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  UI_SLASH_COMMAND,
  { name: 'new', description: 'Start a new session', category: 'session' },
  {
    name: 'name',
    description: 'Set the session name',
    category: 'session',
    argumentHint: '[title]',
    takesArgs: true,
    requiresSession: true,
  },
  {
    name: 'model',
    description: 'Select model (/model provider/id switches directly)',
    category: 'model',
    argumentHint: '[provider/id]',
    takesArgs: true,
    localOnly: true,
  },
  {
    name: 'thinking',
    description: 'Select thinking level (/thinking high switches directly)',
    category: 'model',
    argumentHint: '[level]',
    takesArgs: true,
    localOnly: true,
  },
  {
    name: 'compact',
    description: 'Manually compact the session context (optional focus)',
    category: 'session',
    argumentHint: '[focus]',
    takesArgs: true,
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'tree',
    description: 'Open the Branch Tree inspector',
    category: 'session',
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'fork',
    description: 'Fork from a saved message',
    category: 'session',
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'clone',
    description: 'Copy the current branch into a new session',
    category: 'session',
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'export',
    description: 'Export the current branch as HTML (or .jsonl) [path]',
    category: 'session',
    argumentHint: '[path]',
    takesArgs: true,
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'copy',
    description: 'Copy the last answer to the clipboard',
    category: 'session',
    requiresSession: true,
  },
  {
    name: 'approve',
    description:
      'Review or resolve pending tool approvals (/approve yes|no|cancel)',
    category: 'session',
    argumentHint: '[yes|no|cancel]',
    takesArgs: true,
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'status',
    description: 'Session overview',
    category: 'info',
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'context',
    description: 'Context usage',
    category: 'info',
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'usage',
    description: 'Token usage and cost',
    category: 'info',
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'skill',
    description: 'List skills (run one with /skill:<name>)',
    category: 'skill',
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'extensions',
    description: 'Loaded extensions',
    category: 'info',
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'hooks',
    description: 'Registered hooks',
    category: 'info',
    requiresSession: true,
    localOnly: true,
  },
  {
    name: 'resume',
    description: 'Resume or switch to a saved session',
    category: 'app',
  },
  {
    name: 'login',
    description: 'Sign in to a provider or store its API key',
    category: 'app',
  },
  {
    name: 'logout',
    description: 'Manage stored provider credentials',
    category: 'app',
  },
  {
    name: 'channel',
    description: 'Open Lark channel settings',
    category: 'app',
  },
  { name: 'hotkeys', description: 'Show keyboard shortcuts', category: 'app' },
]

/** Builds the TUI-parity slash command catalog merged with live session inspection items. */
export function buildDesktopSlashCommands(
  inspection?: SessionInspectionSummary,
  context?: SlashCommandContext,
): SlashCommandItem[] {
  const hasSession = context?.hasSession ?? true
  const isLark = context?.isLark ?? false
  const byName = new Map<string, SlashCommandItem>()
  for (const item of BUILTIN_DESKTOP_SLASH_COMMANDS) {
    if (item.requiresSession && !hasSession) continue
    if (item.localOnly && isLark) continue
    byName.set(item.name, item)
  }
  if (inspection) {
    for (const template of inspection.promptTemplates ?? []) {
      if (!byName.has(template.name)) {
        byName.set(template.name, {
          name: template.name,
          description: template.description || 'Prompt template',
          category: 'prompt',
          ...(template.argumentHint
            ? { argumentHint: template.argumentHint }
            : {}),
          takesArgs: true,
          submitAsPrompt: true,
        })
      }
    }
    for (const skill of inspection.skills ?? []) {
      const name = `skill:${skill.name}`
      if (!byName.has(name)) {
        byName.set(name, {
          name,
          description: skill.description || `Run skill ${skill.name}`,
          category: 'skill',
          takesArgs: true,
          submitAsPrompt: true,
        })
      }
    }
    for (const cmd of inspection.commands ?? []) {
      if (!byName.has(cmd.name)) {
        byName.set(cmd.name, {
          name: cmd.name,
          description:
            cmd.description ??
            (cmd.extension ? `Extension ${cmd.extension}` : 'Built-in command'),
          category: cmd.source === 'extension' ? 'extension' : 'session',
          takesArgs: true,
        })
      }
    }
  }
  return [...byName.values()]
}

export function parseSlashInput(
  text: string,
): { name: string; args: string } | null {
  const trimmed = text.trim()
  const match = trimmed.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/)
  if (!match) return null
  return {
    name: match[1]!,
    args: (match[2] ?? '').trim(),
  }
}

export function getActiveSlashQuery(text: string): string | null {
  if (!text.startsWith('/')) return null
  if (/[\s\n]/.test(text)) return null
  return text.slice(1)
}

export function filterSlashCommands(
  commands: readonly SlashCommandItem[],
  query: string,
): SlashCommandItem[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...commands]
  const prefixMatches: SlashCommandItem[] = []
  const otherMatches: SlashCommandItem[] = []
  for (const item of commands) {
    const name = item.name.toLowerCase()
    if (name.startsWith(q)) {
      prefixMatches.push(item)
    } else if (
      !item.prefixOnly &&
      (name.includes(q) || item.description.toLowerCase().includes(q))
    ) {
      otherMatches.push(item)
    }
  }
  return [...prefixMatches, ...otherMatches]
}
