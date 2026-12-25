/**
 * Centered empty-conversation launch stage (1A) for `HerdrChatView`.
 * Displays the agent brand mark, greeting/starting state, quiet mono working-folder context,
 * and quick starter prompt pills beneath the centered composer.
 */

import type { HerdrTerminal, HerdrTranscriptState } from '../../shared/herdr.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { useI18n } from '../i18n.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { formatHerdrCwd } from './view-helpers.ts'

export function isHerdrEmptyLaunch(input: {
  isGuiChat: boolean
  hasStartup: boolean
  terminalState: HerdrTerminal['state']
  hasTier1Override: boolean
  transcript: HerdrTranscriptState | null
  optimisticCount: number
  hasLivePreview: boolean
  hasApproval: boolean
  sideChatCount: number
}): boolean {
  return Boolean(
    input.isGuiChat &&
      !input.hasStartup &&
      input.terminalState === 'live' &&
      !input.hasTier1Override &&
      input.transcript &&
      !input.transcript.hasEarlier &&
      !input.transcript.error &&
      input.transcript.messages.length === 0 &&
      input.optimisticCount === 0 &&
      !input.hasLivePreview &&
      !input.hasApproval &&
      input.sideChatCount === 0,
  )
}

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
  const { t } = useI18n()
  const shortCwd = formatHerdrCwd(cwd)
  const displayName = agentDisplayName(engine)
  const machineLabel = terminal.machine ?? t('herdr.empty.localMachine')
  const startLabel = t('herdr.empty.startWith', { assistant: assistantLabel })

  return (
    <section
      className="flex flex-col items-center gap-2.5 px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-4 text-center"
      data-herdr-empty-stage="true"
      aria-label={startLabel}
    >
      <div className="relative grid size-12 place-items-center rounded-[14px] border border-paper-edge bg-paper shadow-paper">
        <AgentIcon engine={engine} size={24} title={displayName} />
      </div>

      <h2 className="m-0 flex items-center justify-center gap-2 text-[21px] font-bold tracking-[-0.025em] leading-[1.22] text-ink text-balance">
        {starting ? (
          <>
            <StatusMark state="thinking" size={16} tone="live" />
            <StatusShimmer
              label={t('herdr.empty.starting', { assistant: assistantLabel })}
              active
            />
          </>
        ) : (
          <span>{startLabel}</span>
        )}
      </h2>

      <p
        className="m-0 inline-flex max-w-full flex-wrap items-center justify-center gap-1.5 font-mono text-[11.5px] text-subtle select-none"
        title={cwd || undefined}
      >
        <span className="font-medium text-muted">{displayName}</span>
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
      </p>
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
  const { t } = useI18n()
  const starterPrompts = [
    t('herdr.empty.starter.summarize'),
    t('herdr.empty.starter.reviewDiff'),
    t('herdr.empty.starter.investigateFailures'),
  ]
  return (
    <div className="flex flex-col items-center px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pt-1">
      <div className="flex flex-wrap items-center justify-center gap-1.5">
        {starterPrompts.map((prompt) => (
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
    </div>
  )
}
