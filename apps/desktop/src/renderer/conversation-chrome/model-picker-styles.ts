/**
 * Thin Paper & Ink Tailwind class map extending `engine-picker-styles.ts`
 * for `herdr-model-picker.tsx`. Uses only `--vela-*` design tokens.
 */

import { styles as engineStyles } from '../components/engine-picker-styles.ts'
import { cn } from '../ui/cn.ts'

export const pickerStyles = {
  ...engineStyles,
  root: 'inline-flex flex-wrap items-center gap-0.5 min-w-0 max-w-full',
  triggerGroup: `${engineStyles.triggerGroup} flex-wrap gap-x-0.5 gap-y-[2px]`,
  trigger: `${engineStyles.trigger} disabled:opacity-55`,
  effortTrigger: cn(
    engineStyles.thinkingTrigger,
    'cursor-default disabled:opacity-55',
  ),
  modeWrap: 'inline-flex flex-none items-center gap-1 max-w-full',
  modeSelect:
    'shrink-0 h-[25px] min-h-[25px] px-2 hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink',
  dot: 'flex-none px-0.5 text-[11px] text-subtle/60 select-none',
  spinner: 'size-3 flex-none animate-spin text-teal',
  sectionGap: 'mt-2',
  modeSegmented: 'flex w-full [&_label]:flex-auto [&_label]:px-2',
  terminalHint:
    'm-0 px-2.5 py-2 rounded-[var(--vela-radius-inner)] bg-group text-muted text-[length:var(--vela-text-xs)] leading-[1.45] shadow-[inset_0_0_0_0.5px_var(--vela-line)]',
  alert:
    'mt-1.5 mb-1 px-2.5 py-2 rounded-[var(--vela-radius-md)] bg-accent-soft text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.4]',
  errorBanner:
    'flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 w-full px-3 py-1.5 rounded-[var(--vela-radius-md)] bg-accent-soft text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.4]',
  errorBannerMsg: 'flex-1 min-w-[min(180px,100%)] break-words',
  errorBannerActions: 'inline-flex flex-none items-center gap-1.5 ml-auto',
  inlineError:
    'inline-flex flex-wrap items-center gap-1.5 min-w-0 max-w-full px-2 py-0.5 rounded-[var(--vela-radius-md)] bg-accent-soft text-accent-ink text-[11.5px]',
  inlineErrorMsg: 'min-w-0 break-words',
  inlineAction:
    'inline-flex items-center h-5 px-1.5 border-0 rounded-[var(--vela-radius-sm)] bg-paper text-ink text-[11px] font-medium hover:bg-menu-hover disabled:opacity-50',
  inlineDismiss:
    'grid place-items-center size-4 p-0 border-0 rounded-[var(--vela-radius-round)] bg-transparent text-accent-ink/80 hover:bg-paper/60 hover:text-accent-ink',
  persistsNote: 'text-[11px] text-subtle',
  effortTag: engineStyles.optionProvider,
  quickFooter:
    'flex items-center justify-end gap-1.5 mt-1.5 pt-1.5 border-t border-t-line',
} as const
