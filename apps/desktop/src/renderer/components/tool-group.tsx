import { ChevronRight, GitBranch, Globe, Terminal, Wrench } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import type { MessageToolCall } from '../../shared/bridge.ts'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { ToolCard } from './tool-card.tsx'
import { styles } from './tool-group-styles.ts'
import {
  formatRollupLabel,
  normalizeToolDisplay,
  summarizeToolGroup,
} from './tool-summary.ts'

type ToolData = MessageToolCall & { startedAt?: number }

function GroupIcon({
  icon,
}: {
  icon: ReturnType<typeof summarizeToolGroup>['icon']
}) {
  switch (icon) {
    case 'github':
      return (
        <GitBranch size={13} className={styles.groupIcon} aria-hidden="true" />
      )
    case 'globe':
      return <Globe size={13} className={styles.groupIcon} aria-hidden="true" />
    case 'terminal':
      return (
        <Terminal size={13} className={styles.groupIcon} aria-hidden="true" />
      )
    default:
      return (
        <Wrench size={13} className={styles.groupIcon} aria-hidden="true" />
      )
  }
}

/**
 * Collapses a consecutive wave of 2+ completed tool calls into one scannable
 * semantic summary line (`Ran 4 commands, 6 scripts, 3 web searches`).
 */
export function ToolGroupRow({
  tools,
  sessionId,
}: {
  tools: readonly ToolData[]
  sessionId: string
}) {
  const [open, setOpen] = useState(false)
  const summary = summarizeToolGroup(tools)

  return (
    <div
      className={styles.groupWrap}
      data-tool-group="true"
      data-tool-count={summary.totalCount}
    >
      <button
        type="button"
        className={styles.groupTrigger}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <GroupIcon icon={summary.icon} />
        <span className={styles.groupSummary}>{summary.label}</span>
        {summary.failedCount > 0 ? (
          <span className={styles.errBadge}>{summary.failedCount} failed</span>
        ) : null}
        <span className={styles.groupMeta}>{summary.totalCount} steps</span>
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn(styles.chevron, open && styles.chevronOpen)}
        />
      </button>
      <Collapsible open={open}>
        <div className={styles.groupList}>
          {tools.map((tool) => (
            <ToolCard key={tool.id} tool={tool} sessionId={sessionId} />
          ))}
        </div>
      </Collapsible>
    </div>
  )
}

/**
 * Quiet live row for an in-flight non-bash tool call inside the streaming turn.
 */
export function RunningToolRow({ tool }: { tool: ToolData }) {
  const { kind, arg } = normalizeToolDisplay(tool)
  return (
    <div
      className={styles.liveRow}
      data-tool-name={tool.name}
      data-tool-status="running"
      role="status"
    >
      <span className={styles.livePulse} aria-hidden="true" />
      <StatusShimmer
        className={styles.liveLabel}
        label={`Running ${kind}`}
        active
      />
      {arg ? <span className={styles.liveArg}>{arg}</span> : null}
    </div>
  )
}

/**
 * Completed-turn auto-rollup: collapses all intermediate thinking, commentary,
 * and tool waves into one quiet `Worked for Xs >` line above the final answer.
 */
export function TurnRollup({
  durationMs,
  toolCount,
  failedCount,
  hasCommentary,
  defaultOpen = false,
  children,
}: {
  durationMs?: number
  toolCount: number
  failedCount: number
  hasCommentary: boolean
  defaultOpen?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  const label = formatRollupLabel({ durationMs, toolCount, hasCommentary })

  return (
    <div className={styles.rollupWrap} data-turn-rollup="true">
      <button
        type="button"
        className={styles.rollupTrigger}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{label}</span>
        {failedCount > 0 ? (
          <span className={styles.errBadge}>{failedCount} failed</span>
        ) : null}
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn(styles.chevron, open && styles.chevronOpen)}
        />
      </button>
      <Collapsible open={open}>
        <div className={styles.rollupBody}>{children}</div>
      </Collapsible>
    </div>
  )
}
