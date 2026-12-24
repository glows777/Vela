/**
 * Desktop Composer `/ui` slash command descriptor and per-turn prompt formatter.
 *
 * Pure leaf module (zero imports from `components/` or `herdr/`) to keep the
 * module dependency graph acyclic and keep `session-view.tsx` and
 * `herdr-chat-view.tsx` within line budgets.
 *
 * Prompt Cache invariant: `/ui` transforms ONLY the outgoing user turn message,
 * leaving `packages/vela` static system prompts and tool definitions untouched.
 */

import type { TranslateFn } from '../../shared/i18n/index.ts'
import {
  formatUiTurnPrompt,
  hasUiTurnContract,
  stripUiTurnContract,
} from '../../shared/intelligent-ui/ui-turn-contract.ts'

export { formatUiTurnPrompt, hasUiTurnContract, stripUiTurnContract }

export const UI_SLASH_COMMAND = {
  name: 'ui',
  description: 'Ask for an interactive inline Intelligent UI view',
  category: 'prompt',
  argumentHint: '<request>',
  takesArgs: true,
  submitAsPrompt: true,
  prefixOnly: true,
} as const

export function localizedUiSlashCommand(t: TranslateFn) {
  return {
    ...UI_SLASH_COMMAND,
    description: t('artifacts.iui.slash.description'),
  } as const
}

export const UI_COMMAND_EMPTY_HINT =
  'Describe what interactive view you want after /ui (e.g. /ui latency & cost estimator with sliders).'

const UI_COMMAND_RE = /^\/ui(?:\s+([\s\S]*))?$/i

export type ParsedUiSlashCommand = {
  readonly request: string
}

export type UiSlashResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'empty'; readonly hint: string }
  | {
      readonly kind: 'expand'
      readonly request: string
      readonly expandedText: string
    }

/** Parses a leading `/ui [request]` composer input; returns null for other text. */
export function parseUiSlashCommand(text: string): ParsedUiSlashCommand | null {
  const match = UI_COMMAND_RE.exec(text.trim())
  if (!match) return null
  return {
    request: (match[1] ?? '').trim(),
  }
}

/**
 * Resolves a raw composer submission against `/ui`:
 * - `none`: not a `/ui` command (send unchanged)
 * - `empty`: bare `/ui` without a request (surface inline hint, do not send)
 * - `expand`: `/ui <request>` expanded into a per-turn `intelligent-ui` user message
 */
export function resolveUiSlashSubmission(
  text: string,
  t?: TranslateFn,
): UiSlashResolution {
  const parsed = parseUiSlashCommand(text)
  if (!parsed) return { kind: 'none' }
  if (!parsed.request) {
    return {
      kind: 'empty',
      hint: t ? t('artifacts.iui.slash.emptyHint') : UI_COMMAND_EMPTY_HINT,
    }
  }
  return {
    kind: 'expand',
    request: parsed.request,
    expandedText: formatUiTurnPrompt(parsed.request),
  }
}
