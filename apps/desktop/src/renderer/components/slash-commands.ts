export type SlashCommandCategory =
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

export type SlashExecutionResult = {
  handled: boolean
  notice?: string
  error?: string
  rewrittenText?: string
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
