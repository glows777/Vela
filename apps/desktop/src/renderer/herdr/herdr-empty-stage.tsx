/**
 * Centered empty-conversation launch stage (1A) for `HerdrChatView`.
 * Displays the agent brand mark, greeting/starting state, working-folder context pill,
 * and quick starter prompt pills beneath the centered composer.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { formatHerdrCwd } from './view-helpers.ts'

const STARTER_PROMPTS: readonly string[] = [
  'Summarize this repository and recent changes',
  'Review the current git diff',
  'Investigate recent test or build failures',
]

export function HerdrEmptyStageHero({
  terminal,
  engine,
  assistantLabel,
  starting,
  cwd,
  branch,
}: {
  terminal: HerdrTerminal
  engine: string
  assistantLabel: string
  starting: boolean
  cwd: string
  branch: string
}) {
  const shortCwd = formatHerdrCwd(cwd)
  const displayName = agentDisplayName(engine)
  const machineLabel = terminal.machine ?? 'Local'

  return (
    <section
      className="flex flex-col items-center gap-2.5 px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-4 text-center"
      data-herdr-empty-stage="true"
      aria-label={`Start with ${assistantLabel}`}
    >
      <div className="relative grid size-12 place-items-center rounded-[14px] border border-paper-edge bg-paper shadow-paper">
        <AgentIcon engine={engine} size={24} title={displayName} />
      </div>

      <h2 className="m-0 flex items-center justify-center gap-2 text-[21px] font-bold tracking-[-0.025em] leading-[1.22] text-ink text-balance">
        {starting ? (
          <>
            <StatusMark state="thinking" size={16} tone="live" />
            <StatusShimmer label={`Starting ${assistantLabel}…`} active />
          </>
        ) : (
          <span>Start with {assistantLabel}</span>
        )}
      </h2>

      <div
        className="inline-flex max-w-full flex-wrap items-center justify-center gap-1.5 rounded-[var(--vela-radius-pill)] bg-group px-2.5 py-1 font-mono text-[11.5px] text-muted shadow-[inset_0_0_0_0.5px_var(--vela-hairline)]"
        title={cwd || undefined}
      >
        <AgentIcon engine={engine} size={12} />
        <span className="font-semibold text-teal">{displayName}</span>
        {shortCwd ? (
          <>
            <span className="opacity-45" aria-hidden="true">
              ·
            </span>
            <span className="truncate max-w-[260px]">{shortCwd}</span>
          </>
        ) : null}
        {branch ? (
          <>
            <span className="opacity-45" aria-hidden="true">
              ·
            </span>
            <span className="truncate max-w-[140px]">{branch}</span>
          </>
        ) : null}
        <span className="opacity-45" aria-hidden="true">
          ·
        </span>
        <span>{machineLabel}</span>
      </div>
    </section>
  )
}

export function HerdrEmptyStarterPills({
  disabled,
  onPickStarter,
}: {
  disabled?: boolean
  onPickStarter: (prompt: string) => void
}) {
  return (
    <div className="flex flex-col items-center gap-2.5 px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pt-1">
      <div className="flex flex-wrap items-center justify-center gap-1.5">
        {STARTER_PROMPTS.map((prompt) => (
          <button
            key={prompt}
            type="button"
            disabled={disabled}
            className="inline-flex min-h-[30px] items-center justify-center rounded-[var(--vela-radius-pill)] border border-paper-edge bg-paper px-3 py-1 text-center text-[length:var(--vela-text-xs)] leading-[1.3] text-muted transition-[background-color,color,border-color] duration-micro ease-standard hover:border-border-strong hover:bg-menu-hover hover:text-ink disabled:opacity-50"
            onClick={() => onPickStarter(prompt)}
          >
            {prompt}
          </button>
        ))}
      </div>
      <p className="m-0 text-[11.5px] text-subtle">
        Press{' '}
        <code className="rounded-[4px] bg-fill-quiet px-1 py-px font-mono text-[11px] text-teal">
          Enter
        </code>{' '}
        to send
      </p>
    </div>
  )
}
