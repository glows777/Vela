import type { SessionInspectionSummary } from '../../shared/bridge.ts'
import {
  createTranslator,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import { getLocaleState } from '../i18n.tsx'
import { UI_SLASH_COMMAND } from '../intelligent-ui/ui-command.ts'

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

export type SlashCommandContext = {
  hasSession?: boolean
  isLark?: boolean
}

function buildBuiltinSlashCommands(
  locale: SupportedLocale,
): readonly SlashCommandItem[] {
  const t = createTranslator(locale)
  return [
    {
      ...UI_SLASH_COMMAND,
      description: t('chat.slash.desc.ui'),
      argumentHint: t('chat.slash.arg.request'),
    },
    { name: 'new', description: t('chat.slash.desc.new'), category: 'session' },
    {
      name: 'name',
      description: t('chat.slash.desc.name'),
      category: 'session',
      argumentHint: t('chat.slash.arg.title'),
      takesArgs: true,
      requiresSession: true,
    },
    {
      name: 'model',
      description: t('chat.slash.desc.model'),
      category: 'model',
      argumentHint: '[provider/id]',
      takesArgs: true,
      localOnly: true,
    },
    {
      name: 'thinking',
      description: t('chat.slash.desc.thinking'),
      category: 'model',
      argumentHint: t('chat.slash.arg.level'),
      takesArgs: true,
      localOnly: true,
    },
    {
      name: 'compact',
      description: t('chat.slash.desc.compact'),
      category: 'session',
      argumentHint: t('chat.slash.arg.focus'),
      takesArgs: true,
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'tree',
      description: t('chat.slash.desc.tree'),
      category: 'session',
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'fork',
      description: t('chat.slash.desc.fork'),
      category: 'session',
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'clone',
      description: t('chat.slash.desc.clone'),
      category: 'session',
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'export',
      description: t('chat.slash.desc.export'),
      category: 'session',
      argumentHint: t('chat.slash.arg.path'),
      takesArgs: true,
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'copy',
      description: t('chat.slash.desc.copy'),
      category: 'session',
      requiresSession: true,
    },
    {
      name: 'approve',
      description: t('chat.slash.desc.approve'),
      category: 'session',
      argumentHint: '[yes|no|cancel]',
      takesArgs: true,
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'status',
      description: t('chat.slash.desc.status'),
      category: 'info',
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'context',
      description: t('chat.slash.desc.context'),
      category: 'info',
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'usage',
      description: t('chat.slash.desc.usage'),
      category: 'info',
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'skill',
      description: t('chat.slash.desc.skill'),
      category: 'skill',
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'extensions',
      description: t('chat.slash.desc.extensions'),
      category: 'info',
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'hooks',
      description: t('chat.slash.desc.hooks'),
      category: 'info',
      requiresSession: true,
      localOnly: true,
    },
    {
      name: 'resume',
      description: t('chat.slash.desc.resume'),
      category: 'app',
    },
    {
      name: 'login',
      description: t('chat.slash.desc.login'),
      category: 'app',
    },
    {
      name: 'logout',
      description: t('chat.slash.desc.logout'),
      category: 'app',
    },
    {
      name: 'channel',
      description: t('chat.slash.desc.channel'),
      category: 'app',
    },
    {
      name: 'hotkeys',
      description: t('chat.slash.desc.hotkeys'),
      category: 'app',
    },
  ]
}

/** Builds the TUI-parity slash command catalog merged with live session inspection items. */
export function buildDesktopSlashCommands(
  inspection?: SessionInspectionSummary,
  context?: SlashCommandContext,
  locale: SupportedLocale = getLocaleState().locale,
): SlashCommandItem[] {
  const t = createTranslator(locale)
  const hasSession = context?.hasSession ?? true
  const isLark = context?.isLark ?? false
  const byName = new Map<string, SlashCommandItem>()
  for (const item of buildBuiltinSlashCommands(locale)) {
    if (item.requiresSession && !hasSession) continue
    if (item.localOnly && isLark) continue
    byName.set(item.name, item)
  }
  if (inspection) {
    for (const template of inspection.promptTemplates ?? []) {
      if (!byName.has(template.name)) {
        byName.set(template.name, {
          name: template.name,
          description:
            template.description || t('chat.slash.promptTemplateDefault'),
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
          description:
            skill.description ||
            t('chat.slash.skillDefault', { name: skill.name }),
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
            (cmd.extension
              ? t('chat.slash.extensionDefault', { name: cmd.extension })
              : t('chat.slash.builtinDefault')),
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
