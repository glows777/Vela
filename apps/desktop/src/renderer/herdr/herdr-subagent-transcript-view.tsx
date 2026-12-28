/**
 * Canonical sidechain JSONL turn/step viewer for the Herdr Subagent drawer.
 * Renders collapsible step groups, tool call summaries/outputs, quiet prompt
 * disclosures, and assistant replies in Vela Mono Paper & Ink tokens.
 */

import { AlertCircle, ChevronDown, ChevronRight } from 'lucide-react'
import { useState } from 'react'
import type { Message, MessageToolCall } from '../../shared/bridge.ts'
import type { HerdrSubagentTranscriptResult } from '../../shared/herdr.ts'
import type {
  CanonicalTurn,
  CanonicalTurnStepGroup,
} from '../../shared/herdr-canonical.ts'
import { projectCanonicalTurns } from '../../shared/herdr-projectors/turn-merge.ts'
import { ReplyText } from '../components/streaming-markdown.tsx'
import {
  extractRawToolArg,
  formatStepBlockLabel,
  prettyStepToolName,
} from '../components/tool-summary.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'

const SUBAGENT_ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI CSI/OSC/charset escapes from raw child terminal screen output
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]|[=>M78])|\x18/g

/** Strips terminal ANSI escape sequences (CSI/OSC/charset) from child terminal screen text. */
export function stripSubagentAnsi(text: string): string {
  if (!text.includes('\x1b') && !text.includes('\x18')) return text
  return text.replace(SUBAGENT_ANSI_RE, '')
}

export function resolveSubagentTurns(
  result: HerdrSubagentTranscriptResult<Message>,
): CanonicalTurn<Message, MessageToolCall>[] {
  if (result.canonicalTurns && result.canonicalTurns.length > 0) {
    return result.canonicalTurns
  }
  return projectCanonicalTurns(result.messages)
}

export function countSubagentToolCalls(
  turns: readonly CanonicalTurn<Message, MessageToolCall>[],
): number {
  let count = 0
  for (const turn of turns) {
    for (const seg of turn.segments) {
      if (seg.kind !== 'steps') continue
      for (const item of seg.group.items) {
        if (item.kind === 'tool') count += 1
      }
    }
  }
  return count
}

/** Builds a clean plain-text transcript summary suitable for one-click Copy Log. */
export function formatSubagentTranscriptForCopy(
  result: HerdrSubagentTranscriptResult<Message>,
  fallbackOutput: string,
): string {
  if (result.status !== 'ready') return fallbackOutput
  const turns = resolveSubagentTurns(result)
  const parts: string[] = []
  for (const turn of turns) {
    if (turn.message.role === 'user') {
      const text = (turn.displayText ?? turn.message.text).trim()
      if (text) parts.push(`Task:\n${text}`)
      continue
    }
    for (const seg of turn.segments) {
      if (seg.kind === 'steps') {
        for (const item of seg.group.items) {
          if (item.kind === 'tool') {
            const arg = extractRawToolArg(item.tool.name, item.tool.input)
            const header = arg
              ? `[${item.tool.name}] ${arg}`
              : `[${item.tool.name}]`
            parts.push(
              item.tool.output?.trim()
                ? `${header}\n${item.tool.output.trim()}`
                : header,
            )
          } else if (item.kind === 'commentary' && item.text.trim()) {
            parts.push(item.text.trim())
          }
        }
      } else if (seg.kind === 'markdown' && seg.text.trim()) {
        parts.push(seg.text.trim())
      }
    }
  }
  return parts.join('\n\n') || fallbackOutput
}

function SubagentStepGroupBlock({
  group,
  running,
}: {
  group: CanonicalTurnStepGroup<MessageToolCall>
  running: boolean
}) {
  const { locale } = useI18n()
  const [expanded, setExpanded] = useState(
    () => running || group.errorCount > 0 || group.runningCount > 0,
  )
  const tools = group.items
    .filter((i): i is Extract<typeof i, { kind: 'tool' }> => i.kind === 'tool')
    .map((i) => i.tool)
  const hasThinking = group.items.some((i) => i.kind === 'thought')
  const hasCommentary = group.items.some((i) => i.kind === 'commentary')
  const label = formatStepBlockLabel(
    {
      tools,
      hasThinking,
      hasCommentary,
      live: group.runningCount > 0,
    },
    locale,
  )

  return (
    <div
      className={cn(
        'rounded-[9px] border bg-surface-subtle overflow-hidden',
        group.errorCount > 0 ? 'border-accent/40' : 'border-hairline',
      )}
      data-subagent-step-group={group.id}
    >
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 border-0 bg-transparent px-2.5 py-1.5 text-left text-[11.5px] font-medium text-muted hover:bg-menu-hover hover:text-ink transition-colors duration-micro ease-standard"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <StatusMark
            state={
              group.runningCount > 0
                ? 'working'
                : group.errorCount > 0
                  ? 'blocked'
                  : 'done'
            }
            size={11}
          />
          <span className="truncate">{label}</span>
        </span>
        {expanded ? (
          <ChevronDown size={12} className="flex-none text-subtle" />
        ) : (
          <ChevronRight size={12} className="flex-none text-subtle" />
        )}
      </button>
      {expanded ? (
        <div className="flex flex-col gap-1.5 border-t border-hairline px-2.5 py-2 text-[11.5px]">
          {group.items.map((item) => {
            if (item.kind === 'thought' || item.kind === 'commentary') {
              return (
                <p
                  key={item.id}
                  className="m-0 whitespace-pre-wrap break-words text-muted leading-[1.45]"
                >
                  {item.text}
                </p>
              )
            }
            const call = item.tool
            const arg = extractRawToolArg(call.name, call.input)
            const out = call.output?.trim() ?? ''
            return (
              <div
                key={item.id}
                className="flex flex-col gap-1 rounded-[6px] bg-paper/70 px-2 py-1.5 border border-hairline/70"
                data-subagent-tool-row={call.id}
              >
                <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px]">
                  <StatusMark
                    state={
                      call.status === 'running' || call.status === 'pending'
                        ? 'working'
                        : call.status === 'error' || call.isError
                          ? 'blocked'
                          : 'done'
                    }
                    size={10}
                  />
                  <span className="flex-none font-medium text-ink">
                    {prettyStepToolName(call.name) || call.name}
                  </span>
                  {arg ? (
                    <span className="truncate text-subtle" title={arg}>
                      {arg}
                    </span>
                  ) : null}
                </div>
                {out ? (
                  <pre className="m-0 max-h-[120px] overflow-auto rounded-[5px] bg-canvas px-2 py-1 font-mono text-[10.5px] leading-[1.45] text-muted whitespace-pre-wrap break-words selectable">
                    {out.length > 800 ? `${out.slice(0, 799)}…` : out}
                  </pre>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function SubagentPromptBlock({ text }: { text: string }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const isLong = text.length > 220 || text.split(/\r?\n/).length > 4
  return (
    <div
      className="rounded-[9px] border border-hairline bg-canvas px-2.5 py-2 text-[11.5px]"
      data-subagent-prompt-block="true"
    >
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[10.5px] font-medium uppercase tracking-[0.04em] text-subtle">
          {t('herdr.subagent.promptLabel')}
        </span>
        {isLong ? (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="border-0 bg-transparent p-0 text-[10.5px] font-medium text-muted hover:text-ink"
          >
            {expanded
              ? t('herdr.subagent.collapsePrompt')
              : t('herdr.subagent.expandPrompt')}
          </button>
        ) : null}
      </div>
      <div
        className={cn(
          'whitespace-pre-wrap break-words text-ink leading-[1.5] selectable',
          !expanded && isLong && 'line-clamp-4',
        )}
      >
        {text}
      </div>
    </div>
  )
}

export function HerdrSubagentTranscriptView({
  result,
  loading,
  fallbackPrompt,
  fallbackOutput,
  running,
  isReadOnly = false,
}: {
  result: HerdrSubagentTranscriptResult<Message> | null
  loading: boolean
  fallbackPrompt: string
  fallbackOutput: string
  running: boolean
  isReadOnly?: boolean
}) {
  const { t } = useI18n()

  if (loading && !result) {
    return (
      <div
        className="flex min-h-[120px] items-center justify-center gap-2 px-3 py-6 text-[12px] text-muted"
        role="status"
        aria-busy="true"
        data-subagent-transcript-phase="loading"
      >
        <StatusMark state="loading" size={14} />
        <span>{t('herdr.subagent.loadingTranscript')}</span>
      </div>
    )
  }

  if (result?.status === 'error') {
    return (
      <div
        className="flex flex-col gap-2 px-3 py-4 text-[12px]"
        data-subagent-transcript-phase="error"
      >
        <div className="flex items-center gap-2 text-ink font-medium">
          <AlertCircle size={14} className="text-muted" aria-hidden="true" />
          <span>{t('herdr.subagent.loadFailed')}</span>
        </div>
        {result.error ? (
          <p className="m-0 text-[11.5px] text-muted">{result.error}</p>
        ) : null}
        {fallbackOutput ? (
          <pre className="m-0 max-h-[180px] overflow-auto rounded-[8px] border border-hairline bg-canvas px-2.5 py-2 font-mono text-[11px] leading-[1.5] text-ink whitespace-pre-wrap break-words selectable">
            {fallbackOutput}
          </pre>
        ) : null}
      </div>
    )
  }

  if (
    !result ||
    result.status === 'missing' ||
    result.status === 'unsupported'
  ) {
    return (
      <div
        className="flex flex-col gap-2 px-3 py-2.5"
        data-subagent-transcript-phase={result?.status ?? 'missing'}
      >
        {fallbackPrompt ? <SubagentPromptBlock text={fallbackPrompt} /> : null}
        {result && (
          <p className="m-0 text-[11.5px] text-subtle">
            {t('herdr.subagent.missingTranscript')}
          </p>
        )}
        <pre
          data-herdr-subagent-log="true"
          className="m-0 min-h-[88px] max-h-[240px] overflow-auto rounded-[8px] border border-hairline bg-canvas px-2.5 py-2 font-mono text-[11.5px] leading-[1.55] text-ink whitespace-pre-wrap break-words selectable"
        >
          {fallbackOutput || t('herdr.subagent.waitingOutput')}
        </pre>
      </div>
    )
  }

  const turns = resolveSubagentTurns(result)
  const firstTurn = turns[0]
  const promptText =
    firstTurn?.message.role === 'user'
      ? (firstTurn.displayText ?? firstTurn.message.text).trim()
      : fallbackPrompt.trim()
  const bodyTurns = firstTurn?.message.role === 'user' ? turns.slice(1) : turns
  const isLiveRunning = running && !result.finished && !isReadOnly

  return (
    <div
      className="flex flex-col gap-2.5 px-3 py-2.5 text-[12px] text-ink"
      data-subagent-transcript-phase="ready"
    >
      {result.hasEarlier ? (
        <div className="text-[11px] font-mono text-subtle">
          {t('herdr.subagent.earlierTruncated', { count: result.totalLines })}
        </div>
      ) : null}

      {promptText ? <SubagentPromptBlock text={promptText} /> : null}

      {bodyTurns.length === 0 ? (
        <pre
          data-herdr-subagent-log="true"
          className="m-0 rounded-[8px] border border-hairline bg-canvas px-2.5 py-2 font-mono text-[11.5px] leading-[1.55] text-muted whitespace-pre-wrap break-words selectable"
        >
          {fallbackOutput || t('herdr.subagent.waitingOutput')}
        </pre>
      ) : (
        bodyTurns.map((turn, idx) => {
          if (turn.message.role === 'user') {
            const text = (turn.displayText ?? turn.message.text).trim()
            if (!text) return null
            return (
              <div
                key={turn.id}
                className="rounded-[8px] border border-hairline bg-canvas px-2.5 py-1.5 text-[11.5px] text-muted whitespace-pre-wrap break-words"
              >
                {text}
              </div>
            )
          }
          const isLastTurn = idx === bodyTurns.length - 1
          return (
            <div
              key={turn.id}
              className="flex flex-col gap-2"
              data-subagent-turn={turn.id}
            >
              {turn.segments.map((seg) => {
                if (seg.kind === 'steps') {
                  return (
                    <SubagentStepGroupBlock
                      key={seg.id}
                      group={seg.group}
                      running={isLiveRunning && isLastTurn}
                    />
                  )
                }
                if (seg.kind === 'markdown' && seg.text.trim()) {
                  return (
                    <div
                      key={seg.id}
                      className="text-[12.5px] leading-[1.55] text-ink selectable"
                    >
                      <ReplyText
                        text={seg.text}
                        live={false}
                        allowMdx={false}
                        sessionId={turn.message.sessionId}
                        messageId={turn.id}
                        blockKey={seg.id}
                      />
                    </div>
                  )
                }
                return null
              })}
            </div>
          )
        })
      )}

      {isLiveRunning ? (
        <div className="flex items-center justify-center py-1">
          <StatusMark state="working" size={12} />
        </div>
      ) : null}
    </div>
  )
}
